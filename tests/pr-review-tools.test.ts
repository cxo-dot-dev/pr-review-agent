import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCalibrationSnapshot } from "../agent/lib/risk-submission";
import { OPERATION_EVIDENCE_VERSION, type OperationEvidence } from "../agent/lib/operation-evidence";

const mocks=vi.hoisted(()=>({snapshot:vi.fn(),publish:vi.fn(),dismiss:vi.fn(),notify:vi.fn(),state:vi.fn(),request:vi.fn()}));
vi.mock("eve/tools",()=>({defineTool:(definition:unknown)=>definition}));
vi.mock("eve/tools/approval",()=>({never:()=>null}));
vi.mock("../agent/lib/github-api",()=>({authenticatedGitHubRequester:()=>mocks.request,loadPullRequestSnapshot:mocks.snapshot}));
vi.mock("../agent/lib/review-publisher",()=>({publishRiskAssessment:mocks.publish,dismissAgentApprovals:mocks.dismiss}));
vi.mock("../agent/lib/slack-review-notifier",()=>({notifySlackReviewReady:mocks.notify}));
vi.mock("../agent/lib/pr-review-state",()=>({prReviewState:{get:mocks.state}}));
vi.mock("../agent/lib/preview-browser",()=>({previewBrowserState:{get:()=>({active:null})},finishPreviewBrowser:async()=>undefined}));
import submission from "../agent/tools/submit_pr_risk_decision";
const files=[{filename:"src/copy.ts",status:"modified",additions:1,deletions:1,changes:2}];
const snapshot=buildCalibrationSnapshot({files});
const source:OperationEvidence={version:OPERATION_EVIDENCE_VERSION,repository:"your-org/your-repository",baseSha:snapshot.pullRequest.base.sha,headSha:snapshot.pullRequest.head.sha,comparisonBaseSha:snapshot.pullRequest.base.sha,hash:"hash",files,changeUnits:[],coverage:{completeFileMetadata:true,completeChangedText:true,missing:[],callerSearch:"bounded static import search; dynamic and transitive consumers are not established",testsExecuted:false}};
const input={headSha:snapshot.pullRequest.head.sha,consequences:{customer:"low",dataSecurity:"low",recovery:"low"} as const,contextComplete:true,confidence:.99,summary:"Changes contained interface wording; reverting restores the prior text.",evidence:[{path:"src/copy.ts",explanation:"Contained wording"}],findings:[]};
const context={session:{auth:{current:{attributes:{repository:"your-org/your-repository",pull_request_number:"42"}}}},getSandbox:async()=>({run:async()=>({stdout:input.headSha,exitCode:0})})};
// defineTool is mocked as its definition, to exercise authored execute logic.
const execute=(submission as unknown as {execute:(input:unknown,ctx:unknown)=>Promise<Record<string,unknown>>}).execute;
beforeEach(()=>{vi.clearAllMocks();mocks.snapshot.mockResolvedValue(snapshot);mocks.state.mockReturnValue({evidence:source,triage:null});mocks.publish.mockResolvedValue({reviewId:1});mocks.dismiss.mockResolvedValue({dismissed:1,failed:[]});mocks.notify.mockResolvedValue({status:"disabled"});});
describe("categorical publication boundaries",()=>{
  it("publishes a fully reviewed low category through the existing deterministic gates",async()=>{
    const result=await execute(input,context);
    expect(result.disposition).toBe("approve");expect(mocks.publish.mock.calls[0]?.[0].finalRisk.consequences).toEqual(input.consequences);
  });
  it("does not approve without source evidence or with a mismatched checkout",async()=>{
    mocks.state.mockReturnValue({evidence:null,triage:null});
    expect((await execute(input,context)).disposition).toBe("needs_human");
    mocks.state.mockReturnValue({evidence:source,triage:null});
    const ctx={...context,getSandbox:async()=>({run:async()=>({stdout:"c".repeat(40),exitCode:0})})};
    expect((await execute(input,ctx)).disposition).toBe("needs_human");
  });
  it("Jev low cannot bypass human-only paths or green-check requirements",async()=>{
    const snapshotWithAuth=buildCalibrationSnapshot({files:[{...files[0]!,filename:"src/lib/auth.ts"}]});
    mocks.snapshot.mockResolvedValue(snapshotWithAuth);mocks.state.mockReturnValue({evidence:{...source,files:snapshotWithAuth.files},triage:{band:"low",lane:"low_candidate"}});
    // Every flagged surface must be answered before anything is published.
    expect((await execute(input,context)).status).toBe("assessment_required");
    expect(mocks.publish).not.toHaveBeenCalled();
    const changed=(code:string)=>({code,changesProtection:true,explanation:"Changes the session check."});
    expect((await execute({...input,surfaceAssessments:[changed("authentication-or-authorization-boundary"),changed("authentication-authorization-or-tenant-boundary")]},context)).disposition).toBe("needs_human");
    mocks.snapshot.mockResolvedValue({...snapshot,checkRuns:[]});
    expect((await execute(input,context)).status).toBe("checks_not_ready");
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });
  it("does not publish a stale review or silently downgrade a blocking finding without a path",async()=>{
    expect((await execute({...input,headSha:"c".repeat(40)},context)).status).toBe("stale");
    expect((await execute({...input,findings:[{severity:"high",title:"Data loss",body:"Needs source evidence"}]},context)).status).toBe("evidence_required");
    expect(mocks.publish).not.toHaveBeenCalled();expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.dismiss).toHaveBeenCalledWith(expect.objectContaining({currentSha:input.headSha,includeCurrentSha:true}));
  });
  it("publishes nothing for a PR that was merged or closed during the review",async()=>{
    mocks.snapshot.mockResolvedValue({...snapshot,pullRequest:{...snapshot.pullRequest,state:"closed",merged:true}});
    expect((await execute(input,context)).status).toBe("not_open");
    expect(mocks.publish).not.toHaveBeenCalled();expect(mocks.notify).not.toHaveBeenCalled();
  });
});
