import {
  defaultGitHubAuth,
  githubChannel,
  type GitHubEventContext,
  type GitHubInboundContext,
  type GitHubJsonObject,
} from "eve/channels/github";
import { evaluateCheckGate, onlyMissingDocsOptional, type CheckGateResult } from "../lib/check-gate";
import { notifyWaitingOnChecks } from "../lib/check-gate-guidance";
import { RISK_CHECK_NAME, runtimePolicy, slackReviewConfig } from "../lib/config";
import { githubCredentials } from "../lib/github-credentials";
import { loadPullRequestCheckState, loadPullRequestSnapshot, listPullRequestReviews } from "../lib/github-api";
import { notifyStaleApprovalWarning } from "../lib/stale-approval-guidance";
import { invalidateSlackReviewHandoffs, type HandoffEndCause } from "../lib/slack-review-notifier";
import { readSlackHandoffReceipt } from "../lib/slack-handoff";
import { reviewPreparationBlocker } from "../lib/review-readiness";
import { dismissAgentApprovals, riskAssessmentMarker } from "../lib/review-publisher";
import {
  isRiskReviewCompletion,
  riskReviewRetirementToken,
} from "../lib/risk-session";
import type { GitHubMethod, GitHubRequester, PullRequestDetails, PullRequestReview, PullRequestSnapshot } from "../lib/types";

const botName = process.env.ENG_AGENT_BOT_NAME ?? "pr-review-agent";
const SESSION_PAUSED_NOTICE =
  `I stopped partway through this review because it ran past my usage limit. Mention @${botName} to start a fresh review.`;

/** Exported for tests. */
export function turnFailedNotice(details: unknown): string {
  const errorId = typeof details === "object" && details !== null && "errorId" in details &&
    typeof (details as { errorId: unknown }).errorId === "string"
    ? (details as { errorId: string }).errorId
    : null;
  return [
    `I hit an internal error partway through this review and reset. Mention @${botName} to start a fresh review.`,
    ...(errorId ? ["", `Error id: ${errorId}`] : []),
  ].join("\n");
}

export default githubChannel({
  botName,
  credentials: githubCredentials,
  progress: { reactions: true },
  pullRequestContext: {
    excludedFiles: ["**/package-lock.json", "**/*.snap", "docs/**/*.html"],
  },
  async onComment(ctx, comment) {
    // Keep the default behaviour for @mentions.
    if (mentionsBot(comment.body)) return { auth: defaultGitHubAuth(ctx) };
    // A reply to a Bugbot finding can be the last thing a review waits on, and
    // replying sends no check event, so look again when a review thread gets one.
    const pullNumber = ctx.conversation.pullRequestNumber;
    if (ctx.conversation.kind !== "review_thread" || !pullNumber) return null;
    const dispatch = await eligibleDispatch(ctx, channelRequester(ctx), pullNumber);
    if (!dispatch) return null;
    return {
      ...dispatch,
      context: [
        ...dispatch.context,
        "This review was started by a reply on a review thread. Do not answer the reply. After submit_pr_risk_decision, end with exactly: Risk review published.",
      ],
    };
  },
  async onCheckSuite(ctx, suite) {
    if (!runtimePolicy(ctx.repository.fullName).repositories.includes(ctx.repository.fullName)) return null;
    const pullNumber = suite.pullRequests[0];
    if (!pullNumber || suite.app.slug === botName) return null;

    const request = channelRequester(ctx);
    if (suite.action !== "completed") {
      await invalidateApproval(ctx, request, pullNumber, suite.headSha ?? "unknown", "checks_changed");
      return null;
    }
    if (
      suite.conclusion &&
      !["success", "neutral", "skipped"].includes(suite.conclusion)
    ) {
      await invalidateApproval(ctx, request, pullNumber, suite.headSha ?? "unknown", "checks_changed");
      await notifyIfChecksBlockReview(ctx, request, pullNumber);
      return null;
    }

    return eligibleDispatch(ctx, request, pullNumber);
  },
  async onCheckRun(ctx, checkRun) {
    if (!runtimePolicy(ctx.repository.fullName).repositories.includes(ctx.repository.fullName)) return null;
    const pullNumber = checkRun.pullRequests[0];
    if (!pullNumber) return null;
    const request = channelRequester(ctx);
    if (checkRun.app.slug === botName) return null;
    if (checkRun.action !== "completed") {
      await invalidateApproval(ctx, request, pullNumber, checkRun.headSha ?? "unknown", "checks_changed");
      return null;
    }
    if (!checkRun.conclusion || !["success", "neutral", "skipped"].includes(checkRun.conclusion)) {
      await invalidateApproval(ctx, request, pullNumber, checkRun.headSha ?? "unknown", "checks_changed");
    }
    return eligibleDispatch(ctx, request, pullNumber);
  },
  async onPullRequest(ctx, event) {
    if (!runtimePolicy(ctx.repository.fullName).repositories.includes(ctx.repository.fullName)) return null;
    const sha = event.headSha ?? "unknown";
    if (["synchronize", "converted_to_draft", "closed"].includes(event.action)) {
      await invalidateApproval(
        ctx,
        channelRequester(ctx),
        event.pullRequestNumber,
        sha,
        event.action === "synchronize" ? "new_commits" : event.action === "closed" ? "closed" : "draft",
      );
      return null;
    }
    if (["ready_for_review", "reopened"].includes(event.action)) {
      return eligibleDispatch(ctx, channelRequester(ctx), event.pullRequestNumber);
    }
    return null;
  },
  events: {
    async "message.completed"(data, channel) {
      if (
        data.finishReason === "tool-calls" ||
        !data.message ||
        (channel.state.triggeringCommentId === null && channel.state.reviewCommentId === null)
      ) {
        return;
      }
      if (isRiskReviewCompletion(data.message)) {
        retireRiskReviewSession(channel);
        return;
      }
      await channel.thread.post(data.message);
    },
    async "turn.completed"(_data, channel) {
      // Every turn starts from a fresh session. A reused session inherits scores
      // from earlier heads and spends one shared token budget, and once that budget
      // runs out eve parks the session silently, so later mentions and CI events
      // on the PR go nowhere.
      retireRiskReviewSession(channel);
    },
    async "turn.cancelled"(_data, channel) {
      retireRiskReviewSession(channel);
    },
    async "turn.failed"(data, channel) {
      // A failed turn can leave the session history unusable (for example a tool
      // result recorded twice), and every later mention would replay it and fail
      // the same way. Start the next mention or CI event from a fresh session.
      retireRiskReviewSession(channel);
      await channel.thread.post(turnFailedNotice(data.details)).catch(() => undefined);
    },
    async "session.failed"(_data, channel) {
      // turn.failed already told the PR; only make sure the session is not reused.
      retireRiskReviewSession(channel);
    },
    async "input.requested"(_data, channel) {
      // PR Review Agent has no human-in-the-loop tools, so the only prompt eve can raise
      // here is the session token budget. GitHub cannot answer it, and the session
      // would hold the PR until it times out. Move the PR to a fresh session.
      retireRiskReviewSession(channel);
      await channel.thread.post(SESSION_PAUSED_NOTICE).catch(() => undefined);
    },
  },
});

async function eligibleDispatch(
  ctx: GitHubInboundContext,
  request: GitHubRequester,
  pullNumber: number,
) {
  const target = await loadEligibleRiskTarget(ctx, request, pullNumber);
  if (!target) return null;
  if (!target.gate.ready) {
    await postWaitingChecksComment(ctx, request, target.snapshot, target.gate);
    return null;
  }
  await postWaitingChecksComment(ctx, request, target.snapshot, target.gate);
  // Hold author work before consuming another review turn. Mergeability can
  // still be calculating here; Slack checks it again after the review finishes.
  const preparation = reviewPreparationBlocker(target.snapshot);
  if (preparation && preparation !== "mergeability_unknown") return null;
  const handoffOutdated = target.snapshot.checkRuns.some(
    (run) => run.name === RISK_CHECK_NAME && ["outdated", "closed"].includes(readSlackHandoffReceipt(run.output?.text)?.state ?? ""),
  );
  const handoffMissing = Boolean(slackReviewConfig().channelId) && target.snapshot.checkRuns.some((run) =>
    run.name === RISK_CHECK_NAME && run.status === "completed" &&
    ["success", "neutral"].includes(run.conclusion ?? "") && !readSlackHandoffReceipt(run.output?.text),
  );
  if (alreadyAssessed(target.snapshot) && !handoffOutdated && !handoffMissing) return null;

  return {
    auth: defaultGitHubAuth(ctx),
    context: [
      [
        "This is an automated PR-risk review turn.",
        `Review ${ctx.repository.fullName}#${pullNumber} at exact head ${target.snapshot.pullRequest.head.sha}.`,
        "Load the pr-risk-review skill, confirm `git rev-parse HEAD` equals the exact head above, inspect the checkout, call get_pr_risk_context, if its previewCheck is eligible drive the preview with preview_browser_start, preview_browser_act and preview_browser_finish, then call submit_pr_risk_decision exactly once.",
        "Do not modify the repository and do not post a separate conversational reply.",
      ].join("\n"),
    ],
  };
}

async function notifyIfChecksBlockReview(
  ctx: GitHubInboundContext,
  request: GitHubRequester,
  pullNumber: number,
): Promise<void> {
  const target = await loadEligibleRiskTarget(ctx, request, pullNumber);
  if (!target || target.gate.ready) return;
  await postWaitingChecksComment(ctx, request, target.snapshot, target.gate);
}

async function loadEligibleRiskTarget(
  ctx: GitHubInboundContext,
  request: GitHubRequester,
  pullNumber: number,
): Promise<{ snapshot: PullRequestSnapshot; gate: CheckGateResult } | null> {
  const policy = runtimePolicy(ctx.repository.fullName);
  if (!policy.repositories.includes(ctx.repository.fullName)) return null;
  const checkState = await loadPullRequestCheckState(
    request,
    ctx.repository.owner,
    ctx.repository.name,
    pullNumber,
  );
  if (!policy.baseBranches.includes(checkState.pullRequest.base.ref)) return null;
  if (checkState.pullRequest.state !== "open" || checkState.pullRequest.draft) return null;

  // Most check events arrive while other checks are still running. That is decided
  // from the checks alone, so skip listing files, reviews and review threads for it.
  const provisional = evaluateCheckGate(checkState.checkRuns, checkState.statuses, policy);
  if (!provisional.ready && provisional.blocking.length === 0 && !onlyMissingDocsOptional(provisional, policy)) return null;

  const snapshot = await loadPullRequestSnapshot(
    request,
    ctx.repository.owner,
    ctx.repository.name,
    pullNumber,
    checkState,
  );
  return { snapshot, gate: evaluateCheckGate(snapshot.checkRuns, snapshot.statuses, policy, snapshot.files) };
}

function alreadyAssessed(snapshot: PullRequestSnapshot): boolean {
  const marker = riskAssessmentMarker(snapshot.pullRequest.head.sha);
  return snapshot.reviews.some(
    (review) =>
      review.user?.type === "Bot" &&
      review.state.toUpperCase() !== "DISMISSED" &&
      review.body?.includes(marker) &&
      review.commit_id === snapshot.pullRequest.head.sha,
  );
}

async function postWaitingChecksComment(
  ctx: GitHubInboundContext,
  request: GitHubRequester,
  snapshot: PullRequestSnapshot,
  gate: CheckGateResult,
): Promise<void> {
  await notifyWaitingOnChecks({
    request,
    post: (body) => ctx.thread.post(body),
    owner: snapshot.owner,
    repo: snapshot.repo,
    pullNumber: snapshot.pullRequest.number,
    sha: snapshot.pullRequest.head.sha,
    gate,
    botLogin: `${botName}[bot]`,
    authorLogin: snapshot.pullRequest.user.login,
  });
}

function mentionsBot(body: string): boolean {
  const escaped = botName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`@${escaped}(?=$|[^A-Za-z0-9_-])`, "iu").test(body);
}

function channelRequester(ctx: GitHubInboundContext): GitHubRequester {
  return async <T>(method: GitHubMethod, path: string, body?: object): Promise<T> => {
    const response = await ctx.github.request<T>({
      method,
      path,
      ...(body ? { body: body as GitHubJsonObject } : {}),
    });
    return response.body;
  };
}

async function invalidateApproval(
  ctx: GitHubInboundContext,
  request: GitHubRequester,
  pullNumber: number,
  currentSha: string,
  cause: HandoffEndCause,
): Promise<void> {
  const prefix = `/repos/${encodeURIComponent(ctx.repository.owner)}/${encodeURIComponent(ctx.repository.name)}`;
  const current = await request<PullRequestDetails>("GET", `${prefix}/pulls/${pullNumber}`);
  // A delayed event for an earlier commit must not revoke the current handoff.
  if (currentSha !== "unknown" && current.head.sha !== currentSha) return;
  currentSha = current.head.sha;
  // The PR's own state wins over the event: a check that starts right after a merge
  // must not relabel a merged PR as merely outdated.
  const endCause: HandoffEndCause = current.state !== "open"
    ? current.merged === true ? "merged" : "closed"
    : cause;
  // A push leaves a review of the new head alone; every other cause retires it too.
  const includeCurrentSha = endCause !== "new_commits";
  // Listed once and shared: both steps below read the same reviews.
  const reviews = await listPullRequestReviews(request, prefix, pullNumber);
  const result = await dismissAgentApprovals({
    request,
    owner: ctx.repository.owner,
    repo: ctx.repository.name,
    pullNumber,
    currentSha,
    includeCurrentSha,
    reviews,
  });
  try {
    await invalidateSlackReviewHandoffs({
      request, owner: ctx.repository.owner, repo: ctx.repository.name,
      pullNumber, currentSha, includeCurrentSha, reviews,
      cause: endCause,
      title: current.title,
      reason: includeCurrentSha
        ? "The PR or its checks changed; this handoff no longer indicates readiness."
        : "New commits were pushed; a fresh review is required.",
    });
  } catch (error) {
    // Slack delivery must not interrupt GitHub approval invalidation.
    console.error("Could not invalidate Slack review handoff", error instanceof Error ? error.message : String(error));
  }
  if (result.failed.length === 0) return;

  await notifyStaleApprovalWarning({
    request,
    post: (body) => ctx.thread.post(body),
    owner: ctx.repository.owner,
    repo: ctx.repository.name,
    pullNumber,
    sha: currentSha,
    failedReviewIds: result.failed,
  });
}

function retireRiskReviewSession(channel: GitHubEventContext): void {
  channel.setContinuationToken(
    riskReviewRetirementToken({
      owner: channel.state.owner,
      repo: channel.state.repo,
      pullNumber: channel.state.pullRequestNumber,
      headSha: channel.state.headSha,
      nonce: crypto.randomUUID(),
    }),
  );
}
