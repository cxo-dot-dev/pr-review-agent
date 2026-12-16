import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { evaluateCheckGate } from "./check-gate";
import { runtimePolicy } from "./config";
import { evaluateApprovalDecision } from "./decision";
import { prepareRiskFindings } from "./finding-guards";
import type { OperationEvidence } from "./operation-evidence";
import { classifyOperationEvidence, globalMutationFloor } from "./operation-triage";
import type { RiskDecisionInput } from "./risk-decision-input";
import { buildRiskContext } from "./risk-context";
import { applySurfaceAssessments, calculateConsequenceRisk, calculatePolicyAssessment, displayedRiskBand, unassessedSurfaces } from "./risk-policy";
import { reviewContextIsComplete } from "./review-evidence-gate";
import type { PullRequestFile, PullRequestSnapshot, ReviewThreadSummary } from "./types";

/**
 * Offline replay of a recorded PR for model evals (evals/replay).
 * agent/hooks/replay.ts maps a session to its case; the two risk tools delegate here.
 *
 * Turned on only when ENG_AGENT_REPLAY_DIR names a directory of recorded cases.
 * Replay tools never call GitHub, Slack, Blob or the preview: they serve the
 * recorded context in the production shape and score the submission with the
 * production risk and decision code, without publishing anything.
 */
export const REPLAY_CASE_MARKER = /\[replay-case: (\d{1,7})\]/u;

export interface RecordedReplayCase {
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
}

export function replayDirectory(): string | null {
  const value = process.env.ENG_AGENT_REPLAY_DIR?.trim();
  return value ? value : null;
}

function sessionFile(directory: string, sessionId: string): string {
  return join(directory, ".sessions", `${sessionId.replace(/[^\w.-]/gu, "_")}.json`);
}

/**
 * Remembers which recorded case a session replays. Written by agent/hooks/replay.ts
 * when the eval's message arrives, read by the tools, so it works across workflow steps.
 */
export function recordReplaySession(sessionId: string, pullNumber: number): void {
  const directory = replayDirectory();
  if (!directory) return;
  mkdirSync(join(directory, ".sessions"), { recursive: true });
  writeFileSync(sessionFile(directory, sessionId), JSON.stringify({ pullNumber }));
}

/** The recorded case for this session, or null outside a replay. */
export function replayCaseForSession(sessionId: string): { directory: string; recorded: RecordedReplayCase; pullNumber: number } | null {
  const directory = replayDirectory();
  if (!directory) return null;
  const file = sessionFile(directory, sessionId);
  if (!existsSync(file)) return null;
  const { pullNumber } = JSON.parse(readFileSync(file, "utf8")) as { pullNumber: number };
  return { directory, pullNumber, recorded: loadReplayCase(directory, pullNumber) };
}

export function loadReplayCase(directory: string, pullNumber: number): RecordedReplayCase {
  return JSON.parse(readFileSync(join(directory, `${pullNumber}.json`), "utf8")) as RecordedReplayCase;
}

export function loadReplayWorkspace(directory: string, pullNumber: number): Record<string, string> {
  return JSON.parse(gunzipSync(readFileSync(join(directory, `${pullNumber}.workspace.json.gz`))).toString("utf8")) as Record<string, string>;
}

/**
 * The PR as it looked when it was ready for review. Approval gates that do not
 * depend on the model (checks, Bugbot replies, other threads, earlier reviews)
 * are held satisfied so the replay measures the model's judgment alone.
 */
export function replaySnapshot(recorded: RecordedReplayCase): PullRequestSnapshot {
  const policy = runtimePolicy(recorded.repository);
  const checkNames = [...new Set([...policy.requiredSuccessChecks, ...policy.requiredChecks])];
  const [owner, repo] = recorded.repository.split("/") as [string, string];
  return {
    owner,
    repo,
    pullRequest: {
      number: recorded.pullNumber,
      title: recorded.title,
      body: recorded.body,
      state: "open",
      draft: false,
      mergeable: true,
      additions: recorded.additions,
      deletions: recorded.deletions,
      changed_files: recorded.changedFiles,
      user: { login: recorded.author, type: "User" },
      base: { ref: recorded.baseRef, sha: recorded.baseSha, repo: { full_name: recorded.repository } },
      head: { ref: "replay", sha: recorded.headSha, repo: { full_name: recorded.repository } },
    },
    files: recorded.files,
    checkRuns: (checkNames.length ? checkNames : ["lint"]).map((name, index) => (
      { id: index + 1, name, status: "completed", conclusion: "success" }
    )),
    statuses: [],
    reviews: [],
    reviewThreads: {
      known: true,
      unresolved: 0,
      bugbot: (recorded.reviewThreads.bugbot ?? []).map((thread) => ({ ...thread, addressed: true })),
    },
  };
}

export const REPLAY_PREVIEW_CHECK = {
  eligible: false,
  reason: "Offline replay: the preview check is not run. Do not open the preview browser; judge from the diff and source.",
} as const;

/** get_pr_risk_context for a replayed session: writes the recorded checkout into the sandbox, returns the recorded context. */
export async function replayGetRiskContext(
  replay: { directory: string; pullNumber: number; recorded: RecordedReplayCase },
  sandbox: { writeTextFile(input: { path: string; content: string }): PromiseLike<unknown> },
) {
  const entries = Object.entries(loadReplayWorkspace(replay.directory, replay.pullNumber));
  for (let i = 0; i < entries.length; i += 8) {
    await Promise.all(entries.slice(i, i + 8).map(([path, content]) => sandbox.writeTextFile({ path, content })));
  }
  return {
    ...(await replayRiskContext(replay.recorded)),
    replayCheckout: "Offline replay: /workspace holds the changed files at the exact head and the full diff in /workspace/pr.diff (lockfiles omitted). It is not a git repository; skip git commands.",
  };
}

export async function replayRiskContext(recorded: RecordedReplayCase) {
  const policy = runtimePolicy(recorded.repository);
  const snapshot = replaySnapshot(recorded);
  const checkGate = evaluateCheckGate(snapshot.checkRuns, snapshot.statuses, policy, snapshot.files);
  const policyAssessment = calculatePolicyAssessment(snapshot.files);
  // Jev is not called in replay; every model gets the same full-review lane.
  const operationTriage = await classifyOperationEvidence(recorded.evidence, policyAssessment, { disabled: true });
  return buildRiskContext({
    repository: recorded.repository,
    pullNumber: recorded.pullNumber,
    snapshot,
    checkGate,
    policyAssessment,
    operationEvidenceStatus: "revision_verified (recorded for offline replay)",
    operationEvidence: recorded.evidence,
    operationTriage,
    previewCheck: REPLAY_PREVIEW_CHECK,
  });
}

/** Scores a submission exactly as submit_pr_risk_decision does, minus GitHub, preview and publishing. */
export function scoreReplayDecision(recorded: RecordedReplayCase, input: RiskDecisionInput) {
  const policy = runtimePolicy(recorded.repository);
  const snapshot = replaySnapshot(recorded);
  if (input.headSha !== recorded.headSha) {
    return { status: "stale" as const, reason: "The submitted headSha is not the replayed head.", reviewedSha: input.headSha, currentSha: recorded.headSha };
  }
  const checkGate = evaluateCheckGate(snapshot.checkRuns, snapshot.statuses, policy, snapshot.files);
  if (input.findings.some((f) => f.severity !== "low" && !f.path?.trim())) {
    return { status: "evidence_required" as const, reason: "A medium/high finding needs a concrete source path. No new decision was published." };
  }
  const preparedFindings = prepareRiskFindings(input.findings);
  const basePolicy = calculatePolicyAssessment(snapshot.files);
  const missingSurfaces = unassessedSurfaces(basePolicy, input.surfaceAssessments ?? []);
  if (missingSurfaces.length > 0) {
    return {
      status: "assessment_required" as const,
      reason: `Answer each surface's question from get_pr_risk_context surfacesToAssess before submitting. Missing: ${missingSurfaces.join(", ")}. Nothing was published.`,
    };
  }
  const policyAssessment = applySurfaceAssessments(basePolicy, input.surfaceAssessments ?? []);
  const finalRisk = calculateConsequenceRisk({
    consequences: input.consequences,
    operationFloor: globalMutationFloor(recorded.evidence),
    confidence: input.confidence,
    findings: preparedFindings.findings,
    policy: policyAssessment,
    minimumConfidence: policy.minimumConfidence,
  });
  const decision = evaluateApprovalDecision({
    contextComplete: reviewContextIsComplete({ evidence: recorded.evidence, snapshot, consequences: input.consequences, reviewerContextComplete: input.contextComplete, checkoutMatches: true }),
    snapshot,
    checkGate,
    finalRisk,
    findings: preparedFindings.findings,
    repositories: policy.repositories,
    baseBranches: policy.baseBranches,
    minimumConfidence: policy.minimumConfidence,
    confidence: input.confidence,
    policy: policyAssessment,
    previewBlocker: null,
  });
  const consequences = finalRisk.consequences;
  return {
    status: "scored" as const,
    reply: [
      `${decision.disposition === "approve" ? "Approved" : decision.disposition === "request_changes" ? "Changes requested" : "Needs a human reviewer"} · risk ${displayedRiskBand(finalRisk)}${consequences ? ` (customer ${consequences.customer ?? "unknown"}, data/security ${consequences.dataSecurity ?? "unknown"}, recovery ${consequences.recovery ?? "unknown"})` : ""}.`,
      "Offline replay: nothing was published.",
    ].join("\n"),
    headSha: input.headSha,
    risk: finalRisk,
    displayedRisk: displayedRiskBand(finalRisk),
    disposition: decision.disposition,
    automaticApproval: decision.disposition === "approve",
    approvalBlockers: decision.blockers,
    clearedSurfaces: policyAssessment.clearedSurfaces ?? [],
    findingAdjustments: preparedFindings.adjustments,
    droppedFindingCount: preparedFindings.droppedCount,
  };
}
