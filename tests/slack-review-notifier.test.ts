import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalDecision } from "../agent/lib/decision";
import type { FinalRisk } from "../agent/lib/risk-policy";
import {
  deterministicClientMessageId,
  notifySlackReviewReady,
  invalidateSlackReviewHandoffs,
  renderHandoffEnded,
  renderSlackReviewNotification,
  reviewerGroupMention,
  type SlackApiCaller,
} from "../agent/lib/slack-review-notifier";
import { snapshot } from "./fixtures";
import { riskExternalId, riskMarker } from "../agent/lib/review-publisher";
import { withSlackHandoffReceipt } from "../agent/lib/slack-handoff";

const github = vi.hoisted(() => ({ load: vi.fn(), request: vi.fn() }));
vi.mock("../agent/lib/github-api", () => ({
  loadPullRequestSnapshot: github.load,
  listPullRequestReviews: async (request: (method: string, path: string) => Promise<unknown>, prefix: string, pullNumber: number) => request("GET", `${prefix}/pulls/${pullNumber}/reviews?per_page=100`),
  authenticatedGitHubRequester: () => github.request,
}));

function publishedSnapshot() {
  const value = snapshot();
  return snapshot({
    checkRuns: [...value.checkRuns, { id: 20, name: "PR Review Agent / risk", status: "completed", conclusion: "success",
      external_id: riskExternalId(value.pullRequest.head.sha), output: { title: "Risk LOW · APPROVE", summary: "Docs only.", text: "Assessment details." } }],
    reviews: [{ id: 30, state: "APPROVED", body: riskMarker(value.pullRequest.head.sha, "APPROVE"),
      commit_id: value.pullRequest.head.sha, submitted_at: null, user: { login: "pr-review-agent[bot]", type: "Bot" } }],
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  github.load.mockResolvedValue(publishedSnapshot());
  github.request.mockImplementation(async (method) => method === "GET" ? snapshot().pullRequest : {});
});

const config = {
  connectorUid: "slack/pr-review-agent",
  channelId: "C0123456789",
  reviewerGroupId: "S0123456789",
  repositoryReviewerGroupIds: { "your-org/frontend": "S9876543210" },
} as const;

const lowRisk: FinalRisk = {
  score: 15,
  band: "low",
  modelScore: 15,
  policyFloor: 12,
  confidenceBlocksApproval: false,
  promotedForFinding: "low",
};

const approved: ApprovalDecision = { disposition: "approve", blockers: [] };
const summary =
  "Filters noisy browser telemetry without changing application behavior; reverting restores the prior reporting only.";

describe("Slack PR review notifications", () => {
  it("mentions the repository's reviewer group, else the default one", () => {
    expect(reviewerGroupMention("Your-Org/Frontend", config)).toBe("<!subteam^S9876543210>");
    expect(reviewerGroupMention("your-org/other", config)).toBe("<!subteam^S0123456789>");
    expect(reviewerGroupMention("your-org/other", { ...config, reviewerGroupId: "" })).toBe("");
  });

  it("renders a concise low-risk approve-and-merge handoff without claiming the bot unlocks merge", () => {
    const value = snapshot({
      pullRequest: {
        ...snapshot().pullRequest,
        number: 3559,
        title: "Filter DoubleClick noise",
        user: { login: "owner-login", type: "User" },
      },
    });
    const message = renderSlackReviewNotification(
      { snapshot: value, finalRisk: lowRisk, decision: approved, summary, confidence: 0.99 },
      config,
    );

    expect(message).toContain("✨ *Ready for your review · bot approved*");
    expect(message).toContain("<!subteam^S0123456789> — review requested");
    expect(message).toContain("<https://github.com/your-org/your-repository/pull/3559|#3559 Filter DoubleClick noise>");
    expect(message).toContain(`*TL;DR:* ${summary}`);
    expect(message).toContain("*Risk:* Low · checks passed · bot review complete");
    expect(message).not.toContain("/100");
    expect(message).toContain("*Why Low:* Contained and readily reversible.");
    expect(message).toContain(
      "*Next step:* PR Review Agent cannot merge. GitHub still needs one qualifying human approval.",
    );
    expect(message).not.toContain("Ready to approve + merge");
  });

  it("renders medium and high decisions as human review required", () => {
    const message = renderSlackReviewNotification(
      {
        snapshot: snapshot(),
        finalRisk: { ...lowRisk, score: 35, band: "medium" },
        decision: { disposition: "needs_human", blockers: ["risk is medium, not low"] },
        summary: "Deletes retired Chat V1 code and inert API stubs; reverting restores the removed paths.",
        confidence: 0.95,
      },
      config,
    );

    expect(message).toContain("🧭 *Ready for your review · human review required*");
    expect(message).toContain(
      "*TL;DR:* Deletes retired Chat V1 code and inert API stubs; reverting restores the removed paths.",
    );
    expect(message).toContain("*Needs a human because:* risk is MEDIUM (only LOW can auto-approve)");
    expect(message).toContain(
      "*Next step:* Ask a qualified reviewer to approve; the change is clean but not bot-eligible.",
    );
    expect(message).not.toContain("*Why Medium:*");
    expect(message).not.toContain("PR Review Agent needs a human decision:");
  });

  it("shows unknown consequences instead of an apparently cleared low risk",()=>{
    const message=renderSlackReviewNotification({snapshot:snapshot(),finalRisk:{...lowRisk,consequences:{customer:"low",dataSecurity:null,recovery:"low"}},decision:{disposition:"needs_human",blockers:["relevant source or caller evidence is incomplete or the checkout is not the reviewed commit"]},summary:"Data handling requires the missing caller context.",confidence:.7},config);
    expect(message).toContain("*Risk:* Unknown · checks passed · bot review complete");
    expect(message).toContain("Inspect the missing authority, writes, recovery or caller evidence");
  });

  it("identifies low-confidence human reviews", () => {
    const lowConfidence = renderSlackReviewNotification(
      {
        snapshot: snapshot(),
        finalRisk: lowRisk,
        decision: { disposition: "needs_human", blockers: ["assessment confidence is below policy"] },
        summary,
        confidence: 0.82,
      },
      config,
    );

    expect(lowConfidence).toContain("🔎 *Ready for your review · human review required*");
    expect(lowConfidence).toContain("*Needs a human because:* confidence 82% (needs 90%)");
  });

  it("uses an alert for high-risk review", () => {
    const message = renderSlackReviewNotification(
      {
        snapshot: snapshot(),
        finalRisk: { ...lowRisk, score: 75, band: "high" },
        decision: { disposition: "needs_human", blockers: ["risk is high, not low"] },
        summary,
        confidence: 0.95,
      },
      config,
    );

    expect(message).toContain("🚨 *Ready for your review · human review required*");
    expect(message).toContain("*Needs a human because:* risk is HIGH (only LOW can auto-approve)");
    expect(message).toContain("*Next step:* Ask a senior/qualified reviewer to approve");
  });

  it("uses an exact-SHA deterministic client message id", () => {
    const first = deterministicClientMessageId(snapshot());
    const second = deterministicClientMessageId(snapshot());
    const moved = deterministicClientMessageId(snapshot({
      pullRequest: { ...snapshot().pullRequest, head: { ...snapshot().pullRequest.head, sha: "c".repeat(40) } },
    }));

    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(second).toBe(first);
    expect(moved).not.toBe(first);
  });

  it("keeps changes-requested PRs out of the reviewer-ready Slack channel", async () => {
    const callApi = vi.fn();
    const result = await notifySlackReviewReady(
      {
        snapshot: snapshot(),
        finalRisk: { ...lowRisk, score: 35, band: "medium" },
        decision: {
          disposition: "request_changes",
          blockers: ["a medium or high finding exists"],
        },
        summary,
        confidence: 0.95,
      },
      { config, callApi },
    );

    expect(result).toEqual({ status: "skipped", reason: "changes_requested" });
    expect(callApi).not.toHaveBeenCalled();
  });

  it("skips delivery until a review channel is configured", async () => {
    const result = await notifySlackReviewReady(
      { snapshot: snapshot(), finalRisk: lowRisk, decision: approved, summary, confidence: 0.99 },
      { config: { ...config, channelId: "" } },
    );

    expect(result).toEqual({ status: "skipped", reason: "channel_not_configured" });
  });

  it("posts once with the configured channel and deterministic id", async () => {
    const callApi = vi.fn(async (_input: Parameters<SlackApiCaller>[0]) => ({
      ok: true,
      ts: "123.456",
    }));
    const value = snapshot();
    const result = await notifySlackReviewReady(
      { snapshot: value, finalRisk: lowRisk, decision: approved, summary, confidence: 0.99 },
      { config, callApi },
    );

    expect(result).toEqual({ status: "sent", channelId: config.channelId, messageTs: "123.456" });
    expect(callApi).toHaveBeenCalledOnce();
    expect(callApi.mock.calls[0]?.[0]).toMatchObject({
      operation: "chat.postMessage",
      body: {
        channel: config.channelId,
        client_msg_id: deterministicClientMessageId(value),
        unfurl_links: false,
        unfurl_media: false,
      },
    });
  });

  it("does not roll back the GitHub decision when Slack fails", async () => {
    const result = await notifySlackReviewReady(
      { snapshot: snapshot(), finalRisk: lowRisk, decision: approved, summary, confidence: 0.99 },
      { config, callApi: vi.fn(async () => ({ ok: false, error: "not_in_channel" })) },
    );

    expect(result).toEqual({ status: "failed", reason: "not_in_channel" });
  });

  it.each([
    ["draft", { ...publishedSnapshot(), pullRequest: { ...snapshot().pullRequest, draft: true } }],
    ["closed", { ...publishedSnapshot(), pullRequest: { ...snapshot().pullRequest, state: "closed" } }],
    ["conflicts", { ...publishedSnapshot(), pullRequest: { ...snapshot().pullRequest, mergeable: false } }],
    ["unknown mergeability", { ...publishedSnapshot(), pullRequest: { ...snapshot().pullRequest, mergeable: null } }],
    ["pending checks", { ...publishedSnapshot(), statuses: [{ id: 7, context: "deploy", state: "pending" }] }],
    ["failed checks", { ...publishedSnapshot(), statuses: [{ id: 7, context: "deploy", state: "failure" }] }],
    ["open threads", { ...publishedSnapshot(), reviewThreads: { known: true, unresolved: 1 } }],
    ["unknown threads", { ...publishedSnapshot(), reviewThreads: { known: false, unresolved: 0 } }],
    ["requested changes", { ...publishedSnapshot(), reviews: [...publishedSnapshot().reviews, { id: 31, state: "CHANGES_REQUESTED", body: "Fix this", commit_id: snapshot().pullRequest.head.sha, submitted_at: null, user: { type: "User", login: "reviewer" } }] }],
  ])("holds the reviewer handoff for %s", async (_label, current) => {
    github.load.mockResolvedValue(current);
    const callApi = vi.fn();
    expect(await notifySlackReviewReady({ snapshot: snapshot(), finalRisk: lowRisk, decision: approved, summary, confidence: .99 }, { config, callApi }))
      .toEqual({ status: "skipped", reason: "not_ready_for_review" });
    expect(callApi).not.toHaveBeenCalled();
  });

  it("does not hand off a moved head or a changed base", async () => {
    const callApi = vi.fn();
    for (const side of ["head", "base"] as const) {
      github.load.mockResolvedValue({ ...publishedSnapshot(), pullRequest: { ...snapshot().pullRequest,
        [side]: { ...snapshot().pullRequest[side], sha: "c".repeat(40) } } });
      expect(await notifySlackReviewReady({ snapshot: snapshot(), finalRisk: lowRisk, decision: approved, summary, confidence: .99 }, { config, callApi }))
        .toEqual({ status: "skipped", reason: "stale" });
    }
    expect(callApi).not.toHaveBeenCalled();
  });

  it("fences a push during snapshot loading", async () => {
    github.request.mockResolvedValue({ ...snapshot().pullRequest, head: { ...snapshot().pullRequest.head, sha: "c".repeat(40) } });
    const callApi = vi.fn();
    expect(await notifySlackReviewReady({ snapshot: snapshot(), finalRisk: lowRisk, decision: approved, summary, confidence: .99 }, { config, callApi }))
      .toEqual({ status: "skipped", reason: "stale" });
    expect(callApi).not.toHaveBeenCalled();
  });

  it("requires both a completed risk check and a published exact-head review", async () => {
    const callApi = vi.fn();
    for (const current of [snapshot(), { ...publishedSnapshot(), reviews: [] }, { ...publishedSnapshot(), checkRuns: [...snapshot().checkRuns,
      { ...publishedSnapshot().checkRuns[3]!, status: "in_progress", conclusion: null }] }]) {
      github.load.mockResolvedValue(current);
      expect(await notifySlackReviewReady({ snapshot: snapshot(), finalRisk: lowRisk, decision: approved, summary, confidence: .99 }, { config, callApi }))
        .toEqual({ status: "skipped", reason: "review_not_published" });
    }
    expect(callApi).not.toHaveBeenCalled();
  });

  it("hands off a ready high-risk PR for human review", async () => {
    const callApi = vi.fn(async (_input: Parameters<SlackApiCaller>[0]) => ({ ok: true, ts: "123.456" }));
    expect((await notifySlackReviewReady({ snapshot: snapshot(), finalRisk: { ...lowRisk, band: "high" },
      decision: { disposition: "needs_human", blockers: ["risk is high, not low"] }, summary, confidence: .95 }, { config, callApi })).status).toBe("sent");
    expect(callApi).toHaveBeenCalledOnce();
  });

  it("updates an existing handoff on rereview instead of creating another message", async () => {
    const current = publishedSnapshot();
    github.load.mockResolvedValue({ ...current, checkRuns: [...current.checkRuns.slice(0, 3), {
      ...current.checkRuns[3]!, output: { ...current.checkRuns[3]!.output,
        text: withSlackHandoffReceipt("Details", { channelId: config.channelId, messageTs: "123.456", state: "outdated" }) },
    }] });
    const callApi = vi.fn(async (_input: Parameters<SlackApiCaller>[0]) => ({ ok: true, ts: "123.456" }));
    await notifySlackReviewReady({ snapshot: snapshot(), finalRisk: lowRisk, decision: approved, summary, confidence: .99 }, { config, callApi });
    expect(callApi.mock.calls[0]?.[0]).toMatchObject({ operation: "chat.update", body: { ts: "123.456", channel: config.channelId } });
    expect(github.request).toHaveBeenLastCalledWith("PATCH", "/repos/your-org/your-repository/check-runs/20", { output: expect.objectContaining({ text: expect.stringContaining("state=ready") }) });
  });

  it("marks an old handoff outdated after a new push without pinging reviewers", async () => {
    const current = publishedSnapshot();
    const check = { ...current.checkRuns[3]!, output: { ...current.checkRuns[3]!.output,
      text: withSlackHandoffReceipt("Details", { channelId: config.channelId, messageTs: "123.456", state: "ready" }) } };
    github.request.mockImplementation(async (_method, path) => path.includes("/reviews") ? current.reviews : path.includes("/commits/") ? { check_runs: [check] } : {});
    const callApi = vi.fn(async (_input: Parameters<SlackApiCaller>[0]) => ({ ok: true, ts: "123.456" }));
    await invalidateSlackReviewHandoffs({ request: github.request, owner: "your-org", repo: "your-repository", pullNumber: 42,
      currentSha: "c".repeat(40), includeCurrentSha: false, reason: "New commits were pushed; a fresh review is required." }, { config, callApi });
    expect(callApi.mock.calls[0]?.[0]).toMatchObject({ operation: "chat.update", body: { ts: "123.456", text: expect.stringContaining("*Review handoff outdated*") } });
    expect(JSON.stringify(callApi.mock.calls)).not.toContain("<@U_");
    expect(github.request).toHaveBeenLastCalledWith("PATCH", "/repos/your-org/your-repository/check-runs/20", { output: expect.objectContaining({ text: expect.stringContaining("state=outdated") }) });
  });

  it("skips a handoff already marked outdated", async () => {
    const current = publishedSnapshot();
    const check = { ...current.checkRuns[3]!, output: { ...current.checkRuns[3]!.output,
      text: withSlackHandoffReceipt("Details", { channelId: config.channelId, messageTs: "123.456", state: "outdated" }) } };
    github.request.mockImplementation(async (_method, path) => path.includes("/reviews") ? current.reviews : { check_runs: [check] });
    const callApi = vi.fn();
    await invalidateSlackReviewHandoffs({ request: github.request, owner: "your-org", repo: "your-repository", pullNumber: 42,
      currentSha: "c".repeat(40), includeCurrentSha: false, reason: "New commits" }, { config, callApi });
    expect(callApi).not.toHaveBeenCalled();
  });

  it("retracts an existing ready handoff when a rereview requests changes", async () => {
    const value = publishedSnapshot();
    const check = { ...value.checkRuns[3]!, output: { ...value.checkRuns[3]!.output,
      text: withSlackHandoffReceipt("Details", { channelId: config.channelId, messageTs: "123.456", state: "ready" }) } };
    const current = { ...value, checkRuns: [...value.checkRuns.slice(0, 3), check] };
    github.request.mockImplementation(async (_method, path) => path.includes("/reviews") ? current.reviews : path.includes("/commits/") ? { check_runs: [check] } : {});
    const callApi = vi.fn(async (_input: Parameters<SlackApiCaller>[0]) => ({ ok: true, ts: "123.456" }));
    expect(await notifySlackReviewReady({ snapshot: current, finalRisk: lowRisk,
      decision: { disposition: "request_changes", blockers: ["a medium or high finding exists"] }, summary, confidence: .99 }, { config, callApi }))
      .toEqual({ status: "skipped", reason: "changes_requested" });
    expect(callApi.mock.calls[0]?.[0]).toMatchObject({ operation: "chat.update", body: { text: expect.stringContaining("author needs to address the findings") } });
    expect(callApi).toHaveBeenCalledOnce();
  });
  it("says what happened to the PR when a handoff ends", () => {
    const base = { owner: "your-org", repo: "your-repository", pullNumber: 42, sha: "a".repeat(40), reason: "The PR or its checks changed.", title: "Show <runs>" };
    expect(renderHandoffEnded({ ...base, cause: "merged" })).toBe(
      "✅ *Merged*\n<https://github.com/your-org/your-repository/pull/42|#42 Show &lt;runs&gt;>\nNo review needed.");
    expect(renderHandoffEnded({ ...base, cause: "closed" })).toContain("*Closed without merging*");
    expect(renderHandoffEnded({ ...base, cause: "draft" })).toContain("*Back in draft*");
    expect(renderHandoffEnded({ ...base, cause: "new_commits" })).toContain("The review of `aaaaaaa` no longer applies.");
    expect(renderHandoffEnded({ ...base, cause: "checks_changed" })).toContain("*Review handoff outdated*");
  });

  it("replaces an outdated handoff once when the PR merges", async () => {
    const current = publishedSnapshot();
    const withState = (state: "outdated" | "closed") => ({ ...current.checkRuns[3]!, output: { ...current.checkRuns[3]!.output,
      text: withSlackHandoffReceipt("Details", { channelId: config.channelId, messageTs: "123.456", state }) } });
    const callApi = vi.fn(async (_input: Parameters<SlackApiCaller>[0]) => ({ ok: true, ts: "123.456" }));
    const merged = { request: github.request, owner: "your-org", repo: "your-repository", pullNumber: 42, currentSha: "a".repeat(40),
      includeCurrentSha: true, reason: "Closed", cause: "merged" as const, title: "Small safe change", reviews: current.reviews };

    github.request.mockImplementation(async (_method, path) => path.includes("/commits/") ? { check_runs: [withState("outdated")] } : {});
    await invalidateSlackReviewHandoffs(merged, { config, callApi });
    expect(callApi.mock.calls[0]?.[0]).toMatchObject({ operation: "chat.update", body: { text: expect.stringContaining("*Merged*") } });
    expect(github.request).toHaveBeenLastCalledWith("PATCH", "/repos/your-org/your-repository/check-runs/20", { output: expect.objectContaining({ text: expect.stringContaining("state=closed") }) });

    // Later events on the merged PR leave the final message alone.
    github.request.mockImplementation(async (_method, path) => path.includes("/commits/") ? { check_runs: [withState("closed")] } : {});
    await invalidateSlackReviewHandoffs(merged, { config, callApi });
    expect(callApi).toHaveBeenCalledOnce();
  });

  it("makes no Slack or check-run calls for a PR the bot never reviewed", async () => {
    github.request.mockImplementation(async () => []);
    const callApi = vi.fn();
    await invalidateSlackReviewHandoffs({ request: github.request, owner: "your-org", repo: "your-repository", pullNumber: 42,
      currentSha: "a".repeat(40), includeCurrentSha: true, reason: "Checks changed", reviews: [] }, { config, callApi });
    expect(github.request).not.toHaveBeenCalled();
    expect(callApi).not.toHaveBeenCalled();
  });

  it("tells the reviewer what set a medium or high band", () => {
    const message = renderSlackReviewNotification({
      snapshot: snapshot(),
      finalRisk: { score: 70, band: "high", modelScore: 25, policyFloor: 70, confidenceBlocksApproval: false, promotedForFinding: null,
        consequences: { customer: "low", dataSecurity: "low", recovery: "medium" } },
      policy: { riskFloor: 70, riskFlags: [{ code: "database-migration", reason: "database migration", scoreFloor: 70, paths: ["prisma/migrations/1/migration.sql"] }],
        humanReviewRequirements: [], reviewability: { sufficient: true, reasons: [], reviewableChanges: 1, reviewableFiles: 1 }, totalChanges: 1, changedFiles: 1 },
      decision: { disposition: "needs_human", blockers: ["risk is high, not low"] },
      summary, confidence: 0.9,
    }, config);
    expect(message).toContain("*Why High:* A path rule (database migration); the reviewed consequences alone reach medium.");
  });
});
