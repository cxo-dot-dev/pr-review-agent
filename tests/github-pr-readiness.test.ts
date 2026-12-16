import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubInboundContext } from "eve/channels/github";
import { snapshot } from "./fixtures";
import { riskMarker } from "../agent/lib/review-publisher";
import { withSlackHandoffReceipt } from "../agent/lib/slack-handoff";

const mocks = vi.hoisted(() => ({ load: vi.fn(), checks: vi.fn(), dismiss: vi.fn(), invalidateSlack: vi.fn(), guidance: vi.fn(), request: vi.fn(), post: vi.fn() }));
vi.mock("eve/channels/github", () => ({ githubChannel: (config: unknown) => config, defaultGitHubAuth: () => ({}) }));
vi.mock("../agent/lib/github-api", () => ({ loadPullRequestSnapshot: mocks.load, loadPullRequestCheckState: mocks.checks,
  listPullRequestReviews: async (request: (method: string, path: string) => Promise<unknown>, prefix: string, pullNumber: number) => request("GET", `${prefix}/pulls/${pullNumber}/reviews?per_page=100`) }));
vi.mock("../agent/lib/review-publisher", async (importOriginal) => ({
  ...await importOriginal<typeof import("../agent/lib/review-publisher")>(), dismissAgentApprovals: mocks.dismiss,
}));
vi.mock("../agent/lib/slack-review-notifier", () => ({ invalidateSlackReviewHandoffs: mocks.invalidateSlack }));
vi.mock("../agent/lib/check-gate-guidance", () => ({ notifyWaitingOnChecks: mocks.guidance }));
import github from "../agent/channels/github-pr";

const hooks = github as unknown as {
  onPullRequest: (ctx: GitHubInboundContext, event: { action: string; headSha: string; pullRequestNumber: number }) => Promise<unknown>;
  onComment: (ctx: GitHubInboundContext, comment: { body: string }) => Promise<unknown>;
  onCheckRun: (ctx: GitHubInboundContext, event: { action: string; headSha: string; conclusion: string | null; pullRequests: number[]; app: { slug: string }; raw: { name: string } }) => Promise<unknown>;
};
const ctx = { repository: { owner: "your-org", name: "your-repository", fullName: "your-org/your-repository" },
  github: { request: mocks.request }, thread: { post: mocks.post } } as unknown as GitHubInboundContext;
const sha = snapshot().pullRequest.head.sha;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockResolvedValue(snapshot());
  // The cheap first read returns the same PR and checks as the full snapshot.
  mocks.checks.mockImplementation(async () => await mocks.load());
  mocks.load.mockClear();
  mocks.request.mockResolvedValue({ body: snapshot().pullRequest });
  mocks.dismiss.mockResolvedValue({ dismissed: 1, failed: [] });
  mocks.guidance.mockResolvedValue("skipped");
});

describe("GitHub review readiness events", () => {
  it("does not start the bot review while checks are still running", async () => {
    mocks.load.mockResolvedValue(snapshot({ checkRuns: [{ id: 1, name: "lint", status: "in_progress", conclusion: null }] }));
    expect(await hooks.onPullRequest(ctx, { action: "ready_for_review", headSha: sha, pullRequestNumber: 42 })).toBeNull();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("skips files, reviews and threads while checks are still running", async () => {
    mocks.checks.mockResolvedValue(snapshot({ checkRuns: [{ id: 1, name: "lint", status: "in_progress", conclusion: null }] }));
    expect(await hooks.onCheckRun(ctx, { action: "completed", conclusion: "success", headSha: sha,
      pullRequests: [42], app: { slug: "github-actions" }, raw: { name: "Static checks" } })).toBeNull();
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.guidance).not.toHaveBeenCalled();
  });

  it("waits for the preview deployment before reviewing", async () => {
    const code = snapshot({ checkRuns: [{ id: 1, name: "lint", status: "completed", conclusion: "success" }],
      files: [{ filename: "src/app/page.tsx", status: "modified", additions: 1, deletions: 0, changes: 1 }] });
    mocks.checks.mockResolvedValue(code);
    mocks.load.mockResolvedValue(code);
    expect(await hooks.onCheckRun(ctx, { action: "completed", conclusion: "success", headSha: sha,
      pullRequests: [42], app: { slug: "github-actions" }, raw: { name: "lint" } })).toBeNull();
  });

  it("tells Slack a closed PR was merged", async () => {
    mocks.request.mockResolvedValue({ body: { ...snapshot().pullRequest, state: "closed", merged: true } });
    await hooks.onPullRequest(ctx, { action: "closed", headSha: sha, pullRequestNumber: 42 });
    expect(mocks.invalidateSlack).toHaveBeenCalledWith(expect.objectContaining({ cause: "merged", title: "Small safe change", includeCurrentSha: true }));
  });

  it("reports a merge even when a post-merge check event arrives first", async () => {
    mocks.request.mockResolvedValue({ body: { ...snapshot().pullRequest, state: "closed", merged: true } });
    await hooks.onCheckRun(ctx, { action: "created", conclusion: null, headSha: sha,
      pullRequests: [42], app: { slug: "github-actions" }, raw: { name: "Process Merged PR Documentation" } });
    expect(mocks.invalidateSlack).toHaveBeenCalledWith(expect.objectContaining({ cause: "merged" }));
  });

  it("keeps draft PRs quiet", async () => {
    mocks.load.mockResolvedValue(snapshot({ pullRequest: { ...snapshot().pullRequest, draft: true } }));
    expect(await hooks.onPullRequest(ctx, { action: "ready_for_review", headSha: sha, pullRequestNumber: 42 })).toBeNull();
    expect(mocks.guidance).not.toHaveBeenCalled();
  });

  it("invalidates both approvals and Slack handoffs on a new push", async () => {
    await hooks.onPullRequest(ctx, { action: "synchronize", headSha: sha, pullRequestNumber: 42 });
    expect(mocks.dismiss).toHaveBeenCalledOnce();
    expect(mocks.invalidateSlack).toHaveBeenCalledWith(expect.objectContaining({ currentSha: sha, includeCurrentSha: false }));
  });

  it("ignores a delayed event for an older commit", async () => {
    await hooks.onPullRequest(ctx, { action: "synchronize", headSha: "c".repeat(40), pullRequestNumber: 42 });
    expect(mocks.dismiss).not.toHaveBeenCalled();
    expect(mocks.invalidateSlack).not.toHaveBeenCalled();
  });

  it("reassesses the same head when checks recover after invalidating a handoff", async () => {
    const current = snapshot({ reviews: [{ id: 5, state: "COMMENTED", body: riskMarker(sha, "COMMENT"), commit_id: sha,
      submitted_at: null, user: { type: "Bot", login: "pr-review-agent[bot]" } }], checkRuns: [...snapshot().checkRuns,
      { id: 20, name: "PR Review Agent / risk", status: "completed", conclusion: "neutral", output: {
        text: withSlackHandoffReceipt("Review", { channelId: "C_REVIEW", messageTs: "123.456", state: "outdated" }),
      } }] });
    mocks.load.mockResolvedValue(current);
    expect(await hooks.onPullRequest(ctx, { action: "reopened", headSha: sha, pullRequestNumber: 42 })).toMatchObject({ context: expect.any(Array) });
  });

  it("starts a review when the last external check run completes", async () => {
    expect(await hooks.onCheckRun(ctx, { action: "completed", conclusion: "success", headSha: sha,
      pullRequests: [42], app: { slug: "vercel" }, raw: { name: "Vercel" } })).toMatchObject({ context: expect.any(Array) });
  });

  it("does not let its own receipt updates trigger another review", async () => {
    expect(await hooks.onCheckRun(ctx, { action: "completed", conclusion: "success", headSha: sha,
      pullRequests: [42], app: { slug: "pr-review-agent" }, raw: { name: "PR Review Agent / risk" } })).toBeNull();
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("starts a held review when a review thread gets a reply", async () => {
    const threadCtx = { ...ctx, conversation: { kind: "review_thread", pullRequestNumber: 42, issueNumber: null } } as unknown as GitHubInboundContext;
    const result = await hooks.onComment(threadCtx, { body: "Fixed in abc123." }) as { context: string[] };
    expect(result.context.join("\n")).toContain("Risk review published.");
  });

  it("keeps @mentions on the default path and ignores other timeline comments", async () => {
    const prCtx = { ...ctx, conversation: { kind: "pull_request", pullRequestNumber: 42, issueNumber: 42 } } as unknown as GitHubInboundContext;
    expect(await hooks.onComment(prCtx, { body: "@pr-review-agent what changed?" })).toEqual({ auth: {} });
    expect(await hooks.onComment(prCtx, { body: "thanks" })).toBeNull();
    expect(mocks.checks).not.toHaveBeenCalled();
  });

  it("holds the review turn for author fixes", async () => {
    mocks.load.mockResolvedValue(snapshot({ reviewThreads: { known: true, unresolved: 1 } }));
    expect(await hooks.onPullRequest(ctx, { action: "ready_for_review", headSha: sha, pullRequestNumber: 42 })).toBeNull();
    expect(mocks.post).not.toHaveBeenCalled();
  });

});

describe("GitHub PR session lifetime", () => {
  type Events = Record<string, (data: unknown, channel: unknown) => Promise<void>>;
  const events = (github as unknown as { events: Events }).events;
  const channel = (state: Record<string, unknown>) => {
    const tokens: string[] = [];
    const post = vi.fn().mockResolvedValue(undefined);
    return {
      tokens, post,
      value: {
        state: { owner: "your-org", repo: "your-repository", pullRequestNumber: 42, headSha: sha, ...state },
        thread: { post }, setContinuationToken: (token: string) => tokens.push(token),
      },
    };
  };

  it("starts a fresh session after a mention-triggered turn", async () => {
    const c = channel({ triggeringCommentId: 7, reviewCommentId: null });
    await events["turn.completed"]!({}, c.value);
    expect(c.tokens).toHaveLength(1);
    expect(c.tokens[0]).toMatch(/^github-risk-retired:/);
  });

  it("releases the PR when eve pauses the session for its token budget", async () => {
    const c = channel({ triggeringCommentId: null, reviewCommentId: null });
    await events["input.requested"]!({ requests: [] }, c.value);
    expect(c.tokens).toHaveLength(1);
    expect(c.post).toHaveBeenCalledWith(expect.stringContaining("start a fresh review"));
  });

  it("retires a failed session and posts one notice", async () => {
    const c = channel({ triggeringCommentId: 7, reviewCommentId: null });
    await events["turn.failed"]!({ details: { errorId: "abc" } }, c.value);
    await events["session.failed"]!({}, c.value);
    expect(c.tokens).toHaveLength(2);
    expect(c.post).toHaveBeenCalledTimes(1);
    expect(c.post).toHaveBeenCalledWith(expect.stringContaining("Error id: abc"));
  });
});
