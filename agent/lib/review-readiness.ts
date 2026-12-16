import { unaddressedBugbotThreads } from "./bugbot";
import { evaluateCheckGate } from "./check-gate";
import { runtimePolicy } from "./config";
import type { PullRequestReview, PullRequestSnapshot } from "./types";

export type ReviewPreparationBlocker =
  | "outside_scope"
  | "closed"
  | "draft"
  | "conflict"
  | "mergeability_unknown"
  | "waiting_for_checks"
  | "review_threads_unknown"
  | "bugbot_unanswered"
  | "unresolved_threads"
  | "changes_requested";

/** Author preparation is separate from risk and eligibility for bot approval. */
export function reviewPreparationBlocker(
  snapshot: PullRequestSnapshot,
  policy = runtimePolicy(`${snapshot.owner}/${snapshot.repo}`),
): ReviewPreparationBlocker | null {
  const pr = snapshot.pullRequest;
  if (!policy.repositories.includes(`${snapshot.owner}/${snapshot.repo}`) ||
      !policy.baseBranches.includes(pr.base.ref)) return "outside_scope";
  if (pr.state !== "open") return "closed";
  if (pr.draft) return "draft";
  if (pr.mergeable === false) return "conflict";
  if (pr.mergeable === null) return "mergeability_unknown";
  if (!evaluateCheckGate(snapshot.checkRuns, snapshot.statuses, policy, snapshot.files).ready) return "waiting_for_checks";
  if (!snapshot.reviewThreads.known) return "review_threads_unknown";
  if (unaddressedBugbotThreads(snapshot.reviewThreads).length > 0) return "bugbot_unanswered";
  if (snapshot.reviewThreads.unresolved > 0) return "unresolved_threads";
  if ([...latestHumanReviewStates(snapshot.reviews).values()].some(
    (review) => review.state === "CHANGES_REQUESTED",
  )) return "changes_requested";
  return null;
}

export function latestHumanReviewStates(
  reviews: readonly PullRequestReview[],
): Map<string, { state: string; commitId: string | null }> {
  const result = new Map<string, { state: string; commitId: string | null }>();
  for (const review of [...reviews].sort((left, right) => left.id - right.id)) {
    const login = review.user?.login;
    const state = review.state.toUpperCase();
    // A conversational comment does not dismiss a prior approval or change request.
    if (!login || review.user?.type === "Bot" || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state)) continue;
    result.set(login.toLowerCase(), { state, commitId: review.commit_id });
  }
  return result;
}
