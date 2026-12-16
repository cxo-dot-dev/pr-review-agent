import { describe, expect, it } from "vitest";
import { POLICY_VERSION } from "../agent/lib/config";
import { detectRiskArchetypes, RISK_CALIBRATION } from "../agent/lib/risk-calibration";

const file = (filename: string) => ({
  filename,
  status: "modified",
  additions: 10,
  deletions: 0,
  changes: 10,
});

describe("risk calibration context", () => {
  it("is versioned and keeps the clean internal-report anchor in low", () => {
    expect(RISK_CALIBRATION.version).toBe(POLICY_VERSION);
    expect(RISK_CALIBRATION.directive).toContain("supersedes prior-session assessments");
    const ceiling = Object.values(RISK_CALIBRATION.internalReadOnlyReportCeilings).reduce(
      (sum, value) => sum + value,
      0,
    );
    expect(ceiling).toBeLessThanOrEqual(24);
  });

  it("detects documentation and internal-report candidates", () => {
    expect(detectRiskArchetypes([file("docs/changelog.md"), file("docs/changelog.html")])).toEqual([
      "documentation-only",
    ]);
    expect(
      detectRiskArchetypes([
        file("src/app/admin/reports/page.tsx"),
        file("src/lib/renewal-report/admin.ts"),
      ]),
    ).toContain("internal-report-candidate");
  });
});
