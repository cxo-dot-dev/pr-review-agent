import { describe, expect, it, vi } from "vitest";
import { POLICY_VERSION } from "../agent/lib/config";
import {
  publishRiskAssessment,
  renderReviewBody,
  riskExternalId,
  riskMarker,
} from "../agent/lib/review-publisher";
import type { ApprovalDecision } from "../agent/lib/decision";
import type { PolicyAssessment } from "../agent/lib/risk-policy";
import type { GitHubRequester } from "../agent/lib/types";
import { snapshot } from "./fixtures";
import { withSlackHandoffReceipt } from "../agent/lib/slack-handoff";

function policy(overrides: Partial<PolicyAssessment> = {}): PolicyAssessment {
  return {
    riskFloor: 5,
    riskFlags: [],
    humanReviewRequirements: [],
    reviewability: {
      sufficient: true,
      reasons: [],
      reviewableChanges: 0,
      reviewableFiles: 0,
    },
    totalChanges: 4,
    changedFiles: 1,
    ...overrides,
  };
}

describe("risk publication", () => {
  it("preserves the Slack message receipt when a review is republished", async () => {
    const request: GitHubRequester = vi.fn(async () => ({ id: 20 }) as never);
    const sha = snapshot().pullRequest.head.sha;
    await publishRiskAssessment({ request, snapshot: snapshot({ checkRuns: [...snapshot().checkRuns, {
      id: 20, name: "PR Review Agent / risk", status: "completed", conclusion: "success", external_id: riskExternalId(sha),
      output: { title: "Risk LOW · APPROVE", summary: "Old summary", text: withSlackHandoffReceipt("Old details", { channelId: "C_REVIEW", messageTs: "123.456", state: "outdated" }) },
    }] }), finalRisk: { score: 9, band: "low", modelScore: 9, policyFloor: 5, confidenceBlocksApproval: false, promotedForFinding: null },
      policy: policy(), confidence: .99, summary: "Updated review.", evidence: [], findings: [], decision: { disposition: "approve", blockers: [] } });
    expect(request).toHaveBeenCalledWith("PATCH", "/repos/your-org/your-repository/check-runs/20", expect.objectContaining({
      output: expect.objectContaining({ text: expect.stringContaining("channel=C_REVIEW ts=123.456 state=outdated") }),
    }));
  });
  it("binds the check and approval review to the exact SHA and policy", async () => {
    const calls: Array<{ method: string; path: string; body?: object }> = [];
    const request: GitHubRequester = vi.fn(async (method, path, body) => {
      calls.push({ method, path, ...(body ? { body } : {}) });
      return { id: path.includes("check-runs") ? 100 : 200 } as never;
    });
    const value = snapshot();
    const result = await publishRiskAssessment({
      request,
      snapshot: value,
      finalRisk: {
        score: 9,
        band: "low",
        modelScore: 9,
        policyFloor: 5,
        confidenceBlocksApproval: false,
        promotedForFinding: null,
        consequences: {customer:"low",dataSecurity:"low",recovery:"low"},
      },
      policy: policy(),
      dimensions: {
        changeSurface: 3,
        blastRadius: 2,
        reversibility: 1,
        dataSecurity: 0,
        operationalRisk: 1,
        verificationGap: 2,
      },
      confidence: 0.99,
      summary: "Small documentation correction.",
      evidence: [{ path: "docs/example.md", explanation: "Text only" }],
      findings: [],
      decision: { disposition: "approve", blockers: [] },
    });

    expect(result.reviewEvent).toBe("APPROVE");
    const checkBody = calls[0]?.body as Record<string, unknown>;
    expect(checkBody.head_sha).toBe("a".repeat(40));
    expect(checkBody.external_id).toBe(riskExternalId("a".repeat(40)));
    expect(checkBody.conclusion).toBe("success");
    const reviewBody = calls[1]?.body as Record<string, unknown>;
    expect(reviewBody.event).toBe("APPROVE");
    expect(reviewBody.commit_id).toBe("a".repeat(40));
    expect(String(reviewBody.body)).toContain(riskMarker("a".repeat(40), "APPROVE"));
    expect(String(reviewBody.body)).toContain(POLICY_VERSION);
    expect(String(reviewBody.body)).toContain("| Risk | Customer | Data/security | Recovery | Disposition | Confidence |");
    expect(String(reviewBody.body)).toContain("| **Low** | 🟢 Low | 🟢 Low | 🟢 Low | ✨ **APPROVE** | **99%** |");
    expect(String(reviewBody.body)).not.toContain("/100");
    expect(checkBody.output).toMatchObject({title:"Risk LOW · APPROVE"});
    // The check points at the review instead of repeating it.
    const output = checkBody.output as { summary: string; text: string };
    expect(output.summary).toMatch(/^The full assessment is the reviewer's review on the PR: https:\/\/github\.com\/.+\/pull\/\d+$/u);
    expect(output.text).toBe(`Commit: ${"a".repeat(40)}. Policy: ${POLICY_VERSION}.`);
    expect(checkBody.details_url).toMatch(/\/pull\/\d+$/u);
    expect(String(reviewBody.body)).toContain(
      "> **Why approved:** Low risk, sufficient confidence, and every approval gate passed.",
    );
    expect(String(reviewBody.body)).toContain(
      "> **Next step:** PR Review Agent cannot merge. GitHub still needs one qualifying human approval.",
    );
  });

  it("refreshes the body of the existing review for the same head and verdict", async () => {
    const calls: Array<{ method: string; path: string; body?: object }> = [];
    const request: GitHubRequester = vi.fn(async (method, path, body) => {
      calls.push({ method, path, ...(body ? { body } : {}) });
      return { id: 100 } as never;
    });
    const sha = "a".repeat(40);
    const existing = { id: 77, user: { login: "pr-review-agent[bot]", type: "Bot" }, state: "COMMENTED", commit_id: sha,
      body: `old body ${riskMarker(sha, "COMMENT")}` };
    const result = await publishRiskAssessment({
      request,
      snapshot: snapshot({ reviews: [existing] } as never),
      finalRisk: { score: 25, band: "medium", modelScore: 25, policyFloor: 5, confidenceBlocksApproval: false, promotedForFinding: null,
        consequences: { customer: "medium", dataSecurity: "low", recovery: "low" } },
      policy: policy(),
      dimensions: { changeSurface: 3, blastRadius: 2, reversibility: 1, dataSecurity: 0, operationalRisk: 1, verificationGap: 2 },
      confidence: 0.9,
      summary: "Editor change.",
      evidence: [],
      findings: [],
      decision: { disposition: "needs_human", blockers: ["risk is medium, not low"] },
      preview: { headSha: sha, status: "unavailable", reason: "the browser failed to start", flows: [] },
    });
    expect(result).toMatchObject({ reviewId: 77, reusedReview: true });
    const put = calls.find((call) => call.method === "PUT");
    expect(put?.path).toContain("/reviews/77");
    expect(String((put?.body as { body: string }).body)).toContain("Not run: the browser failed to start");
    expect(calls.some((call) => call.method === "POST" && call.path.includes("/reviews"))).toBe(false);
  });

  it.each([
    ["request_changes", "REQUEST_CHANGES", "action_required"],
    ["needs_human", "COMMENT", "neutral"],
  ] as const)("publishes %s with the matching GitHub review and check conclusion", async (
    disposition,
    expectedEvent,
    expectedConclusion,
  ) => {
    const calls: Array<{ method: string; path: string; body?: object }> = [];
    const request: GitHubRequester = vi.fn(async (method, path, body) => {
      calls.push({ method, path, ...(body ? { body } : {}) });
      return { id: path.includes("check-runs") ? 100 : 200 } as never;
    });
    const decision: ApprovalDecision = {
      disposition,
      blockers: disposition === "request_changes"
        ? ["a medium or high finding exists"]
        : ["risk is medium, not low"],
    };
    const value = snapshot();
    const result = await publishRiskAssessment({
      request,
      snapshot: value,
      finalRisk: {
        score: 35,
        band: "medium",
        modelScore: 35,
        policyFloor: 12,
        confidenceBlocksApproval: false,
        promotedForFinding: disposition === "request_changes" ? "medium" : null,
      },
      policy: policy({ riskFloor: 12 }),
      dimensions: {
        changeSurface: 8,
        blastRadius: 8,
        reversibility: 4,
        dataSecurity: 2,
        operationalRisk: 5,
        verificationGap: 8,
      },
      confidence: 0.95,
      summary: "Changes reversible application behavior and needs a human decision.",
      evidence: [],
      findings: [],
      decision,
    });

    expect(result.reviewEvent).toBe(expectedEvent);
    expect(calls[0]?.body).toMatchObject({ conclusion: expectedConclusion });
    expect(calls[1]?.body).toMatchObject({ event: expectedEvent });
  });

  it("dismisses an earlier automated approval before publishing a non-approval", async () => {
    const calls: Array<{ method: string; path: string; body?: object }> = [];
    const request: GitHubRequester = vi.fn(async (method, path, body) => {
      calls.push({ method, path, ...(body ? { body } : {}) });
      return { id: path.includes("check-runs") ? 100 : 200 } as never;
    });
    const value = snapshot({
      reviews: [
        {
          id: 77,
          state: "APPROVED",
          body: `<!-- pr-review-agent:risk policy=2026-08-02.5 sha=${"a".repeat(40)} decision=APPROVE -->`,
          commit_id: "a".repeat(40),
          submitted_at: "2026-08-02T00:00:00Z",
          user: { login: "pr-review-agent[bot]", type: "Bot" },
        },
      ],
    });

    await publishRiskAssessment({
      request,
      snapshot: value,
      finalRisk: {
        score: 35,
        band: "medium",
        modelScore: 35,
        policyFloor: 12,
        confidenceBlocksApproval: false,
        promotedForFinding: null,
      },
      policy: policy({ riskFloor: 12 }),
      dimensions: {
        changeSurface: 8,
        blastRadius: 8,
        reversibility: 4,
        dataSecurity: 2,
        operationalRisk: 5,
        verificationGap: 8,
      },
      confidence: 0.95,
      summary: "Changes reversible application behavior and needs a human decision.",
      evidence: [],
      findings: [],
      decision: { disposition: "needs_human", blockers: ["risk is medium, not low"] },
    });

    expect(calls[0]).toMatchObject({
      method: "PUT",
      path: "/repos/your-org/your-repository/pulls/42/reviews/77/dismissals",
    });
    expect(calls[1]?.body).toMatchObject({ conclusion: "neutral" });
    expect(calls[2]?.body).toMatchObject({ event: "COMMENT" });
  });

  it("renders a compact scan-first review with details collapsed", () => {
    const value = snapshot();
    const summary =
      "This read-only internal report can misstate an admin chart, but it cannot mutate billing data and is immediately recoverable by reverting the change.";
    const body = renderReviewBody({
      request: vi.fn(),
      snapshot: value,
      finalRisk: {
        score: 21,
        band: "low",
        modelScore: 21,
        policyFloor: 12,
        confidenceBlocksApproval: true,
        promotedForFinding: "low",
      },
      policy: policy({ riskFloor: 12, totalChanges: 739, changedFiles: 6 }),
      dimensions: {
        changeSurface: 5,
        blastRadius: 3,
        reversibility: 2,
        dataSecurity: 3,
        operationalRisk: 4,
        verificationGap: 4,
      },
      confidence: 0.82,
      summary,
      evidence: [{ path: "src/app/admin/reports/page.tsx", explanation: "Admin-only presentation." }],
      findings: [
        {
          severity: "low",
          title: "Week labels omit the year",
          body: "Use an ISO date as the bucket key and format it only for display.",
          path: "src/lib/renewal-report/renewal-outcomes.ts",
          line: 230,
        },
      ],
      decision: {
        disposition: "needs_human",
        blockers: ["1 unresolved review thread(s)", "assessment confidence is below policy"],
      },
    }, "COMMENT");
    expect(body).toContain("| Risk | Disposition | Confidence |");
    expect(body).toContain("| **Low** | 💬 **NEEDS HUMAN** | **82%** |");
    expect(body).toContain("> **Why human review is required:** 1 unresolved review thread");
    expect(body).toContain(
      "> **Also blocking auto-approval:** confidence 82% (needs 90%)",
    );
    expect(body).toContain(
      "> **Next step:** Resolve or reply to open review threads, then wait for a fresh risk assessment.",
    );
    expect(body).toContain(`**Summary:** ${summary}`);
    expect(body).not.toContain(`**Summary:** ${summary.slice(0, -1)}…`);
    // Findings sit in the open, above the collapsed evidence and policy section.
    expect(body).toContain("#### Findings · 1 low finding(s)");
    expect(body).toMatch(/\n- ⚪ \*\*[^*]+\*\* \(low, optional\)/u);
    expect(body.indexOf("#### Findings")).toBeLessThan(body.indexOf("<details>"));
    expect(body).toContain("<summary>Evidence, policy and gates</summary>");
    expect(body).not.toContain("### Deterministic policy flags");
    expect(body.split("\n").length).toBeLessThan(45);
  });

  it("shows findings in the open, must-fix first, and says when there is nothing to fix", () => {
    const base = {
      request: vi.fn(),
      snapshot: snapshot(),
      finalRisk: { score: 30, band: "medium" as const, modelScore: 30, policyFloor: 12, confidenceBlocksApproval: false, promotedForFinding: "medium" as const },
      policy: policy({ riskFloor: 12, totalChanges: 40, changedFiles: 2 }),
      dimensions: { changeSurface: 3, blastRadius: 3, reversibility: 2, dataSecurity: 2, operationalRisk: 2, verificationGap: 2 },
      confidence: 0.93,
      summary: "Changes export projection; a defect is reversible.",
      evidence: [],
    };
    const body = renderReviewBody({
      ...base,
      findings: [
        { severity: "low", title: "Selector typo", body: "Fix the selector.", path: "src/a.ts", line: 3 },
        { severity: "medium", title: "Export drops tables", body: "Walk table cells.", path: "src/b.ts", line: 8 },
      ],
      decision: { disposition: "request_changes", blockers: ["a medium or high finding exists"] },
    }, "REQUEST_CHANGES");
    expect(body).toContain("#### Findings · 1 medium · 1 low finding(s)");
    expect(body).toContain("- 🟠 **Export drops tables** (medium, must fix) — `src/b.ts:8` — Walk table cells.");
    expect(body).toContain("- ⚪ **Selector typo** (low, optional) — `src/a.ts:3` — Fix the selector.");
    expect(body.indexOf("(medium, must fix)")).toBeLessThan(body.indexOf("(low, optional)"));
    expect(body.indexOf("(low, optional)")).toBeLessThan(body.indexOf("<details>"));

    const clean = renderReviewBody({
      ...base,
      findings: [],
      decision: { disposition: "needs_human", blockers: ["risk is medium, not low"] },
    }, "COMMENT");
    expect(clean).toContain("#### Findings\n\n✅ Nothing to fix.");
  });

  it("renders human-only NEEDS HUMAN with a concrete next step", () => {
    const body = renderReviewBody({
      request: vi.fn(),
      snapshot: snapshot(),
      finalRisk: {
        score: 12,
        band: "low",
        modelScore: 12,
        policyFloor: 12,
        confidenceBlocksApproval: false,
        promotedForFinding: null,
      },
      policy: policy({
        humanReviewRequirements: [
          {
            code: "authentication-authorization-or-tenant-boundary",
            reason: "authentication, authorization, or tenant boundary",
            paths: ["src/lib/auth/session.ts"],
          },
        ],
      }),
      dimensions: {
        changeSurface: 3,
        blastRadius: 2,
        reversibility: 1,
        dataSecurity: 2,
        operationalRisk: 2,
        verificationGap: 2,
      },
      confidence: 0.97,
      summary: "Touches session auth helpers without mutating billing.",
      evidence: [],
      findings: [],
      decision: {
        disposition: "needs_human",
        blockers: ["human-only surface: authentication, authorization, or tenant boundary"],
      },
    }, "COMMENT");

    expect(body).toContain(
      "> **Why human review is required:** human-only: authentication, authorization, or tenant boundary",
    );
    expect(body).toContain(
      "> **Next step:** Request review from an owner of this surface; the bot cannot auto-approve these paths.",
    );
    expect(body).not.toContain("**What blocked auto-approval:**");
  });
  it("says what set the band and keeps long evidence readable", () => {
    const sentence = "All durable writes target only the new alert table and existing rows are read for names.";
    const body = renderReviewBody({
      request: vi.fn(),
      snapshot: snapshot(),
      finalRisk: { score: 70, band: "high", modelScore: 25, policyFloor: 70, confidenceBlocksApproval: false, promotedForFinding: null,
        consequences: { customer: "low", dataSecurity: "low", recovery: "medium" } },
      policy: policy({ riskFloor: 70, riskFlags: [{ code: "database-migration", reason: "database migration", scoreFloor: 70, paths: ["prisma/migrations/1/migration.sql"] }] }),
      confidence: 0.9,
      summary: "Additive migration for a staff-only table.",
      evidence: [
        { path: "src/lib/health.ts", explanation: `${sentence} ${"Further detail about the graph fetch and its origin validation. ".repeat(6)}` },
        { path: "src/lib/short.ts", explanation: sentence },
      ],
      findings: [],
      decision: { disposition: "needs_human", blockers: ["human-only surface: database migration", "risk is high, not low"] },
    }, "COMMENT");

    expect(body).toContain("| Risk | Customer | Data/security | Recovery | Disposition | Confidence |");
    expect(body).toContain("| **High** | 🟢 Low | 🟢 Low | 🟡 Medium | 🚨 **NEEDS HUMAN** | **90%** |");
    expect(body).toContain("<sub>Risk is the highest of the three, a path rule, or a finding. Set by a path rule (database migration); the reviewed consequences alone reach medium.</sub>");
    // The scores sit in the table, so the details no longer repeat them.
    expect(body).not.toContain("#### Consequences");
    expect(body).not.toContain("Known minimum risk");
    expect(body).toContain("> **Also blocking auto-approval:** risk is HIGH (only LOW can auto-approve)");
    // Over-long evidence ends on a whole sentence instead of a cut word.
    const long = body.split("\n").find((line) => line.startsWith("- `src/lib/health.ts`"))!;
    expect(long.length).toBeLessThan(360);
    expect(long.endsWith("origin validation.")).toBe(true);
    expect(body).toContain(`- \`src/lib/short.ts\` — ${sentence}`);
  });
});
