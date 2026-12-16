import { RISK_CHECK_NAME } from "./config";
import type { CheckRun, CommitStatus, PullRequestFile } from "./types";

export interface CheckGatePolicy {
  requiredSuccessChecks: readonly string[];
  /** Must be present on the head commit; any accepted conclusion passes. */
  requiredChecks?: readonly string[];
  allowedNeutralChecks: readonly string[];
  allowedSkippedChecks: readonly string[];
  /** Checks that wait on this bot's own approval (for example your merge-gate status). Never waited on. */
  ignoredChecks?: readonly string[];
  /** Required checks a docs-only PR never gets (Vercel skips the build for docs). */
  docsOnlyOptionalChecks?: readonly string[];
}

export interface CheckGateResult {
  ready: boolean;
  missing: readonly string[];
  pending: readonly string[];
  blocking: readonly string[];
  accepted: readonly string[];
}

const BLOCKING_CONCLUSIONS = new Set([
  "action_required",
  "cancelled",
  "failure",
  "stale",
  "startup_failure",
  "timed_out",
]);

export function evaluateCheckGate(
  runs: readonly CheckRun[],
  statuses: readonly CommitStatus[],
  policy: CheckGatePolicy,
  files?: readonly PullRequestFile[],
): CheckGateResult {
  // "Merge gate" waits for this bot's approval, so waiting on it would deadlock.
  const ignored = new Set([RISK_CHECK_NAME, ...(policy.ignoredChecks ?? [])]);
  const canonical = canonicalCheckName(policy);
  const latestRuns = latestByName(
    runs.map((run) => ({ ...run, name: canonical(run.name) })).filter((run) => !ignored.has(run.name)),
  );
  const latestStatuses = latestByName(
    statuses.map((status) => ({ ...status, name: canonical(status.context) })).filter((status) => !ignored.has(status.name)),
  );
  const optional = files && isDocsOnly(files) ? new Set(policy.docsOnlyOptionalChecks ?? []) : new Set<string>();
  const required = new Set(policy.requiredSuccessChecks.filter((name) => !optional.has(name)));
  const observedNames = new Set([
    ...latestRuns.map((run) => run.name),
    ...latestStatuses.map((status) => status.name),
  ]);
  const missing = [...new Set([...required, ...(policy.requiredChecks ?? [])])]
    .filter((name) => !observedNames.has(name));
  const pending: string[] = [];
  const blocking: string[] = [];
  const accepted: string[] = [];
  const cleanlySkipped = new Set<string>();

  for (const run of latestRuns) {
    if (run.status !== "completed" || run.conclusion === null) {
      pending.push(run.name);
      continue;
    }

    if (run.conclusion === "success") {
      accepted.push(run.name);
      continue;
    }

    if (run.conclusion === "neutral" && policy.allowedNeutralChecks.includes(run.name)) {
      accepted.push(`${run.name} (neutral)`);
      continue;
    }

    if (run.conclusion === "skipped" && policy.allowedSkippedChecks.includes(run.name)) {
      accepted.push(`${run.name} (skipped)`);
      continue;
    }

    // CI skips jobs that don't apply to a PR (for example tests and lint, or a Quality
    // workflow on docs-only PRs). GitHub also reports "skipped" for a job whose `needs`
    // failed, so a skip only counts when nothing else in the same workflow run failed
    // or is still running.
    if (run.conclusion === "skipped") {
      if (workflowRunIsClean(run, latestRuns)) {
        cleanlySkipped.add(run.name);
        accepted.push(`${run.name} (skipped)`);
      } else {
        blocking.push(`${run.name} (skipped, its workflow run did not pass)`);
      }
      continue;
    }

    const suffix = BLOCKING_CONCLUSIONS.has(run.conclusion)
      ? run.conclusion
      : `${run.conclusion}, not on the allowed list`;
    blocking.push(`${run.name} (${suffix})`);
  }

  for (const status of latestStatuses) {
    if (status.state === "pending") {
      pending.push(status.name);
    } else if (status.state === "success") {
      accepted.push(status.name);
    } else {
      blocking.push(`${status.name} (${status.state})`);
    }
  }

  for (const name of required) {
    const run = latestRuns.find((item) => item.name === name);
    const status = latestStatuses.find((item) => item.name === name);
    // A required check that didn't apply to this PR and was skipped cleanly passes too.
    const succeeded = run?.status === "completed" && (run.conclusion === "success" || cleanlySkipped.has(name));
    const statusSucceeded = status?.state === "success";
    if (!succeeded && !statusSucceeded && !missing.includes(name) && !pending.includes(name)) {
      blocking.push(`${name} (required success)`);
    }
  }

  return {
    ready: missing.length === 0 && pending.length === 0 && blocking.length === 0,
    missing: uniqueSorted(missing),
    pending: uniqueSorted(pending),
    blocking: uniqueSorted(blocking),
    accepted: uniqueSorted(accepted),
  };
}

/**
 * Maps a reported check name onto the configured name it stands for. Vercel names its
 * commit status "Vercel" for a repository with one linked project, and "Vercel – <project>"
 * once more than one project is linked , so a configured
 * "Vercel" also matches "Vercel – my-app". Names that match nothing are kept as they are.
 */
export function canonicalCheckName(policy: CheckGatePolicy): (name: string) => string {
  const configured = [...new Set([
    ...policy.requiredSuccessChecks,
    ...(policy.requiredChecks ?? []),
    ...policy.allowedNeutralChecks,
    ...policy.allowedSkippedChecks,
    ...(policy.docsOnlyOptionalChecks ?? []),
  ])];
  return (name) => {
    if (configured.includes(name)) return name;
    const match = /^(.+?) [–-] .+$/u.exec(name);
    const base = match?.[1];
    return base !== undefined && configured.includes(base) ? base : name;
  };
}

/** Every changed file is documentation or markdown. */
export function isDocsOnly(files: readonly PullRequestFile[]): boolean {
  return files.length > 0 && files.every((file) =>
    /(^|\/)(docs?|README|CHANGELOG)(\/|\.|$)/iu.test(file.filename) || /\.(md|mdx)$/iu.test(file.filename));
}

/** Missing only checks a docs-only PR may lack, so the changed files decide readiness. */
export function onlyMissingDocsOptional(gate: CheckGateResult, policy: CheckGatePolicy): boolean {
  const optional = new Set(policy.docsOnlyOptionalChecks ?? []);
  return !gate.ready && gate.pending.length === 0 && gate.blocking.length === 0 &&
    gate.missing.length > 0 && gate.missing.every((name) => optional.has(name));
}

/** No other job in this run's workflow run failed or is unfinished. Unknown suite: every run counts. */
function workflowRunIsClean(run: CheckRun, runs: readonly CheckRun[]): boolean {
  const suite = run.check_suite?.id ?? null;
  return runs.every((other) => {
    if (other === run || other.conclusion === "skipped") return true;
    if (suite !== null && (other.check_suite?.id ?? null) !== suite) return true;
    return other.status === "completed" && other.conclusion !== null &&
      !BLOCKING_CONCLUSIONS.has(other.conclusion);
  });
}

function latestByName<T extends { name: string; id: number }>(items: readonly T[]): T[] {
  const result = new Map<string, T>();
  for (const item of items) {
    const current = result.get(item.name);
    if (!current || item.id > current.id) result.set(item.name, item);
  }
  return [...result.values()];
}

function uniqueSorted(items: readonly string[]): string[] {
  return [...new Set(items)].sort((a, b) => a.localeCompare(b));
}
