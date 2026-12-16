import { describe, expect, it, vi } from "vitest";
import { commentableLines, inlineComments } from "../agent/lib/review-focus";
import { publishRiskAssessment } from "../agent/lib/review-publisher";
import { calculatePolicyAssessment, unassessedSurfaces } from "../agent/lib/risk-policy";
import type { GitHubRequester } from "../agent/lib/types";
import { snapshot } from "./fixtures";

const patch = ["@@ -10,4 +10,5 @@ export const config = {", " keep", "-old", "+new one", "+new two", " tail"].join("\n");
const file = { filename: "src/proxy.ts", status: "modified", additions: 2, deletions: 1, changes: 3, patch };

describe("review focus", () => {
  it("knows which new-side lines GitHub accepts comments on", () => {
    expect([...commentableLines(patch)]).toEqual([10, 11, 12, 13]);
    expect(commentableLines(undefined).size).toBe(0);
  });

  it("turns lines in the diff into inline comments and keeps the rest for the body", () => {
    const result = inlineComments([
      { path: "src/proxy.ts", line: 11, why: "Drops the rate limit for /api/conversation." },
      { path: "src/proxy.ts", line: 40, why: "Not in the diff." },
      { path: "src/other.ts", line: 1, why: "Unknown file." },
    ], [file]);
    expect(result.comments).toEqual([{ path: "src/proxy.ts", line: 11, side: "RIGHT", body: "**Look here:** Drops the rate limit for /api/conversation." }]);
    expect(result.unplaced.map((item) => item.line)).toEqual([40, 1]);
  });

  it("posts the lines with a review that needs a human, and says where to look", async () => {
    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    const request: GitHubRequester = vi.fn(async (_method, path, body) => {
      calls.push({ path, ...(body ? { body: body as Record<string, unknown> } : {}) });
      return { id: 7 } as never;
    });
    const base = snapshot();
    await publishRiskAssessment({
      request,
      snapshot: { ...base, files: [file] },
      finalRisk: { score: 35, band: "medium", modelScore: 25, policyFloor: 12, confidenceBlocksApproval: false, promotedForFinding: null,
        consequences: { customer: "medium", dataSecurity: "low", recovery: "low" } },
      policy: calculatePolicyAssessment([file]),
      confidence: 0.92,
      summary: "Reroutes chat providers.",
      evidence: [],
      findings: [],
      decision: { disposition: "needs_human", blockers: ["risk is medium, not low"] },
      focus: [{ path: "src/proxy.ts", line: 12, why: "Every chat turn now goes through this middleware; check the fallback." }],
    });
    const review = calls.find((call) => call.path.endsWith("/reviews"))!;
    expect(review.body?.comments).toEqual([{ path: "src/proxy.ts", line: 12, side: "RIGHT", body: "**Look here:** Every chat turn now goes through this middleware; check the fallback." }]);
    expect(String(review.body?.body)).toContain("**Where to look:**\n- `src/proxy.ts:12` — Every chat turn now goes through this middleware; check the fallback.");
  });

  it("refuses a decision until every surface question is answered", () => {
    const policy = calculatePolicyAssessment([
      { filename: "next.config.ts", status: "modified", additions: 2, deletions: 2, changes: 4 },
    ]);
    expect(unassessedSurfaces(policy, [])).toEqual(["runtime-configuration"]);
    expect(unassessedSurfaces(policy, [{ code: "runtime-configuration", changesProtection: false, explanation: "Only reorders an existing image domain list." }])).toEqual([]);
  });
});
