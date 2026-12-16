import { describe, expect, it, vi } from "vitest";
import type { CheckGateResult } from "../agent/lib/check-gate";
import {
  checkGateFingerprint,
  checkGateNextStep,
  formatCheckGateWait,
  hasWaitingChecksComment,
  notifyWaitingOnChecks,
  waitingChecksMarker,
} from "../agent/lib/check-gate-guidance";
import type { GitHubRequester } from "../agent/lib/types";

const sha = "a".repeat(40);

function gate(overrides: Partial<CheckGateResult> = {}): CheckGateResult {
  return {
    ready: false,
    missing: [],
    pending: [],
    blocking: [],
    accepted: [],
    ...overrides,
  };
}

describe("check gate waiting guidance", () => {
  it("explains missing and pending checks without asking for a code fix", () => {
    const waiting = gate({ missing: ["Vercel"], pending: ["lint"] });
    const body = formatCheckGateWait(waiting, sha);

    expect(body).toContain("⏳ **Checks running**");
    expect(body).toContain("`aaaaaaa`");
    expect(body).toContain("**Waiting on:** Vercel (missing) · lint (pending)");
    expect(body).toContain(
      "**Next step:** Wait for the required checks to finish on this head. Review starts automatically when the check gate is green.",
    );
    expect(body).toContain(waitingChecksMarker(sha, waiting));
    expect(checkGateNextStep(waiting)).not.toContain("Fix the failing");
  });

  it("tells engineers to fix blocking checks", () => {
    const failed = gate({ blocking: ["lint (failure)"] });
    expect(formatCheckGateWait(failed, sha)).toContain("**Waiting on:** lint (failure)");
    expect(checkGateNextStep(failed)).toContain("Fix the failing or not-allowed checks, then push or re-run them.");
  });

  it("prioritizes fixes when blocking is mixed with pending or missing checks", () => {
    const mixed = gate({ missing: ["Vercel"], blocking: ["lint (failure)"] });
    expect(checkGateNextStep(mixed)).toContain("Fix the failing or not-allowed checks first");
    expect(checkGateFingerprint(mixed)).toBe("missing:Vercel|blocking:lint (failure)");
  });

  it("skips posting when the same SHA and fingerprint already have a comment", async () => {
    const waiting = gate({ pending: ["Vercel"] });
    const request: GitHubRequester = vi.fn(async () => [
      { body: `old note\n${waitingChecksMarker(sha, waiting)}` },
    ] as never);
    const posted: string[] = [];

    const result = await notifyWaitingOnChecks({
      request,
      post: async (body) => {
        posted.push(body);
      },
      owner: "your-org",
      repo: "your-repository",
      pullNumber: 42,
      sha,
      gate: waiting,
      botLogin: "pr-review-agent[bot]",
      authorLogin: "engineer",
    });

    expect(result).toBe("skipped");
    expect(posted).toEqual([]);
    expect(hasWaitingChecksComment([{ body: waitingChecksMarker(sha, waiting) }], sha, waiting)).toBe(true);
  });

  it("posts an author-facing failure note when checks need fixing", async () => {
    const waiting = gate({ blocking: ["lint (failure)"] });
    const request: GitHubRequester = vi.fn(async () => [{ body: "unrelated comment" }] as never);
    const posted: string[] = [];

    const result = await notifyWaitingOnChecks({
      request,
      post: async (body) => {
        posted.push(body);
      },
      owner: "your-org",
      repo: "your-repository",
      pullNumber: 42,
      sha,
      gate: waiting,
      botLogin: "pr-review-agent[bot]",
      authorLogin: "engineer",
    });

    expect(result).toBe("posted");
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("@engineer");
    expect(posted[0]).toContain("**Author action required**");
    expect(posted[0]).toContain("lint (failure)");
    expect(posted[0]).toContain(waitingChecksMarker(sha, waiting));
  });

  it("does not post when the check gate is already ready", async () => {
    const result = await notifyWaitingOnChecks({
      request: vi.fn(async () => [] as never),
      post: vi.fn(),
      owner: "your-org",
      repo: "your-repository",
      pullNumber: 42,
      sha,
      gate: gate({ ready: true, accepted: ["lint", "Vercel"] }),
      botLogin: "pr-review-agent[bot]",
      authorLogin: "engineer",
    });
    expect(result).toBe("skipped");
  });

  it("does not read or post comments for missing or running checks", async () => {
    const request = vi.fn();
    const post = vi.fn();
    const result = await notifyWaitingOnChecks({ request, post, owner: "your-org", repo: "your-repository", pullNumber: 42,
      sha, gate: gate({ missing: ["Vercel"], pending: ["lint"] }), botLogin: "pr-review-agent[bot]", authorLogin: "engineer" });
    expect(result).toBe("skipped");
    expect(request).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("updates its existing note across commits instead of adding another comment", async () => {
    const request: GitHubRequester = vi.fn(async (method) => method === "GET" ? [{ id: 15, body: waitingChecksMarker("b".repeat(40), gate({ blocking: ["lint (failure)"] })),
      user: { type: "Bot", login: "pr-review-agent[bot]" } }] as never : {} as never);
    const post = vi.fn();
    expect(await notifyWaitingOnChecks({ request, post, owner: "your-org", repo: "your-repository", pullNumber: 42,
      sha, gate: gate({ blocking: ["Vercel (failure)"] }), botLogin: "pr-review-agent[bot]", authorLogin: "engineer" })).toBe("updated");
    expect(request).toHaveBeenCalledWith("PATCH", "/repos/your-org/your-repository/issues/comments/15", { body: expect.stringContaining("Vercel (failure)") });
    expect(post).not.toHaveBeenCalled();
  });

  it("clears the old failure note when checks pass", async () => {
    const request: GitHubRequester = vi.fn(async (method) => method === "GET" ? [{ id: 15, body: "<!-- pr-review-agent:author-checks -->",
      user: { type: "Bot", login: "pr-review-agent[bot]" } }] as never : {} as never);
    const post = vi.fn();
    expect(await notifyWaitingOnChecks({ request, post, owner: "your-org", repo: "your-repository", pullNumber: 42,
      sha, gate: gate({ ready: true }), botLogin: "pr-review-agent[bot]", authorLogin: "engineer" })).toBe("updated");
    expect(request).toHaveBeenCalledWith("PATCH", "/repos/your-org/your-repository/issues/comments/15", { body: expect.stringContaining("**Checks passed**") });
    expect(post).not.toHaveBeenCalled();
  });

  it("never edits a marker copied into a human or another bot's comment", async () => {
    const request: GitHubRequester = vi.fn(async () => [
      { id: 15, body: "<!-- pr-review-agent:author-checks -->", user: { type: "User", login: "engineer" } },
      { id: 16, body: "<!-- pr-review-agent:author-checks -->", user: { type: "Bot", login: "another[bot]" } },
    ] as never);
    const post = vi.fn();
    expect(await notifyWaitingOnChecks({ request, post, owner: "your-org", repo: "your-repository", pullNumber: 42,
      sha, gate: gate({ blocking: ["lint (failure)"] }), botLogin: "pr-review-agent[bot]", authorLogin: "engineer" })).toBe("posted");
    expect(post).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });
});
