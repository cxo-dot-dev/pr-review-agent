import { createHash } from "node:crypto";
import { connectSlackCredentials } from "@vercel/connect/eve";
import { callSlackApi } from "eve/channels/slack";
import { formatNeedsHumanGuidance } from "./blocker-guidance";
import { POLICY_VERSION, slackReviewConfig } from "./config";
import type { ApprovalDecision } from "./decision";
import { APPROVE_HANDOFF, decisionEmoji } from "./decision-presentation";
import { describeRiskSource, displayedRiskBand, type FinalRisk, type PolicyAssessment } from "./risk-policy";
import { authenticatedGitHubRequester, listPullRequestReviews, loadPullRequestSnapshot } from "./github-api";
import { riskAssessmentMarker, riskExternalId } from "./review-publisher";
import { reviewPreparationBlocker } from "./review-readiness";
import { readSlackHandoffReceipt, withSlackHandoffReceipt, type SlackHandoffReceipt } from "./slack-handoff";
import type { CheckRun, GitHubRequester, PullRequestDetails, PullRequestReview, PullRequestSnapshot } from "./types";

export type SlackReviewNotificationResult =
  | { status: "sent"; channelId: string; messageTs: string | null }
  | { status: "skipped"; reason: "channel_not_configured" | "changes_requested" | "not_ready_for_review" | "stale" | "review_not_published" }
  | { status: "failed"; reason: string };

export type SlackApiCaller = (input: {
  botToken: ReturnType<typeof connectSlackCredentials>["botToken"];
  operation: string;
  body: unknown;
}) => Promise<{ ok?: boolean; error?: unknown; ts?: unknown }>;

export interface SlackReviewNotificationInput {
  snapshot: PullRequestSnapshot;
  finalRisk: FinalRisk;
  decision: ApprovalDecision;
  summary: string;
  confidence: number;
  /** When given, the handoff says what set the risk band. */
  policy?: PolicyAssessment;
}

/** Why an earlier handoff no longer stands. Decides the wording of the Slack update. */
export type HandoffEndCause = "merged" | "closed" | "draft" | "new_commits" | "checks_changed";

export function reviewerGroupMention(
  repository: string,
  config: ReturnType<typeof slackReviewConfig> = slackReviewConfig(),
): string {
  const repositoryGroupId = config.repositoryReviewerGroupIds[repository.toLowerCase()];
  const groupId = validSlackUserGroupId(repositoryGroupId)
    ? repositoryGroupId
    : validSlackUserGroupId(config.reviewerGroupId)
      ? config.reviewerGroupId
      : "";
  return groupId ? `<!subteam^${groupId}>` : "";
}

function validSlackUserGroupId(value: string | undefined): value is string {
  return value !== undefined && /^S[A-Z0-9]+$/u.test(value);
}

export function renderSlackReviewNotification(
  input: SlackReviewNotificationInput,
  config: ReturnType<typeof slackReviewConfig> = slackReviewConfig(),
): string {
  const { snapshot, finalRisk, decision, summary, confidence } = input;
  const band = displayedRiskBand(finalRisk);
  const riskSource = input.policy && band !== "unknown" && band !== "low"
    ? [`*Why ${titleCase(band)}:* ${escapeSlackText(sentenceCase(describeRiskSource(finalRisk, input.policy)))}.`]
    : [];
  const pullRequest = snapshot.pullRequest;
  const author = pullRequest.user.login;
  const reviewerGroup = reviewerGroupMention(`${snapshot.owner}/${snapshot.repo}`, config);
  const url = `https://github.com/${snapshot.owner}/${snapshot.repo}/pull/${pullRequest.number}`;
  const label = `#${pullRequest.number} ${escapeSlackText(pullRequest.title)}`;
  const icon = decisionEmoji(decision, finalRisk.band);
  const heading = decision.disposition === "approve"
    ? `${icon} *Ready for your review · bot approved*`
    : decision.disposition === "request_changes"
      ? `${icon} *Changes requested*`
      : `${icon} *Ready for your review · human review required*`;
  const assignment = decision.disposition === "request_changes"
    ? "No reviewer handoff yet — the author needs to address the findings."
    : reviewerGroup
      ? `${reviewerGroup} — review requested; GitHub remains the source of truth for ownership.`
      : "Ready for human review — see GitHub review requests and CODEOWNERS for ownership.";

  if (decision.disposition === "needs_human") {
    const guidance = formatNeedsHumanGuidance(decision.blockers, confidence);
    const blockedBy = [guidance.primary, ...guidance.additional]
      .map((item) => escapeSlackText(item.blockedBy))
      .join(" · ");
    return [
      heading,
      assignment,
      `<${url}|${label}> by \`@${escapeSlackText(author)}\``,
      `*TL;DR:* ${escapeSlackText(singleLine(summary))}`,
      `*Risk:* ${titleCase(band)} · checks passed · bot review complete`,
      ...riskSource,
      `*Needs a human because:* ${blockedBy}`,
      `*Next step:* ${escapeSlackText(guidance.primary.nextStep)}`,
    ].join("\n");
  }

  if (decision.disposition === "approve") {
    return [
      heading,
      assignment,
      `<${url}|${label}> by \`@${escapeSlackText(author)}\``,
      `*TL;DR:* ${escapeSlackText(singleLine(summary))}`,
      `*Risk:* ${titleCase(displayedRiskBand(finalRisk))} · checks passed · bot review complete`,
      `*Why ${titleCase(displayedRiskBand(finalRisk))}:* ${riskBandExplanation(displayedRiskBand(finalRisk))}`,
      `*Next step:* ${escapeSlackText(APPROVE_HANDOFF.nextStep)}`,
    ].join("\n");
  }

  return [
    heading,
    assignment,
    `<${url}|${label}> by \`@${escapeSlackText(author)}\``,
    `*TL;DR:* ${escapeSlackText(singleLine(summary))}`,
    `*Risk:* ${titleCase(displayedRiskBand(finalRisk))} · checks green`,
    `*Why ${titleCase(displayedRiskBand(finalRisk))}:* ${riskBandExplanation(displayedRiskBand(finalRisk))}`,
    `PR Review Agent requested changes: ${decision.blockers.join(" · ")}.`,
  ].join("\n");
}

export async function notifySlackReviewReady(
  input: SlackReviewNotificationInput,
  options: {
    config?: ReturnType<typeof slackReviewConfig>;
    callApi?: SlackApiCaller;
    request?: GitHubRequester;
  } = {},
): Promise<SlackReviewNotificationResult> {
  const config = options.config ?? slackReviewConfig();
  if (input.decision.disposition === "request_changes") {
    const hadHandoff = input.snapshot.checkRuns.some((run) =>
      run.external_id === riskExternalId(input.snapshot.pullRequest.head.sha) &&
      readSlackHandoffReceipt(run.output?.text)?.state === "ready",
    );
    if (hadHandoff && config.channelId) {
      try {
        await invalidateSlackReviewHandoffs({
          request: options.request ?? authenticatedGitHubRequester(),
          owner: input.snapshot.owner, repo: input.snapshot.repo,
          pullNumber: input.snapshot.pullRequest.number, currentSha: input.snapshot.pullRequest.head.sha,
          includeCurrentSha: true, reason: "The bot requested changes; the author needs to address the findings.",
        }, { config, ...(options.callApi ? { callApi: options.callApi } : {}) });
      } catch (error) {
        return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
      }
    }
    return { status: "skipped", reason: "changes_requested" };
  }
  if (!config.channelId) return { status: "skipped", reason: "channel_not_configured" };

  try {
    const request = options.request ?? authenticatedGitHubRequester();
    const current = await loadPullRequestSnapshot(
      request, input.snapshot.owner, input.snapshot.repo, input.snapshot.pullRequest.number,
    );
    if (current.pullRequest.head.sha !== input.snapshot.pullRequest.head.sha ||
        current.pullRequest.base.sha !== input.snapshot.pullRequest.base.sha) {
      return { status: "skipped", reason: "stale" };
    }
    if (reviewPreparationBlocker(current)) return { status: "skipped", reason: "not_ready_for_review" };
    const check = current.checkRuns.find((run) => run.external_id === riskExternalId(current.pullRequest.head.sha));
    const reviewPublished = current.reviews.some((review) =>
      review.user?.type === "Bot" && review.commit_id === current.pullRequest.head.sha &&
      ["APPROVED", "COMMENTED"].includes(review.state.toUpperCase()) &&
      review.body?.includes(riskAssessmentMarker(current.pullRequest.head.sha)),
    );
    if (!check || check.status !== "completed" ||
        !["success", "neutral"].includes(check.conclusion ?? "") || !reviewPublished) {
      return { status: "skipped", reason: "review_not_published" };
    }
    // Snapshot loading spans several API reads. Fence a push during those reads.
    const pr = await request<PullRequestDetails>("GET", pullRequestPath(current));
    if (pr.head.sha !== current.pullRequest.head.sha || pr.base.sha !== current.pullRequest.base.sha) {
      return { status: "skipped", reason: "stale" };
    }
    if (pr.state !== "open" || pr.draft || pr.mergeable !== true) {
      return { status: "skipped", reason: "not_ready_for_review" };
    }
    const receipt = readSlackHandoffReceipt(check.output?.text);
    const { botToken } = connectSlackCredentials(config.connectorUid);
    const response = await (options.callApi ?? callSlackApi)({
      botToken,
      operation: receipt?.channelId === config.channelId ? "chat.update" : "chat.postMessage",
      body: {
        channel: config.channelId,
        text: renderSlackReviewNotification({ ...input, snapshot: current }, config),
        ...(receipt?.channelId === config.channelId
          ? { ts: receipt.messageTs }
          : { client_msg_id: deterministicClientMessageId(current) }),
        unfurl_links: false,
        unfurl_media: false,
      },
    });
    if (response.ok !== true) {
      return { status: "failed", reason: String(response.error ?? "unknown Slack API error") };
    }
    const messageTs = typeof response.ts === "string" ? response.ts : receipt?.channelId === config.channelId ? receipt.messageTs : null;
    if (messageTs) await saveHandoffReceipt(request, current, check, {
      channelId: config.channelId, messageTs, state: "ready",
    });
    return {
      status: "sent",
      channelId: config.channelId,
      messageTs,
    };
  } catch (error) {
    return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Remove an old reviewer handoff when the PR or its checks change. No new ping. */
export async function invalidateSlackReviewHandoffs(input: {
  request: GitHubRequester;
  owner: string;
  repo: string;
  pullNumber: number;
  currentSha: string;
  includeCurrentSha: boolean;
  reason: string;
  /** What happened to the PR. Without it the generic "outdated" wording is used. */
  cause?: HandoffEndCause;
  title?: string;
  /** Reviews already loaded for this PR, to avoid listing them again. */
  reviews?: readonly PullRequestReview[];
}, options: { config?: ReturnType<typeof slackReviewConfig>; callApi?: SlackApiCaller } = {}): Promise<void> {
  const config = options.config ?? slackReviewConfig();
  if (!config.channelId) return;
  const prefix = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
  const reviews = input.reviews ?? await listPullRequestReviews(input.request, prefix, input.pullNumber);
  // A handoff is only sent after a risk review is published, so no review means no handoff.
  if (!reviews.some((review) => review.user?.type === "Bot" && review.body?.includes("<!-- pr-review-agent:risk"))) return;
  const shas = new Set(reviews.filter((review) =>
    review.user?.type === "Bot" && review.body?.includes("<!-- pr-review-agent:risk") && review.commit_id,
  ).map((review) => review.commit_id!));
  if (input.includeCurrentSha) shas.add(input.currentSha);
  else shas.delete(input.currentSha);
  for (const sha of shas) {
    const runs = await input.request<{ check_runs: CheckRun[] }>(
      "GET", `${prefix}/commits/${encodeURIComponent(sha)}/check-runs?filter=latest&per_page=100`,
    );
    const check = runs.check_runs.find((run) => run.external_id === riskExternalId(sha));
    const receipt = readSlackHandoffReceipt(check?.output?.text);
    const final = input.cause === "merged" || input.cause === "closed";
    // A merge or close replaces an "outdated" message once, so the channel shows the outcome.
    if (!check || !receipt || receipt.channelId !== config.channelId ||
        receipt.state === "closed" || (receipt.state === "outdated" && !final)) continue;
    const { botToken } = connectSlackCredentials(config.connectorUid);
    const response = await (options.callApi ?? callSlackApi)({ botToken, operation: "chat.update", body: {
      channel: receipt.channelId,
      ts: receipt.messageTs,
      text: renderHandoffEnded({ ...input, sha }),
      unfurl_links: false,
      unfurl_media: false,
    } });
    if (response.ok !== true) throw new Error(`Slack handoff update failed: ${String(response.error ?? "unknown error")}`);
    await saveHandoffReceipt(input.request, { owner: input.owner, repo: input.repo }, check, { ...receipt, state: final ? "closed" : "outdated" });
  }
}

/** The Slack text that replaces a handoff once it no longer asks anyone to review. */
export function renderHandoffEnded(input: {
  owner: string; repo: string; pullNumber: number; sha: string;
  reason: string; cause?: HandoffEndCause; title?: string;
}): string {
  const label = `#${input.pullNumber}${input.title ? ` ${escapeSlackText(singleLine(input.title))}` : ""}`;
  const link = `<https://github.com/${input.owner}/${input.repo}/pull/${input.pullNumber}|${label}>`;
  if (input.cause === "merged") return `✅ *Merged*\n${link}\nNo review needed.`;
  if (input.cause === "closed") return `🚫 *Closed without merging*\n${link}\nNo review needed.`;
  if (input.cause === "draft") return `📝 *Back in draft*\n${link}\nNo review needed until it is marked ready again.`;
  if (input.cause === "new_commits") {
    return `🔄 *New commits pushed*\n${link}\nThe review of \`${input.sha.slice(0, 7)}\` no longer applies. A new handoff follows once checks pass and the bot has reviewed again.`;
  }
  return `⏳ *Review handoff outdated*\n${link} · assessment on \`${input.sha.slice(0, 7)}\`\n${escapeSlackText(input.reason)} Check GitHub for the current state.`;
}

function pullRequestPath(snapshot: PullRequestSnapshot): string {
  return `/repos/${encodeURIComponent(snapshot.owner)}/${encodeURIComponent(snapshot.repo)}/pulls/${snapshot.pullRequest.number}`;
}

async function saveHandoffReceipt(request: GitHubRequester, target: { owner: string; repo: string }, check: CheckRun, receipt: SlackHandoffReceipt): Promise<void> {
  await request("PATCH", `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/check-runs/${check.id}`, {
    output: { ...check.output, text: withSlackHandoffReceipt(check.output?.text, receipt) },
  });
}

export function deterministicClientMessageId(snapshot: PullRequestSnapshot): string {
  const source = [
    POLICY_VERSION,
    snapshot.owner,
    snapshot.repo,
    snapshot.pullRequest.number,
    snapshot.pullRequest.head.sha,
  ].join(":");
  const hex = createHash("sha256").update(source).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = "8";
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function escapeSlackText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function singleLine(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

function riskBandExplanation(band: FinalRisk["band"] | "unknown"): string {
  if (band === "unknown") return "Relevant consequences remain unknown; inspect the missing source or caller context.";
  if (band === "low") return "Contained and readily reversible.";
  if (band === "medium") {
    return "Meaningful behavior can regress, but rollback is straightforward.";
  }
  return "A failure could have broad or hard-to-recover impact.";
}

function sentenceCase(value: string): string {
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

function titleCase(value: string): string {
  return `${value.charAt(0).toUpperCase()}${value.slice(1).toLowerCase()}`;
}
