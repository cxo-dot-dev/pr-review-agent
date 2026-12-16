import { unaddressedBugbotThreads } from "./bugbot";
import type { CheckGateResult } from "./check-gate";
import type { FinalRisk, PolicyAssessment } from "./risk-policy";
import type { PullRequestSnapshot, RiskFinding } from "./types";

export type ReviewDisposition = "approve" | "request_changes" | "needs_human";

export interface ApprovalDecision {
  disposition: ReviewDisposition;
  blockers: readonly string[];
}

export function evaluateApprovalDecision(input: {
  snapshot: PullRequestSnapshot;
  checkGate: CheckGateResult;
  finalRisk: FinalRisk;
  findings: readonly RiskFinding[];
  repositories: readonly string[];
  baseBranches: readonly string[];
  minimumConfidence: number;
  confidence: number;
  policy: PolicyAssessment;
  contextComplete?: boolean;
  /** From previewApprovalBlocker: set when a customer-facing change was not verified on the preview. */
  previewBlocker?: string | null;
}): ApprovalDecision {
  const { pullRequest } = input.snapshot;
  const fullName = `${input.snapshot.owner}/${input.snapshot.repo}`;
  const blockers: string[] = [];
  if (input.contextComplete === false) blockers.push("relevant source or caller evidence is incomplete or the checkout is not the reviewed commit");

  if (!input.repositories.includes(fullName)) blockers.push(`repository ${fullName} is not allowlisted`);
  if (!input.baseBranches.includes(pullRequest.base.ref)) {
    blockers.push(`base branch ${pullRequest.base.ref} is not allowlisted`);
  }
  if (pullRequest.state !== "open") blockers.push("pull request is not open");
  if (pullRequest.draft) blockers.push("pull request is a draft");
  if (pullRequest.mergeable === false) blockers.push("pull request has merge conflicts");
  if (pullRequest.head.repo?.full_name !== pullRequest.base.repo.full_name) {
    blockers.push("fork pull requests require human approval");
  }
  if (!input.checkGate.ready) blockers.push("configured check gate is not green");
  if (!input.snapshot.reviewThreads.known) blockers.push("review-thread resolution could not be verified");
  const unanswered = unaddressedBugbotThreads(input.snapshot.reviewThreads).length;
  if (unanswered > 0) blockers.push(`${unanswered} Bugbot finding(s) without a reply`);
  if (input.snapshot.reviewThreads.unresolved > 0) {
    blockers.push(`${input.snapshot.reviewThreads.unresolved} unresolved review thread(s)`);
  }
  if (hasActiveHumanChangeRequest(input.snapshot)) blockers.push("an active changes-requested review exists");
  blockers.push(
    ...input.policy.humanReviewRequirements.map(
      (requirement) => `human-only surface: ${requirement.reason}`,
    ),
  );
  blockers.push(
    ...input.policy.reviewability.reasons.map(
      (reason) => `autonomous reviewability limit: ${reason}`,
    ),
  );
  if (input.previewBlocker) blockers.push(input.previewBlocker);
  if (input.finalRisk.band !== "low") blockers.push(`risk is ${input.finalRisk.band}, not low`);
  if (input.confidence < input.minimumConfidence) blockers.push("assessment confidence is below policy");
  const hasBlockingFinding = input.findings.some((finding) => finding.severity !== "low");
  if (hasBlockingFinding) {
    blockers.push("a medium or high finding exists");
  }

  const disposition: ReviewDisposition = hasBlockingFinding
    ? "request_changes"
    : blockers.length > 0
      ? "needs_human"
      : "approve";
  return { disposition, blockers };
}

function hasActiveHumanChangeRequest(snapshot: PullRequestSnapshot): boolean {
  const latest = new Map<string, string>();
  for (const review of [...snapshot.reviews].sort((left, right) => left.id - right.id)) {
    const login = review.user?.login;
    const state = review.state.toUpperCase();
    if (
      !login ||
      !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state) ||
      (review.user?.type === "Bot" && review.body?.includes("pr-review-agent:risk"))
    ) continue;
    latest.set(login.toLowerCase(), state);
  }
  return [...latest.values()].some((state) => state === "CHANGES_REQUESTED");
}
