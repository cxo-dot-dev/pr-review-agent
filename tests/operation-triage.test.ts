import { describe, it, expect, vi } from "vitest";
import { classifyOperationEvidence, triageDefinitionHash, operationRequestChars, triageRules } from "../agent/lib/operation-triage";
import type { OperationEvidence, OperationUnit } from "../agent/lib/operation-evidence";
import { calculateConsequenceRisk, calculatePolicyAssessment, displayedRiskBand } from "../agent/lib/risk-policy";
import { evaluateApprovalDecision } from "../agent/lib/decision";
import { buildCalibrationSnapshot } from "../agent/lib/risk-submission";
import { reviewContextIsComplete } from "../agent/lib/review-evidence-gate";
import { OPERATION_EVIDENCE_VERSION } from "../agent/lib/operation-evidence";
import { evaluateCheckGate } from "../agent/lib/check-gate";
import { runtimePolicy } from "../agent/lib/config";

const unit = (id:string): OperationUnit => ({id,path:`src/${id}.tsx`,previousPath:`src/${id}.tsx`,status:"M",surfaceHint:"implementation",changedHunks:"+<div>New wording</div>",
  syntax:{supported:true,addedOrChangedCalls:[],removedOrChangedCalls:[],unchangedCallTargets:[],changedGlobalAssignments:[],exports:[]},importedImplementation:[],consumerEvidence:[],contextLimits:[]});
const evidence = (units=[unit("one")]): OperationEvidence => ({version:OPERATION_EVIDENCE_VERSION,repository:"your-org/your-repository",baseSha:"b".repeat(40),headSha:"a".repeat(40),comparisonBaseSha:"b".repeat(40),hash:"hash",
  files:units.map(u=>({filename:u.path,status:"modified",additions:1,deletions:1,changes:2})),changeUnits:units,
  coverage:{completeFileMetadata:true,completeChangedText:true,missing:[],callerSearch:"bounded static import search; dynamic and transitive consumers are not established",testsExecuted:false}});
const answers = (units:readonly OperationUnit[],category="low",containment=.98) => {
  const choice=category==="low" ? "presentation_or_read" : category==="medium" ? "feature_execution" : category==="high" ? "authority_or_durable" : "unknown";
  return Object.fromEntries(units.map(u=>[`${u.id}_kind`,{type:"choice",choice,probabilities:{reference_edit:0,diagnostic_assertion:0,presentation_or_read:category==="low" ? containment : 0,feature_execution:category==="medium" ? 1 : category==="low" ? 1-containment : 0,authority_or_durable:category==="high" ? 1 : 0,unknown:category==="unknown" ? 1 : 0}}]));
};
describe("advisory Jev operation triage",()=>{
  it("requires positive containment, complete evidence and category separation for low screening",async()=>{
    const source=evidence(), policy=calculatePolicyAssessment(source.files);
    const evaluate=vi.fn(async()=>({answers:answers(source.changeUnits)}));
    const clear=await classifyOperationEvidence(source,policy,{evaluate});
    expect(clear.lane).toBe("low_candidate");expect(clear.advisoryOnly).toBe(true);expect(clear.definitionHash).toBe(triageDefinitionHash());
    expect((await classifyOperationEvidence(source,policy,{evaluate:async()=>({answers:answers(source.changeUnits,"low",.8)})})).lane).toBe("investigate");
    expect((await classifyOperationEvidence({...source,coverage:{...source.coverage,completeChangedText:false,missing:["omitted file"]}},policy,{evaluate})).lane).toBe("needs_context");
  });
  it("routes a global mutation for investigation even when every Jev answer says low",async()=>{
    const source=evidence();source.changeUnits[0]!.syntax.changedGlobalAssignments=[{target:"Node.prototype.removeChild",line:1,source:"Node.prototype.removeChild = guard"}];
    const result=await classifyOperationEvidence(source,calculatePolicyAssessment(source.files),{evaluate:async()=>({answers:answers(source.changeUnits)})});
    expect(result.knownBand).toBe("medium");expect(result.lane).toBe("investigate");
  });
  it("keeps unknown separate and never averages a high unit away",async()=>{
    const source=evidence([unit("one"),unit("two")]);
    const result=await classifyOperationEvidence(source,calculatePolicyAssessment(source.files),{evaluate:async()=>({answers:{...answers([source.changeUnits[0]!],"unknown"),...answers([source.changeUnits[1]!],"high")}})});
    expect(result.band).toBe("high");expect(result.lane).toBe("needs_context");
  });
  it("fails conservatively on invalid probabilities, missing answers and provider failure; disabled means no call",async()=>{
    const source=evidence(), policy=calculatePolicyAssessment(source.files);
    for(const evaluate of [async()=>({answers:{}}),async()=>({answers:{...answers(source.changeUnits),one_kind:{type:"choice",choice:"presentation_or_read",probabilities:{reference_edit:0,diagnostic_assertion:0,presentation_or_read:.1,feature_execution:.8,authority_or_durable:.1,unknown:0}}}}),async()=>{throw new Error("provider secret detail");}]) {
      const result=await classifyOperationEvidence(source,policy,{evaluate});
      expect(result.status).toBe("unavailable");expect(result.band).toBe("unknown");expect(result.lane).toBe("needs_context");expect(JSON.stringify(result)).not.toContain("provider secret");
    }
    const evaluate=vi.fn();expect((await classifyOperationEvidence(source,policy,{disabled:true,evaluate})).status).toBe("disabled");expect(evaluate).not.toHaveBeenCalled();
  });
  it("stops further requests after one failed batch and preserves earlier known consequences",async()=>{
    const source=evidence(Array.from({length:9},(_,i)=>unit(`u${i}`)));
    const evaluate=vi.fn(async(input:{state:OperationEvidence})=>{if(input.state.changeUnits[0]?.id!=="u0") throw new Error("Unavailable");return {answers:answers(input.state.changeUnits,"high")};});
    const result=await classifyOperationEvidence(source,calculatePolicyAssessment(source.files),{evaluate});
    expect(evaluate).toHaveBeenCalledTimes(2);expect(result.units).toHaveLength(9);expect(result.status).toBe("partial");expect(result.band).toBe("high");expect(result.lane).toBe("needs_context");
  });
  it("bounds each request while inspecting every unit, including a critical change in the last batch",async()=>{
    const source=evidence(Array.from({length:12},(_,i)=>({...unit(`u${i}`),changedHunks:"+New wording\n".repeat(1_500)})));
    const seen:string[]=[];
    const evaluate=vi.fn(async(input:{state:OperationEvidence;questions:Record<string,any>})=>{
      expect(operationRequestChars(input)).toBeLessThanOrEqual(triageRules.maximumRequestChars);
      expect(input.state.files.map(f=>f.filename)).toEqual(input.state.changeUnits.map(u=>u.path));
      seen.push(...input.state.changeUnits.map(u=>u.id));
      return {answers:Object.assign({},...input.state.changeUnits.map(u=>answers([u],u.id==="u11" ? "high" : "low")))};
    });
    const result=await classifyOperationEvidence(source,calculatePolicyAssessment(source.files),{evaluate});
    expect(seen).toEqual(source.changeUnits.map(u=>u.id));expect(evaluate.mock.calls.length).toBeGreaterThan(3);
    expect(result.status).toBe("completed");expect(result.band).toBe("high");expect(result.lane).toBe("investigate");
    const low=await classifyOperationEvidence(source,calculatePolicyAssessment(source.files),{evaluate:async input=>({answers:answers(input.state.changeUnits)})});
    expect(low.lane).toBe("low_candidate");
  });
  it("does not clear low for an implementation whose syntax context is unavailable",async()=>{
    const source=evidence();source.changeUnits[0]!.syntax.supported=false;
    const result=await classifyOperationEvidence(source,calculatePolicyAssessment(source.files),{evaluate:async input=>({answers:answers(input.state.changeUnits)})});
    expect(result.band).toBe("unknown");expect(result.lane).toBe("needs_context");
    const high=await classifyOperationEvidence(source,calculatePolicyAssessment(source.files),{evaluate:async input=>({answers:answers(input.state.changeUnits,"high")})});
    expect(high.band).toBe("high");expect(high.lane).toBe("needs_context");
  });
});
describe("categorical final review",()=>{
  it("binds approval evidence to the current repo, head, base, metadata, version and checkout",()=>{
    const source=evidence(),snapshot=buildCalibrationSnapshot({files:source.files});
    const input={evidence:source,snapshot,consequences:{customer:"low",dataSecurity:"low",recovery:"low"} as const,reviewerContextComplete:true,checkoutMatches:true};
    expect(reviewContextIsComplete(input)).toBe(true);
    for(const evidence of [null,{...source,repository:"other/repo"},{...source,headSha:"c".repeat(40)},{...source,baseSha:"c".repeat(40)},{...source,version:"old"},{...source,files:[]},{...source,coverage:{...source.coverage,completeChangedText:false}}]) expect(reviewContextIsComplete({...input,evidence})).toBe(false);
    expect(reviewContextIsComplete({...input,checkoutMatches:false})).toBe(false);
    expect(reviewContextIsComplete({...input,reviewerContextComplete:false})).toBe(false);
    expect(reviewContextIsComplete({...input,consequences:{...input.consequences,dataSecurity:null}})).toBe(false);
  });
  it("takes the maximum category, operation floor, policy and finding; confidence stays separate",()=>{
    const policy=calculatePolicyAssessment(evidence().files);
    const base={confidence:.7,minimumConfidence:.9,policy,findings:[]};
    expect(calculateConsequenceRisk({...base,consequences:{customer:"low",dataSecurity:"high",recovery:"low"}}).band).toBe("high");
    expect(calculateConsequenceRisk({...base,consequences:{customer:"medium",dataSecurity:"medium",recovery:"medium"}}).band).toBe("medium");
    expect(calculateConsequenceRisk({...base,consequences:{customer:"low",dataSecurity:"low",recovery:"low"}}).band).toBe("low");
    expect(calculateConsequenceRisk({...base,operationFloor:"medium",consequences:{customer:"low",dataSecurity:"low",recovery:"low"}}).band).toBe("medium");
    expect(calculateConsequenceRisk({...base,findings:[{severity:"high",title:"Data loss",body:"Concrete evidence",path:"src/one.tsx"}],consequences:{customer:"low",dataSecurity:"low",recovery:"low"}}).band).toBe("high");
  });
  it("blocks approval for missing context despite low categories and green checks",()=>{
    const files=evidence().files, snapshot=buildCalibrationSnapshot({files}), runtime=runtimePolicy(),policy=calculatePolicyAssessment(files);
    const finalRisk=calculateConsequenceRisk({consequences:{customer:"low",dataSecurity:null,recovery:"low"},confidence:.99,minimumConfidence:.9,findings:[],policy});
    const decision=evaluateApprovalDecision({snapshot,checkGate:evaluateCheckGate(snapshot.checkRuns,[],runtime),finalRisk,findings:[],repositories:runtime.repositories,baseBranches:runtime.baseBranches,minimumConfidence:.9,confidence:.99,policy,contextComplete:false});
    expect(finalRisk.band).toBe("low");expect(decision.disposition).toBe("needs_human");expect(decision.blockers).toContain("relevant source or caller evidence is incomplete or the checkout is not the reviewed commit");
    expect(displayedRiskBand(finalRisk)).toBe("unknown");
    expect(displayedRiskBand({...finalRisk,band:"high"})).toBe("high");
  });
});
