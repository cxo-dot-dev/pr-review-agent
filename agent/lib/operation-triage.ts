import { createHash } from "node:crypto";
import { experimental_evaluate as evaluate, type Experimental_EvaluationQuestion as Question } from "ai";
import type { OperationEvidence, OperationUnit } from "./operation-evidence";
import { operationKindCriteria, operationKindQuestions, operationKindSchema } from "./operation-kind";
import { riskBand, type PolicyAssessment } from "./risk-policy";
import type { RiskBand } from "./types";
import type { z } from "zod/v4";

export const OPERATION_TRIAGE_VERSION = "operation-kind-routing-4";
export const JEV_MODEL = "typesafe-ai/jev";
export const triageRules = {
  lowKindProbability: .9, maximumUnknownProbability: .05, maximumCriticalProbability: .05,
  unitsPerRequest: 4, maximumRequestChars: 65_000, deadlineMs: 120_000, requestDeadlineMs: 25_000,
  purpose: "advisory operation routing; category probabilities are uncalibrated and never review confidence",
} as const;
export const questionsForUnits = operationKindQuestions;
type OperationKind = z.infer<typeof operationKindSchema>;
export interface UnitTriage {
  id: string; path: string; operationKind: OperationKind | null;
  band: RiskBand | "unknown"; lane: "low_candidate"|"investigate"|"needs_context";
  lowKindProbability: number | null; reasons: string[];
}
export interface OperationTriage {
  version: string; model: string; status: "completed"|"partial"|"unavailable"|"disabled";
  evidenceHash: string; definitionHash: string; headSha: string; baseSha: string;
  band: RiskBand | "unknown"; knownBand: RiskBand; lane: UnitTriage["lane"];
  units: UnitTriage[]; reasons: string[];
  calls: Array<{ durationMs: number; inputTokens: number|null; costUsd: number|null; status: "completed"|"failed" }>;
  advisoryOnly: true;
}
export function maximumBand(bands: readonly RiskBand[]): RiskBand {
  return bands.includes("high") ? "high" : bands.includes("medium") ? "medium" : "low";
}
export function globalMutationFloor(evidence: OperationEvidence): RiskBand {
  return evidence.changeUnits.some(u => u.syntax.changedGlobalAssignments.length > 0) ? "medium" : "low";
}
function deriveUnit(unit: OperationUnit, raw: Record<string,unknown>): UnitTriage {
  const operationKind = operationKindSchema.parse(raw[`${unit.id}_kind`]);
  const p=operationKind.probabilities;
  const lowKindProbability=p.reference_edit+p.diagnostic_assertion+p.presentation_or_read;
  const mappedBand=operationKind.choice === "authority_or_durable" ? "high" : operationKind.choice === "feature_execution" ? "medium" : "low";
  const band=maximumBand([mappedBand,unit.syntax.changedGlobalAssignments.length ? "medium" : "low"]);
  const unknown=operationKind.choice === "unknown" || (!unit.syntax.supported && /\.[cm]?[jt]sx?$/u.test(unit.path));
  const clearLow=!unknown && band === "low" && lowKindProbability >= triageRules.lowKindProbability && p.unknown <= triageRules.maximumUnknownProbability && p.authority_or_durable <= triageRules.maximumCriticalProbability;
  const reasons:string[]=[];
  if(unit.syntax.changedGlobalAssignments.length) reasons.push("Changed global/prototype mutation requires execution-scope investigation");
  if(unknown) reasons.push("Relevant operation scope remains unknown");
  if(band === "low" && !clearLow) reasons.push("Low-operation category separation is insufficient for low screening");
  return {id:unit.id,path:unit.path,operationKind,lowKindProbability,band:operationKind.choice === "unknown" ? "unknown" : band,
    lane:unknown ? "needs_context" : clearLow ? "low_candidate" : "investigate",reasons};
}
export const triageDefinitionHash = () => createHash("sha256").update(JSON.stringify({version:OPERATION_TRIAGE_VERSION,
  criteria:operationKindCriteria, questionTemplate:operationKindQuestions([{id:"template",path:"selected-file"} as OperationUnit]),triageRules})).digest("hex");
type Evaluate = (input:{state:OperationEvidence;questions:Record<string,Question>;abortSignal:AbortSignal}) => Promise<{answers:Record<string,unknown>;usage?:{inputTokens?:number|undefined};costUsd?:number|null}>;
export function operationEvaluationRequests(evidence: OperationEvidence): Array<{state:OperationEvidence;questions:Record<string,Question>}> {
  const request = (batch:OperationUnit[]) => {
    const paths=new Set(batch.map(u=>u.path));
    // Each request contains only the selected units and their file metadata.
    // Whole-PR coverage/aggregation remains trusted local state. Do not resend
    // every other file (or GitHub patch) in every request.
    const files=evidence.files.filter(f=>paths.has(f.filename)).map(f=>({filename:f.filename,status:f.status,additions:f.additions,deletions:f.deletions,changes:f.changes}));
    return {state:{...evidence,files,changeUnits:batch},questions:questionsForUnits(batch)};
  };
  const requests:Array<ReturnType<typeof request>>=[];let batch:OperationUnit[]=[];
  for(const unit of evidence.changeUnits) {
    const candidate=request([...batch,unit]);
    if(batch.length && (batch.length >= triageRules.unitsPerRequest || operationRequestChars(candidate)>triageRules.maximumRequestChars)) {
      requests.push(request(batch));batch=[];
    }
    batch.push(unit);
  }
  if(batch.length) requests.push(request(batch));
  return requests;
}
export function operationRequestChars(request:{state:OperationEvidence;questions:Record<string,Question>}) {
  return JSON.stringify({state:JSON.stringify(request.state),questions:request.questions}).length;
}
const nativeEvaluate:Evaluate = async input => {
  const result=await evaluate({...input,state:JSON.stringify(input.state),model:JEV_MODEL,maxRetries:0,
    providerOptions:{gateway:{zeroDataRetention:true,tags:["pr-review-agent-operation-triage"]}}});
  const reported=result.providerMetadata?.gateway?.cost;
  return {answers:result.answers,usage:result.usage,costUsd:typeof reported === "string" || typeof reported === "number" ? Number(reported) : null};
};
export async function classifyOperationEvidence(evidence:OperationEvidence,policy:PolicyAssessment,options:{
  disabled?:boolean;abortSignal?:AbortSignal;evaluate?:Evaluate;
}={}):Promise<OperationTriage> {
  const units:UnitTriage[]=[],calls:OperationTriage["calls"]=[],reasons=[...evidence.coverage.missing];
  const signal=AbortSignal.any([AbortSignal.timeout(triageRules.deadlineMs),...(options.abortSignal ? [options.abortSignal] : [])]);
  let failed=false;
  for(const request of operationEvaluationRequests(evidence)) {
    const batch=request.state.changeUnits,start=performance.now();
    try {
      if(options.disabled || failed) throw new Error("Triage not available");
      signal.throwIfAborted();
      if(operationRequestChars(request)>triageRules.maximumRequestChars) throw new Error("Operation unit exceeds request budget");
      const requestSignal=AbortSignal.any([signal,AbortSignal.timeout(triageRules.requestDeadlineMs)]);
      const result=await (options.evaluate ?? nativeEvaluate)({...request,abortSignal:requestSignal});
      // Accept only a fully valid batch. Never repair/majority-vote invalid answers.
      const derived=batch.map(u=>deriveUnit(u,result.answers));
      units.push(...derived);calls.push({durationMs:Math.round(performance.now()-start),inputTokens:result.usage?.inputTokens ?? null,costUsd:result.costUsd ?? null,status:"completed"});
    } catch {
      if(!options.disabled && !failed) calls.push({durationMs:Math.round(performance.now()-start),inputTokens:null,costUsd:null,status:"failed"});
      failed=true;
      units.push(...batch.map(u=>({id:u.id,path:u.path,operationKind:null,lowKindProbability:null,band:"unknown" as const,lane:"needs_context" as const,
        reasons:[options.disabled ? "Jev triage disabled" : "Jev unavailable, cancelled, or returned invalid answers; use full review"]})));
    }
  }
  const knownBand=maximumBand([riskBand(policy.riskFloor),globalMutationFloor(evidence),...units.map(u=>u.band === "unknown" ? "low" : u.band)]);
  if(!evidence.changeUnits.length) reasons.push("No reviewable operation evidence supplied");
  if(!policy.reviewability.sufficient) reasons.push(...policy.reviewability.reasons);
  if(policy.humanReviewRequirements.length) reasons.push("Policy requires a human owner");
  const uncertain=!evidence.coverage.completeFileMetadata || !evidence.coverage.completeChangedText || !units.length || units.some(u=>u.lane === "needs_context");
  return {version:OPERATION_TRIAGE_VERSION,model:JEV_MODEL,status:options.disabled ? "disabled" : failed ? calls.some(c=>c.status === "completed") ? "partial" : "unavailable" : "completed",
    headSha:evidence.headSha,baseSha:evidence.baseSha,evidenceHash:evidence.hash,definitionHash:triageDefinitionHash(),
    band:uncertain && knownBand !== "high" ? "unknown" : knownBand,knownBand,
    lane:uncertain ? "needs_context" : knownBand === "low" && !reasons.length && units.every(u=>u.lane === "low_candidate") ? "low_candidate" : "investigate",
    units,reasons,calls,advisoryOnly:true};
}
