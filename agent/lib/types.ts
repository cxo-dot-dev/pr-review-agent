export type RiskBand = "low" | "medium" | "high";
export type FindingSeverity = RiskBand;
export interface RiskConsequences {
  customer: RiskBand | null;
  dataSecurity: RiskBand | null;
  recovery: RiskBand | null;
}

export interface RiskDimensions {
  changeSurface: number;
  blastRadius: number;
  reversibility: number;
  dataSecurity: number;
  operationalRisk: number;
  verificationGap: number;
}

export interface RiskFinding {
  severity: FindingSeverity;
  title: string;
  body: string;
  path?: string | undefined;
  line?: number | undefined;
}

export interface RiskEvidence {
  path: string;
  explanation: string;
}

export interface PullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  /** Unified diff from GitHub; absent for binary or very large files. */
  patch?: string;
}

export interface PullRequestDetails {
  number: number;
  title: string;
  body: string | null;
  state: string;
  merged?: boolean;
  draft: boolean;
  mergeable: boolean | null;
  additions: number;
  deletions: number;
  changed_files: number;
  user: { login: string; type: string };
  base: { ref: string; sha: string; repo: { full_name: string } };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

export interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app?: { slug?: string | null } | null;
  /** The workflow run (check suite) this job belongs to. */
  check_suite?: { id?: number | null } | null;
  completed_at?: string | null;
  external_id?: string | null;
  output?: {
    title?: string | null;
    summary?: string | null;
    text?: string | null;
  } | null;
}

export interface CommitStatus {
  id: number;
  context: string;
  state: string;
  updated_at?: string;
}

export interface PullRequestReview {
  id: number;
  state: string;
  body: string | null;
  commit_id: string | null;
  submitted_at: string | null;
  user: { login: string; type: string } | null;
}

export interface BugbotThreadAnswer {
  author: string;
  body: string;
}

/** A Bugbot finding and the replies to it. Titles and replies are untrusted text. */
export interface BugbotThread {
  title: string;
  severity: string | null;
  path: string | null;
  url: string | null;
  resolved: boolean;
  outdated: boolean;
  answers: readonly BugbotThreadAnswer[];
  /** Someone replied, or the code changed under it and it was resolved. */
  addressed: boolean;
}

export interface ReviewThreadSummary {
  known: boolean;
  /** Unresolved threads other than Bugbot findings; those are gated by `bugbot`. */
  unresolved: number;
  bugbot?: readonly BugbotThread[];
}

export interface PullRequestSnapshot {
  owner: string;
  repo: string;
  pullRequest: PullRequestDetails;
  files: readonly PullRequestFile[];
  checkRuns: readonly CheckRun[];
  statuses: readonly CommitStatus[];
  reviews: readonly PullRequestReview[];
  reviewThreads: ReviewThreadSummary;
}

export type GitHubMethod = "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
export type GitHubRequester = <T>(method: GitHubMethod, path: string, body?: object) => Promise<T>;
