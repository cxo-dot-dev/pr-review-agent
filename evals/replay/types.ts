import type { OperationEvidence } from "../../agent/lib/operation-evidence";
import type { PullRequestFile, ReviewThreadSummary, RiskBand } from "../../agent/lib/types";

/** One review recorded on the PR. Band, disposition and confidence are parsed from the reviewer's table. */
export interface HistoricalReview {
  author: string;
  state: string;
  commitId: string;
  submittedAt: string;
  band?: string;
  disposition?: string;
  confidence?: number;
}

/** Everything the replay serves in place of GitHub and the sandbox checkout. */
export interface ReplayCase {
  id: string;
  repository: string;
  pullNumber: number;
  title: string;
  body: string;
  author: string;
  baseRef: string;
  headSha: string;
  baseSha: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  files: PullRequestFile[];
  reviewThreads: ReviewThreadSummary;
  evidence: OperationEvidence;
  history: { reviews: HistoricalReview[]; merged: boolean; mergedAt: string | null };
  collectedAt: string;
}

/** Whether PR Review Agent may approve on her own, or a human must look. */
export type ExpectedDisposition = "approve" | "human";

/**
 * Where a label comes from, strongest first:
 * - human-outcome: PR Review Agent approved, the PR merged, and nothing was reverted or fixed after.
 * - owner-feedback: the repository owner said what the verdict should have been.
 * - policy-floor: a hard human-only surface decides the disposition.
 * - adjudicated: the current calibration rubric (agent/lib/risk-calibration.ts) applied by hand.
 *   These need the owner's confirmation; the summary reports them separately.
 */
export type LabelSource = "human-outcome" | "owner-feedback" | "policy-floor" | "adjudicated";

export interface ReplayLabel {
  pullNumber: number;
  band: RiskBand;
  /** Bands that also count as correct. Always includes `band`. */
  acceptableBands?: readonly RiskBand[];
  disposition: ExpectedDisposition;
  source: LabelSource;
  note: string;
}
