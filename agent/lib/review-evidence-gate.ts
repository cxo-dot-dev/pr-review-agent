import { OPERATION_EVIDENCE_VERSION, type OperationEvidence } from "./operation-evidence";
import type { PullRequestSnapshot, RiskConsequences } from "./types";

export function reviewContextIsComplete(input: {
  evidence: OperationEvidence | null; snapshot: PullRequestSnapshot;
  consequences: RiskConsequences; reviewerContextComplete: boolean; checkoutMatches: boolean;
}): boolean {
  const e=input.evidence, p=input.snapshot.pullRequest;
  return Boolean(e && e.version === OPERATION_EVIDENCE_VERSION &&
    e.repository === `${input.snapshot.owner}/${input.snapshot.repo}` && e.headSha === p.head.sha && e.baseSha === p.base.sha &&
    e.coverage.completeFileMetadata && e.coverage.completeChangedText && e.files.length === p.changed_files &&
    JSON.stringify([...e.files].sort((a,b)=>a.filename.localeCompare(b.filename))) === JSON.stringify([...input.snapshot.files].sort((a,b)=>a.filename.localeCompare(b.filename))) &&
    input.reviewerContextComplete && input.checkoutMatches &&
    input.consequences.customer !== null && input.consequences.dataSecurity !== null && input.consequences.recovery !== null);
}
