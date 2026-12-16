import { describe, expect, it } from "vitest";
import { prepareRiskFindings } from "../agent/lib/finding-guards";
import type { RiskFinding } from "../agent/lib/types";

function finding(
  severity: RiskFinding["severity"],
  title: string,
  body: string,
  path?: string,
): RiskFinding {
  return path === undefined ? { severity, title, body } : { severity, title, body, path };
}

describe("prepareRiskFindings", () => {
  it("downgrades medium findings without a path", () => {
    const prepared = prepareRiskFindings([
      finding("medium", "Unhandled null", "Active users can hit a null dereference."),
    ]);
    expect(prepared.findings).toEqual([
      finding("low", "Unhandled null", "Active users can hit a null dereference."),
    ]);
    expect(prepared.adjustments[0]?.reason).toContain("path");
  });

  it("keeps medium findings with a path and serious consequence", () => {
    const prepared = prepareRiskFindings([
      finding(
        "medium",
        "Cache invalidation bug",
        "Stale session state can leak across document reloads.",
        "src/lib/chat/v2/session-coordinator.ts",
      ),
    ]);
    expect(prepared.findings[0]?.severity).toBe("medium");
    expect(prepared.adjustments).toEqual([]);
  });

  it("downgrades missing-test nits labeled medium", () => {
    const prepared = prepareRiskFindings([
      finding(
        "medium",
        "Missing test",
        "Consider adding a unit test for the timestamp formatter.",
        "src/components/command-palette/timestamps.ts",
      ),
    ]);
    expect(prepared.findings[0]?.severity).toBe("low");
    expect(prepared.adjustments[0]?.reason).toContain("missing-test");
  });

  it("keeps serious billing findings even when the text mentions tests", () => {
    const prepared = prepareRiskFindings([
      finding(
        "high",
        "Billing mutation without coverage",
        "This Stripe webhook can double-charge; add tests before merge.",
        "src/app/api/stripe/webhooks/route.ts",
      ),
    ]);
    expect(prepared.findings[0]?.severity).toBe("high");
    expect(prepared.adjustments).toEqual([]);
  });

  it("caps findings at five after severity ordering", () => {
    const prepared = prepareRiskFindings([
      finding("low", "Low five", "Minor copy nit.", "docs/readme.md"),
      finding("low", "Low four", "Minor copy nit.", "docs/readme.md"),
      finding("low", "Low three", "Minor copy nit.", "docs/readme.md"),
      finding("medium", "Medium two", "Behavior regression.", "src/a.ts"),
      finding("medium", "Medium one", "Behavior regression.", "src/b.ts"),
      finding("high", "High one", "Deletes tenant data.", "src/c.ts"),
    ]);
    expect(prepared.findings).toHaveLength(5);
    expect(prepared.findings[0]?.severity).toBe("high");
    expect(prepared.droppedCount).toBe(1);
  });
});
