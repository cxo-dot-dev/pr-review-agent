import type { FindingSeverity, RiskFinding } from "./types";

export const MAX_PUBLISHED_FINDINGS = 5;

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

const NIT_PATTERNS: readonly RegExp[] = [
  /\bmissing (?:unit |integration )?tests?\b/iu,
  /\b(?:no|lack(?:s|ing)?) test(?: coverage)?\b/iu,
  /\buntested\b/iu,
  /\bconsider adding (?:a )?tests?\b/iu,
  /\badd(?:itional)? tests?\b/iu,
  /\bdisplay[- ]only\b/iu,
  /\bcosmetic\b/iu,
  /\btypo\b/iu,
  /\bformatting\b/iu,
  /\bstyle(?:s|ing)? (?:issue|nit)\b/iu,
  /\bminor (?:ui|ux|visual|copy)\b/iu,
  /\bpresentation(?:al)? (?:issue|nit|polish)\b/iu,
];

const SERIOUS_CONSEQUENCE_PATTERNS: readonly RegExp[] = [
  /\bauth(?:entication|orization)?\b/iu,
  /\bpermission\b/iu,
  /\btenant\b/iu,
  /\bbilling\b/iu,
  /\bstripe\b/iu,
  /\bentitlement\b/iu,
  /\bmigration\b/iu,
  /\bschema\b/iu,
  /\bbackfill\b/iu,
  /\bdestructive\b/iu,
  /\bdata loss\b/iu,
  /\bcross[- ]tenant\b/iu,
  /\bsecret\b/iu,
  /\bencrypt(?:ion)?\b/iu,
  /\bwebhook\b/iu,
  /\bcron\b/iu,
  /\bduplicate(?:d)? side effects?\b/iu,
];

export interface FindingAdjustment {
  title: string;
  from: FindingSeverity;
  to: FindingSeverity;
  reason: string;
}

export interface PreparedFindings {
  findings: RiskFinding[];
  adjustments: readonly FindingAdjustment[];
  droppedCount: number;
}

function findingText(finding: RiskFinding): string {
  return `${finding.title} ${finding.body}`;
}

function isSeriousConsequence(text: string): boolean {
  return SERIOUS_CONSEQUENCE_PATTERNS.some((pattern) => pattern.test(text));
}

function isNitFinding(text: string): boolean {
  return NIT_PATTERNS.some((pattern) => pattern.test(text));
}

function downgradeFinding(
  finding: RiskFinding,
  reason: string,
  adjustments: FindingAdjustment[],
): RiskFinding {
  adjustments.push({
    title: finding.title,
    from: finding.severity,
    to: "low",
    reason,
  });
  return { ...finding, severity: "low" };
}

function normalizeFinding(
  finding: RiskFinding,
  adjustments: FindingAdjustment[],
): RiskFinding {
  if (finding.severity === "low") return finding;

  const text = findingText(finding);
  if (!finding.path?.trim()) {
    return downgradeFinding(
      finding,
      "medium/high findings must cite a concrete path; downgraded to low",
      adjustments,
    );
  }

  if (isNitFinding(text) && !isSeriousConsequence(text)) {
    return downgradeFinding(
      finding,
      "display-only, polish, or missing-test nits must stay low unless consequence is serious",
      adjustments,
    );
  }

  return finding;
}

function sortFindings(findings: readonly RiskFinding[]): RiskFinding[] {
  return [...findings].sort((left, right) => {
    const rank = SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity];
    if (rank !== 0) return rank;
    return left.title.localeCompare(right.title);
  });
}

export function prepareRiskFindings(findings: readonly RiskFinding[]): PreparedFindings {
  const adjustments: FindingAdjustment[] = [];
  const normalized = findings.map((finding) => normalizeFinding(finding, adjustments));
  const sorted = sortFindings(normalized);
  const kept = sorted.slice(0, MAX_PUBLISHED_FINDINGS);
  const droppedCount = Math.max(0, sorted.length - kept.length);

  return {
    findings: kept,
    adjustments,
    droppedCount,
  };
}
