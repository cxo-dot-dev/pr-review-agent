import { describe, expect, it } from "vitest";
import {
  calculateConsequenceRisk,
  calculateFinalRisk,
  applySurfaceAssessments,
  calculatePolicyAssessment,
  describeRiskSource,
  riskBand,
} from "../agent/lib/risk-policy";

const file = (filename: string, changes = 10) => ({
  filename,
  status: "modified",
  additions: changes,
  deletions: 0,
  changes,
});

const lowDimensions = {
  changeSurface: 3,
  blastRadius: 2,
  reversibility: 1,
  dataSecurity: 0,
  operationalRisk: 1,
  verificationGap: 2,
};

describe("risk policy", () => {
  it("keeps a small docs-only diff eligible for low risk", () => {
    const policy = calculatePolicyAssessment([file("docs/guide.md")]);
    expect(policy.riskFloor).toBe(5);
    expect(calculateFinalRisk({
      dimensions: lowDimensions,
      confidence: 0.98,
      findings: [],
      policy,
      minimumConfidence: 0.9,
    })).toMatchObject({ score: 9, band: "low" });
  });

  it.each([
    "prisma/migrations/20260801_add_tenant/migration.sql",
    ".github/workflows/deploy.yml",
    "src/app/api/stripe/cancel-subscription/route.ts",
    "src/app/api/clerk-webhooks/route.ts",
  ])("sets a high floor for %s", (path) => {
    const policy = calculatePolicyAssessment([file(path)]);
    expect(policy.riskFloor).toBeGreaterThanOrEqual(70);
    expect(policy.humanReviewRequirements).not.toHaveLength(0);
  });

  it("sets a medium floor for runtime configuration, but not dependencies, background jobs, or server and API routes", () => {
    expect(calculatePolicyAssessment([file("next.config.ts")]).riskFloor).toBe(35);
    expect(calculatePolicyAssessment([file("package.json")]).riskFlags).toEqual([]);
    expect(calculatePolicyAssessment([file("src/inngest/functions/renewal.ts")]).riskFlags).toEqual([]);
    expect(calculatePolicyAssessment([file("src/app/api/items/route.ts")]).riskFloor).toBeLessThan(25);
    expect(calculatePolicyAssessment([file("src/app/api/chat/v2/route.ts")]).riskFlags).toEqual([]);
  });

  it("keeps confidence separate from risk while medium findings promote the band", () => {
    const policy = calculatePolicyAssessment([file("docs/guide.md")]);
    const confidence = calculateFinalRisk({
      dimensions: lowDimensions,
      confidence: 0.7,
      findings: [],
      policy,
      minimumConfidence: 0.9,
    });
    const finding = calculateFinalRisk({
      dimensions: lowDimensions,
      confidence: 0.99,
      findings: [{ severity: "medium", title: "Gap", body: "Missing coverage" }],
      policy,
      minimumConfidence: 0.9,
    });
    expect(confidence).toMatchObject({ band: "low", confidenceBlocksApproval: true });
    expect(finding.band).toBe("medium");
  });

  it("keeps a clean internal read-only report below medium", () => {
    const files = [
      file("src/app/admin/reports/page.tsx", 124),
      file("src/app/admin/reports/ReportCharts.tsx", 94),
      file("src/lib/renewal-report/admin.ts", 70),
      file("src/lib/renewal-report/renewal-outcomes.ts", 242),
      file("src/lib/renewal-report/renewal-report.test.ts", 166),
      file("docs/features/renewal-dashboard.md", 43),
    ];
    expect(calculatePolicyAssessment(files)).toMatchObject({
      riskFloor: 12,
      riskFlags: [],
      humanReviewRequirements: [],
    });
  });

  it("does not size-promote generated docs or changelog batches", () => {
    const files = Array.from({ length: 35 }, (_, index) => file(`docs/generated-${index}.html`, 120));
    expect(calculatePolicyAssessment(files)).toMatchObject({
      riskFloor: 5,
      riskFlags: [],
      reviewability: { sufficient: true, reviewableFiles: 0, reviewableChanges: 0 },
    });
  });

  it("lifts an auth surface's floor and gate only when the reviewer assesses protection as unchanged", () => {
    // Deleting two routes also drops their rate-limit matchers in src/proxy.ts.
    const policy = calculatePolicyAssessment([file("src/proxy.ts"), file("src/app/old-route/page.tsx")]);
    expect(policy.riskFloor).toBe(45);
    expect(policy.humanReviewRequirements.map((item) => item.code)).toEqual(["authentication-authorization-or-tenant-boundary"]);

    const explanation = "Only removes rate-limit matchers for the two routes this PR deletes; isPublicRoute and live-route enforcement are unchanged.";
    const cleared = applySurfaceAssessments(policy, [
      { code: "authentication-or-authorization-boundary", changesProtection: false, explanation },
      { code: "authentication-authorization-or-tenant-boundary", changesProtection: false, explanation },
    ]);
    expect(cleared.riskFloor).toBe(12);
    expect(cleared.riskFlags).toEqual([]);
    expect(cleared.humanReviewRequirements).toEqual([]);
    expect(cleared.clearedSurfaces?.map((item) => item.code)).toEqual([
      "authentication-or-authorization-boundary", "authentication-authorization-or-tenant-boundary",
    ]);

    // A missing or "changed" assessment keeps both.
    const kept = applySurfaceAssessments(policy, [
      { code: "authentication-or-authorization-boundary", changesProtection: true, explanation },
    ]);
    expect(kept).toBe(policy);
  });

  it("lets a CI-only workflow change be assessed, but never the merge gate", () => {
    const lint = calculatePolicyAssessment([file(".github/workflows/lint.yml")]);
    const cleared = applySurfaceAssessments(lint, [{ code: "deployment-workflow", changesProtection: false, explanation: "Only adds a lint step." }]);
    expect(cleared.riskFloor).toBe(12);
    expect(cleared.humanReviewRequirements).toEqual([]);

    const gate = calculatePolicyAssessment([file(".github/workflows/merge-gate.yml")]);
    const after = applySurfaceAssessments(gate, [{ code: "deployment-workflow", changesProtection: false, explanation: "Refactor." }]);
    expect(after.humanReviewRequirements.map((item) => item.code)).toEqual(["approval-policy-or-governance"]);
  });

  it("never lifts hard surfaces", () => {
    const policy = calculatePolicyAssessment([file("prisma/migrations/1/migration.sql"), file("agent/lib/risk-policy.ts")]);
    const after = applySurfaceAssessments(policy, [
      { code: "database-migration", changesProtection: false, explanation: "Additive only." },
      { code: "approval-policy-or-governance", changesProtection: false, explanation: "Docs only." },
    ]);
    expect(after).toBe(policy);
    expect(after.riskFloor).toBe(70);
  });

  it("keeps sensitive paths human-only without using size as a risk proxy", () => {
    const authorization = calculatePolicyAssessment([file("src/lib/authorization/policy.ts")]);
    const authentication = calculatePolicyAssessment([file("src/lib/auth/session.ts")]);
    expect(authorization.riskFloor).toBe(45);
    expect(authentication.riskFloor).toBe(45);
    expect(authorization.humanReviewRequirements[0]?.reason).toContain("authentication");
    expect(authentication.humanReviewRequirements[0]?.reason).toContain("authentication");

    const broad = Array.from({ length: 26 }, (_, index) => file(`src/features/chat-v2/module-${index}.ts`, 75));
    expect(calculatePolicyAssessment(broad)).toMatchObject({
      riskFloor: 12,
      riskFlags: [],
      reviewability: { sufficient: true },
    });
  });

  it("blocks autonomous review when the reviewable diff exceeds the attention cap", () => {
    const huge = Array.from({ length: 76 }, (_, index) =>
      file(`src/features/chat-v2/module-${index}.ts`, 150),
    );
    expect(calculatePolicyAssessment(huge)).toMatchObject({
      riskFloor: 12,
      reviewability: {
        sufficient: false,
        reviewableFiles: 76,
        reviewableChanges: 11_400,
      },
    });
  });

  it("makes approval-policy and governance changes human-only", () => {
    for (const path of [
      "agent/lib/decision.ts",
      "agent/skills/pr-risk-review/SKILL.md",
      ".github/CODEOWNERS",
    ]) {
      expect(calculatePolicyAssessment([file(path)]).humanReviewRequirements).toEqual([
        expect.objectContaining({ reason: "approval policy or governance" }),
      ]);
    }
  });

  it.each([
    "src/lib/server-auth-context.ts",
    "src/lib/documents/access.ts",
    "src/lib/features/tier-access.ts",
    "src/lib/actions/stripe/teams-checkout.ts",
    "src/lib/actions/subscriptions.ts",
    "src/inngest/functions/updateSubscriptionQuantities.ts",
    "src/lib/chat/v2/message-parts-backfill.ts",
  ])("requires human review for the sensitive surface %s", (path) => {
    expect(calculatePolicyAssessment([file(path)]).humanReviewRequirements).not.toHaveLength(0);
  });

  it("does not make tests for sensitive code human-only", () => {
    const policy = calculatePolicyAssessment([file("src/lib/auth/session.test.ts", 300)]);
    expect(policy).toMatchObject({
      riskFloor: 8,
      humanReviewRequirements: [],
      reviewability: { sufficient: true, reviewableFiles: 0, reviewableChanges: 0 },
    });
  });

  it("does not path-promote ordinary frontend polish", () => {
    expect(calculatePolicyAssessment([file("src/components/onboarding/Hero.tsx", 80)])).toMatchObject({
      riskFloor: 12,
      riskFlags: [],
    });
  });

  it("promotes high findings to high and applies stable band boundaries", () => {
    const result = calculateFinalRisk({
      dimensions: lowDimensions,
      confidence: 0.99,
      findings: [{ severity: "high", title: "Data loss", body: "Deletes records" }],
      policy: calculatePolicyAssessment([file("docs/guide.md")]),
      minimumConfidence: 0.9,
    });
    expect(result.band).toBe("high");
    expect(riskBand(24)).toBe("low");
    expect(riskBand(25)).toBe("medium");
    expect(riskBand(64)).toBe("medium");
    expect(riskBand(65)).toBe("high");
  });
  it("names one human-only surface once when a broader rule matches the same paths", () => {
    // Seen on the cancel-subscription fix: two rules described the same file.
    const policy = calculatePolicyAssessment([file("src/app/api/stripe/cancel-subscription/route.ts")]);
    expect(policy.humanReviewRequirements.map((requirement) => requirement.reason)).toEqual([
      "production billing or identity mutation",
    ]);
  });

  it("keeps a broader human-only rule that covers an additional path", () => {
    const policy = calculatePolicyAssessment([
      file("src/app/api/stripe/cancel-subscription/route.ts"),
      file("src/jobs/subscriptions.ts"),
    ]);
    expect(policy.humanReviewRequirements.map((requirement) => requirement.reason)).toEqual([
      "production billing or identity mutation",
      "billing, entitlement, or identity mutation",
    ]);
  });

  it("says when a path rule, not the reviewed consequences, set the band", () => {
    const policy = calculatePolicyAssessment([file("prisma/migrations/20261109_health_alert/migration.sql")]);
    const risk = calculateConsequenceRisk({
      consequences: { customer: "low", dataSecurity: "low", recovery: "medium" },
      confidence: 0.9, findings: [], policy, minimumConfidence: 0.9,
    });
    expect(risk.band).toBe("high");
    expect(describeRiskSource(risk, policy)).toBe(
      "a path rule (database migration); the reviewed consequences alone reach medium",
    );
  });

  it("names the reviewed consequences and findings that set the band", () => {
    const policy = calculatePolicyAssessment([file("src/components/Editor.tsx")]);
    const reviewed = calculateConsequenceRisk({
      consequences: { customer: "medium", dataSecurity: "low", recovery: "medium" },
      confidence: 0.9, findings: [], policy, minimumConfidence: 0.9,
    });
    expect(describeRiskSource(reviewed, policy)).toBe("the reviewed customer and recovery consequences");
    const finding = calculateConsequenceRisk({
      consequences: { customer: "low", dataSecurity: "low", recovery: "low" },
      confidence: 0.9, findings: [{ severity: "medium", title: "Lost edit", body: "Drops input", path: "src/a.ts" }],
      policy, minimumConfidence: 0.9,
    });
    expect(describeRiskSource(finding, policy)).toBe("a medium finding; the reviewed consequences alone reach low");
    const low = calculateConsequenceRisk({
      consequences: { customer: "low", dataSecurity: "low", recovery: "low" },
      confidence: 0.9, findings: [], policy, minimumConfidence: 0.9,
    });
    expect(describeRiskSource(low, policy)).toBe("no reviewed consequence, path rule or finding raises it");
  });
});
