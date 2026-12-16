import type { CheckGateResult } from "./check-gate";
import type { GitHubRequester } from "./types";

const WAITING_MARKER_PREFIX = "<!-- pr-review-agent:waiting-checks";
const AUTHOR_CHECKS_MARKER = "<!-- pr-review-agent:author-checks -->";

export function checkGateFingerprint(gate: CheckGateResult): string {
  const parts = [
    ...gate.missing.map((name) => `missing:${name}`),
    ...gate.pending.map((name) => `pending:${name}`),
    ...gate.blocking.map((name) => `blocking:${name}`),
  ];
  return parts.join("|") || "none";
}

export function waitingChecksMarker(sha: string, gate: CheckGateResult): string {
  return `${WAITING_MARKER_PREFIX} sha=${sha} fingerprint=${checkGateFingerprint(gate)} -->`;
}

export function checkGateNextStep(gate: CheckGateResult): string {
  const hasBlocking = gate.blocking.length > 0;
  const hasWait = gate.missing.length > 0 || gate.pending.length > 0;
  if (hasBlocking && hasWait) {
    return "Fix the failing or not-allowed checks first, then wait for the remaining required checks on this head. Review starts automatically when the check gate is green.";
  }
  if (hasBlocking) {
    return "Fix the failing or not-allowed checks, then push or re-run them. Review starts automatically when the check gate is green.";
  }
  return "Wait for the required checks to finish on this head. Review starts automatically when the check gate is green.";
}

export function formatCheckGateWait(gate: CheckGateResult, sha: string): string {
  const shortSha = sha.slice(0, 7);
  const waitingOn = [
    ...gate.missing.map((name) => `${name} (missing)`),
    ...gate.pending.map((name) => `${name} (pending)`),
    ...gate.blocking,
  ].join(" · ");

  return [
    inputHeading(gate, shortSha),
    "",
    `**Waiting on:** ${waitingOn || "configured check gate is not green"}`,
    "",
    `**Next step:** ${checkGateNextStep(gate)}`,
    "",
    AUTHOR_CHECKS_MARKER,
    waitingChecksMarker(sha, gate),
  ].join("\n");
}

function inputHeading(gate: CheckGateResult, shortSha: string): string {
  return gate.blocking.length > 0
    ? `🛠️ **Author action required** — checks need attention on \`${shortSha}\`.`
    : `⏳ **Checks running** on \`${shortSha}\`.`;
}

export function hasWaitingChecksComment(
  comments: readonly { body?: string | null }[],
  sha: string,
  gate: CheckGateResult,
): boolean {
  const marker = waitingChecksMarker(sha, gate);
  return comments.some((comment) => comment.body?.includes(marker));
}

export async function notifyWaitingOnChecks(input: {
  request: GitHubRequester;
  post: (body: string) => Promise<unknown>;
  owner: string;
  repo: string;
  pullNumber: number;
  sha: string;
  gate: CheckGateResult;
  botLogin: string;
  authorLogin: string;
}): Promise<"posted" | "updated" | "skipped"> {
  // Normal CI progress belongs in GitHub's checks panel, not the PR timeline.
  if (!input.gate.ready && input.gate.blocking.length === 0) return "skipped";

  const prefix = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/issues`;
  type Comment = { id: number; body?: string | null; user?: { login: string; type: string } | null };
  let existing: Comment | undefined;
  for (let page = 1; ; page += 1) {
    const comments = await input.request<Comment[]>(
      "GET", `${prefix}/${input.pullNumber}/comments?per_page=100&page=${page}`,
    );
    for (const comment of comments) {
      if (comment.user?.type === "Bot" &&
          comment.user.login.toLowerCase() === input.botLogin.toLowerCase() &&
          (comment.body?.includes(AUTHOR_CHECKS_MARKER) || comment.body?.includes(WAITING_MARKER_PREFIX)) &&
          (!existing || comment.id > existing.id)) existing = comment;
    }
    if (comments.length < 100) break;
  }

  if (input.gate.ready && !existing) return "skipped";
  const body = input.gate.ready
    ? `✅ **Checks passed** on \`${input.sha.slice(0, 7)}\`. No CI fixes needed. See GitHub for the current review status.\n\n${AUTHOR_CHECKS_MARKER}`
    : `@${input.authorLogin}\n\n${formatCheckGateWait(input.gate, input.sha)}`;
  if (existing?.body === body) return "skipped";
  if (existing) {
    await input.request("PATCH", `${prefix}/comments/${existing.id}`, { body });
    return "updated";
  }
  await input.post(body);
  return "posted";
}
