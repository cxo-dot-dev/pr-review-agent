import { POLICY_VERSION } from "./config";
import type { PullRequestFile } from "./types";

export const RISK_CALIBRATION = {
  version: POLICY_VERSION,
  directive:
    "Assess the current diff using this calibration. It supersedes prior-session assessments. Automated review uses customer, data/security, and recovery categories.",
  principle:
    "Risk measures consequence, blast radius, and recoverability. Diff reviewability, human-only paths, confidence, and approval eligibility are separate deterministic gates.",
  low: [
    "docs, changelogs, generated docs, tests, copy, styles, layout, and visual polish",
    "isolated frontend presentation or navigation without permission, persistence, or cross-session state changes",
    "clean internal/admin reports that are read-only, bounded, and fail-soft, even when they read billing or operational data",
    "ordinary customer-visible feature, prompt, and UI-flow changes and server/API changes when data/security is low and a revert restores prior behavior; customers noticing a change, or code living in an API route, is not medium by itself",
    "dependency upgrades and background-job changes when checks pass and the job's writes, retries and idempotency are unchanged",
  ],
  medium: [
    "a large change to how customers work (a removed or redesigned core flow, a breaking API contract for external consumers) or a defect that would block core usage for many users",
    "client/server state coordination or caches that can leave sessions inconsistent, a job change to retries, concurrency or idempotency that could repeat or skip its writes, and a framework-level major upgrade that changes runtime behavior across the app",
    "internal tools that write data or trigger actions, and reports that drive automated or customer-facing decisions",
  ],
  high: [
    "authentication, authorization, tenant isolation, secrets, encryption, privacy, or permission enforcement",
    "billing, entitlement, subscription, identity, or customer-communication mutations",
    "schemas, migrations, backfills, destructive operations, workflow or infrastructure changes, and difficult recovery",
  ],
  internalReadOnlyReportCeilings: {
    changeSurface: 5,
    blastRadius: 3,
    reversibility: 2,
    dataSecurity: 4,
    operationalRisk: 4,
    verificationGap: 3,
  },
  notes: [
    "Reading sensitive business data is not equivalent to mutating it.",
    "A bounded fail-soft external read normally scores 1-4 for operational risk.",
    "Diff size never sets the risk band; oversized reviewable diffs separately require a human.",
    "Exceed an archetype ceiling only for a concrete consequence or finding, and explain that evidence.",
  ],
} as const;

export function detectRiskArchetypes(files: readonly PullRequestFile[]): readonly string[] {
  const paths = files.map((file) => file.filename);
  const archetypes: string[] = [];
  if (paths.length > 0 && paths.every(isDocumentationPath)) archetypes.push("documentation-only");
  if (
    paths.some((path) =>
      /(^|\/)(?:src\/app\/dev|src\/components\/admin\/reports|src\/lib\/[^/]*(?:report|analytics)|src\/lib\/[^/]+\/admin)(\/|\.|$)/iu.test(
        path,
      ),
    )
  ) {
    archetypes.push("internal-report-candidate");
  }
  return archetypes;
}

function isDocumentationPath(path: string): boolean {
  return /(^|\/)(docs?|README|CHANGELOG)(\/|\.|$)/iu.test(path);
}
