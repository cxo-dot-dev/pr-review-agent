import type {
  PullRequestFile,
  RiskBand,
  RiskDimensions,
  RiskFinding,
  RiskConsequences,
} from "./types";

export interface PolicyFlag {
  code: string;
  reason: string;
  scoreFloor: number;
  paths: readonly string[];
}

export interface HumanReviewRequirement {
  code: string;
  reason: string;
  paths: readonly string[];
}

export interface ReviewabilityAssessment {
  sufficient: boolean;
  reasons: readonly string[];
  reviewableChanges: number;
  reviewableFiles: number;
}

/** The reviewer's verdict on one flagged surface: does this diff change what the surface protects? */
export interface SurfaceAssessment {
  code: string;
  changesProtection: boolean;
  explanation: string;
}

export interface ClearedSurface {
  code: string;
  reason: string;
  paths: readonly string[];
  explanation: string;
}

export interface PolicyAssessment {
  riskFloor: number;
  /** The floor before any path rule; used when assessed surfaces are cleared. */
  baseRiskFloor?: number;
  /** Surfaces the reviewer assessed as unchanged in what they protect, so their floor and gate were lifted. */
  clearedSurfaces?: readonly ClearedSurface[];
  riskFlags: readonly PolicyFlag[];
  humanReviewRequirements: readonly HumanReviewRequirement[];
  reviewability: ReviewabilityAssessment;
  totalChanges: number;
  changedFiles: number;
}

export interface FinalRiskInput {
  dimensions: RiskDimensions;
  confidence: number;
  findings: readonly RiskFinding[];
  policy: PolicyAssessment;
  minimumConfidence: number;
}

export interface FinalRisk {
  score: number;
  band: RiskBand;
  modelScore: number;
  policyFloor: number;
  confidenceBlocksApproval: boolean;
  promotedForFinding: RiskBand | null;
  consequences?: RiskConsequences;
}

/** Numeric fields are compatibility anchors for old records, not additive scores. */
export function calculateConsequenceRisk(input: Omit<FinalRiskInput,"dimensions"> & { consequences: RiskConsequences; operationFloor?: RiskBand }): FinalRisk {
  const anchors = { low: 0, medium: 25, high: 65 } as const;
  const modelScore = Math.max(...[input.consequences.customer,input.consequences.dataSecurity,input.consequences.recovery].map(b => b === null ? 0 : anchors[b]));
  const highestFinding = highestFindingBand(input.findings);
  const findingFloor = highestFinding ? anchors[highestFinding] : 0;
  const score = Math.max(modelScore, input.policy.riskFloor, findingFloor, anchors[input.operationFloor ?? "low"]);
  return { score, band: riskBand(score), modelScore, policyFloor: input.policy.riskFloor,
    confidenceBlocksApproval: input.confidence < input.minimumConfidence, promotedForFinding: findingFloor ? highestFinding : null,
    consequences: input.consequences };
}

const HIGH_PATH_RULES: readonly [string, RegExp][] = [
  ["database migration", /(^|\/)(migrations?|prisma\/migrations)(\/|\.|$)/iu],
  ["deployment workflow", /^\.github\/workflows\//u],
  ["infrastructure", /(^|\/)(terraform|infrastructure|infra)(\/|\.|$)/iu],
  ["database schema", /(^|\/)(schema\.prisma|database-schema|db-schema)(\/|$)/iu],
  [
    "production billing or identity mutation",
    /(^|\/)(?:api|routes?|handlers?|webhooks?|commands?|actions?)(?:\/|\.)[^/]*(?:stripe|[^/]*-webhooks|billing|payments?|subscriptions?|checkout|identity|accounts?)[^/]*(?:\/|\.|$)|(^|\/)(?:stripe|[^/]*-webhooks|billing|payments?|subscriptions?|identity)[^/]*(?:webhooks?|checkout|cancel|delete|mutation|command)[^/]*(?:\/|\.|$)/iu,
  ],
];

const MEDIUM_PATH_RULES: readonly [string, RegExp][] = [
  [
    "authentication or authorization boundary",
    /(^|\/)[^/]*(?:auth|authentication|authorization|permissions?|access|tenant|rbac|iam|middleware|proxy)[^/]*(?:\/|\.|$)/iu,
  ],
  [
    "sensitive enforcement surface",
    /(^|\/)(authorization|permissions?|access-control|tenant-isolation|encryption|crypto|secrets?)(\/|\.|$)/iu,
  ],
  // Server and API routes, dependencies and background jobs set no floor: when checks pass
  // and data/security is low, the reviewed consequences decide them like any other code.
  ["runtime configuration", /(^|\/)(vercel\.json|next\.config\.[^/]+|middleware\.[^/]+|instrumentation\.[^/]+)$/iu],
];

const HUMAN_ONLY_PATH_RULES: readonly [string, RegExp][] = [
  ...HIGH_PATH_RULES,
  [
    "authentication, authorization, or tenant boundary",
    /(^|\/)[^/]*(?:auth|authentication|authorization|permission|access|tenant|rbac|iam|middleware|proxy)[^/]*(?:\/|\.|$)/iu,
  ],
  [
    "billing, entitlement, or identity mutation",
    /(^|\/)(?:api|routes?|handlers?|webhooks?|commands?|actions?|functions?|jobs?|workers?)(?:\/|\.)[^/]*(?:stripe|[^/]*-webhooks|billing|payments?|subscriptions?|entitlements?|identity|accounts?)[^/]*(?:\/|\.|$)|(^|\/)(?:stripe|[^/]*-webhooks|billing|payments?|subscriptions?|entitlements?|identity)[^/]*(?:webhooks?|checkout|cancel|delete|mutation|command|sync|update)[^/]*(?:\/|\.|$)/iu,
  ],
  ["secrets, encryption, or privacy boundary", /(^|\/)(secrets?|encryption|crypto|privacy)(\/|\.|$)/iu],
  ["backfill or destructive operation", /(^|\/)(?:[^/]*backfill[^/]*|destructive|data-fix|data-migration)(\/|\.|$)/iu],
  ["approval policy or governance", /(^|\/)(?:CODEOWNERS|\.github\/workflows\/merge-gate[^/]*\.ya?ml|scripts\/ci\/merge-gate\.mjs|agent\/(?:instructions\.md|lib\/(?:risk-policy|risk-submission|finding-guards|config|session|decision|check-gate|review-publisher|operation-evidence|operation-kind|operation-triage|pr-review-state|review-evidence-gate)\.ts|skills\/pr-risk-review(?:\/.*)?|tools\/(?:get_pr_risk_context|submit_pr_risk_decision)\.ts))$/iu],
];

const MAX_REVIEWABLE_CHANGES = 10_000;
const MAX_REVIEWABLE_FILES = 75;

export function calculatePolicyAssessment(files: readonly PullRequestFile[]): PolicyAssessment {
  const riskFlags: PolicyFlag[] = [];
  const humanReviewRequirements: HumanReviewRequirement[] = [];
  const totalChanges = files.reduce((sum, file) => sum + file.changes, 0);

  const runtimeFiles = files.filter((file) => !isDocumentationOrTest(file.filename));
  const reviewableFiles = files.filter((file) => !isConstrainedSurface(file.filename));
  const reviewableChanges = reviewableFiles.reduce((sum, file) => sum + file.changes, 0);

  for (const [reason, pattern] of HIGH_PATH_RULES) {
    const paths = runtimeFiles.map((file) => file.filename).filter((path) => pattern.test(path));
    if (paths.length > 0) riskFlags.push({ code: slug(reason), reason, scoreFloor: 70, paths });
  }

  for (const [reason, pattern] of MEDIUM_PATH_RULES) {
    const paths = runtimeFiles.map((file) => file.filename).filter((path) => pattern.test(path));
    if (paths.length > 0) {
      const scoreFloor =
        reason === "sensitive enforcement surface" ||
        reason === "authentication or authorization boundary"
          ? 45
          : 35;
      riskFlags.push({ code: slug(reason), reason, scoreFloor, paths });
    }
  }

  // Rules are ordered most specific first. A broader rule that only matches paths an
  // earlier rule already claimed would repeat the same blocker in different words.
  const claimedPaths = new Set<string>();
  for (const [reason, pattern] of HUMAN_ONLY_PATH_RULES) {
    const paths = runtimeFiles.map((file) => file.filename).filter((path) => pattern.test(path));
    // A hard surface is always listed, even when an assessable rule matched the path first,
    // so clearing that assessment can never lift it.
    if (paths.length > 0 && (paths.some((path) => !claimedPaths.has(path)) || HARD_SURFACE_CODES.has(slug(reason)))) {
      humanReviewRequirements.push({ code: slug(reason), reason, paths });
    }
    for (const path of paths) claimedPaths.add(path);
  }

  const reviewabilityReasons: string[] = [];
  if (reviewableFiles.length > MAX_REVIEWABLE_FILES) {
    reviewabilityReasons.push(
      `${reviewableFiles.length} reviewable files exceeds the ${MAX_REVIEWABLE_FILES}-file autonomous review limit`,
    );
  }
  if (reviewableChanges > MAX_REVIEWABLE_CHANGES) {
    reviewabilityReasons.push(
      `${reviewableChanges} reviewable changes exceeds the ${MAX_REVIEWABLE_CHANGES}-change autonomous review limit`,
    );
  }

  const riskFloor = riskFlags.reduce(
    (score, flag) => Math.max(score, flag.scoreFloor),
    baseFloor(files),
  );
  return {
    riskFloor,
    baseRiskFloor: baseFloor(files),
    riskFlags,
    humanReviewRequirements,
    reviewability: {
      sufficient: reviewabilityReasons.length === 0,
      reasons: reviewabilityReasons,
      reviewableChanges,
      reviewableFiles: reviewableFiles.length,
    },
    totalChanges,
    changedFiles: files.length,
  };
}

export function calculateFinalRisk(input: FinalRiskInput): FinalRisk {
  const modelScore = clampInt(
    input.dimensions.changeSurface +
      input.dimensions.blastRadius +
      input.dimensions.reversibility +
      input.dimensions.dataSecurity +
      input.dimensions.operationalRisk +
      input.dimensions.verificationGap,
    0,
    100,
  );
  const highestFinding = highestFindingBand(input.findings);
  const findingFloor = highestFinding === "high" ? 65 : highestFinding === "medium" ? 25 : 0;
  const score = Math.max(modelScore, input.policy.riskFloor, findingFloor);

  return {
    score,
    band: riskBand(score),
    modelScore,
    policyFloor: input.policy.riskFloor,
    confidenceBlocksApproval: input.confidence < input.minimumConfidence,
    promotedForFinding: findingFloor > 0 ? highestFinding : null,
  };
}

export function riskBand(score: number): RiskBand {
  if (score <= 24) return "low";
  if (score <= 64) return "medium";
  return "high";
}

export function displayedRiskBand(risk: FinalRisk): RiskBand | "unknown" {
  const c = risk.consequences;
  return risk.band !== "high" && c && (c.customer === null || c.dataSecurity === null || c.recovery === null) ? "unknown" : risk.band;
}

const BAND_RANK: Record<RiskBand, number> = { low: 0, medium: 1, high: 2 };

/**
 * Says in plain words what set the final band, so a reader can tell a reviewed
 * consequence from a path rule or a finding. Presentation only; it never changes risk.
 */
export function describeRiskSource(risk: FinalRisk, policy: PolicyAssessment): string {
  const consequences = risk.consequences;
  if (!consequences) return "the legacy numeric assessment";
  if (risk.band === "low") return "no reviewed consequence, path rule or finding raises it";

  const labels: readonly [keyof RiskConsequences, string][] = [
    ["customer", "customer"], ["dataSecurity", "data/security"], ["recovery", "recovery"],
  ];
  const reviewed = labels.filter(([key]) => consequences[key] === risk.band).map(([, label]) => label);
  const rules = policy.riskFlags.filter((flag) => riskBand(flag.scoreFloor) === risk.band).map((flag) => flag.reason);
  const sources: string[] = [];
  if (reviewed.length > 0) sources.push(`the reviewed ${reviewed.join(" and ")} consequence${reviewed.length > 1 ? "s" : ""}`);
  if (rules.length > 0) sources.push(`a path rule (${rules.join(" · ")})`);
  if (risk.promotedForFinding === risk.band) sources.push(`a ${risk.band} finding`);
  if (sources.length === 0) return "a changed global or prototype mutation found in the source";

  const known = labels.map(([key]) => consequences[key]).filter((band): band is RiskBand => band !== null);
  const reviewedBand = known.reduce<RiskBand>((highest, band) => BAND_RANK[band] > BAND_RANK[highest] ? band : highest, "low");
  const note = reviewed.length === 0 && known.length === labels.length
    ? `; the reviewed consequences alone reach ${reviewedBand}`
    : "";
  return `${sources.join(" and ")}${note}`;
}

function baseFloor(files: readonly PullRequestFile[]): number {
  if (files.length === 0) return 25;
  if (files.every((file) => isDocumentation(file.filename))) return 5;
  if (files.every((file) => isConstrainedSurface(file.filename))) return 8;
  return 12;
}

function isDocumentation(path: string): boolean {
  return /(^|\/)(docs?|README|CHANGELOG)(\/|\.|$)/iu.test(path);
}

function isDocumentationOrTest(path: string): boolean {
  return (
    isDocumentation(path) ||
    /(^|\/)(__tests__|tests?|fixtures?|snapshots?)(\/|\.|$)/iu.test(path) ||
    /\.(?:test|spec)\.[^/]+$/iu.test(path)
  );
}

function isConstrainedSurface(path: string): boolean {
  return (
    isDocumentationOrTest(path) ||
    /\.(md|mdx|css|scss|sass|less|txt|svg|snap)$/iu.test(path) ||
    /(^|\/)(locales?|translations?|copy)(\/|\.|$)/iu.test(path)
  );
}

function highestFindingBand(findings: readonly RiskFinding[]): RiskBand | null {
  if (findings.some((finding) => finding.severity === "high")) return "high";
  if (findings.some((finding) => finding.severity === "medium")) return "medium";
  if (findings.some((finding) => finding.severity === "low")) return "low";
  return null;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Path rules that stay hard: their consequences are irreversible or govern this
 * bot's own approval policy, so no assessment can lift them.
 */
const HARD_SURFACE_CODES = new Set([
  "database-migration",
  "infrastructure",
  "database-schema",
  "backfill-or-destructive-operation",
  "approval-policy-or-governance",
]);

/**
 * Every other path rule marks a surface to assess, not an outcome. The reviewer
 * says whether the diff changes what the surface protects (who can access what,
 * billing/identity writes, secrets, runtime or job behavior). Only that assessment
 * applies the floor and the human gate.
 */
export function surfacesToAssess(policy: PolicyAssessment): { code: string; reason: string; question: string; paths: readonly string[] }[] {
  const seen = new Map<string, { code: string; reason: string; question: string; paths: readonly string[] }>();
  for (const item of [...policy.riskFlags, ...policy.humanReviewRequirements]) {
    if (HARD_SURFACE_CODES.has(item.code) || seen.has(item.code)) continue;
    seen.set(item.code, { code: item.code, reason: item.reason, question: SURFACE_QUESTIONS[item.code] ?? DEFAULT_SURFACE_QUESTION, paths: item.paths });
  }
  return [...seen.values()];
}

/** What "changes what the surface protects" means for each surface; changesProtection answers it. */
const DEFAULT_SURFACE_QUESTION = "Does this diff change the behavior this path guards?";
const SURFACE_QUESTIONS: Record<string, string> = {
  "authentication-or-authorization-boundary": "Does it change who can reach a route or do an action?",
  "authentication-authorization-or-tenant-boundary": "Does it change who can reach a route or do an action, or which tenant's data they see?",
  "sensitive-enforcement-surface": "Does it change a permission, tenant, encryption or secret check?",
  "secrets-encryption-or-privacy-boundary": "Does it change how secrets, encryption or private data are handled?",
  "billing-entitlement-or-identity-mutation": "Does it change billing, entitlement, subscription or identity writes?",
  "production-billing-or-identity-mutation": "Does it change billing, entitlement, subscription or identity writes?",
  "runtime-configuration": "Does it change production routing, middleware, headers, build or runtime settings?",
  "deployment-workflow": "Does it change how or where code deploys or releases, which secrets or token permissions a workflow gets, or what a PR needs to merge? Lint, test and other CI-only changes are not a change.",
};

/** Surfaces the reviewer has not answered; submission is refused until each has an answer. */
export function unassessedSurfaces(policy: PolicyAssessment, assessments: readonly SurfaceAssessment[]): string[] {
  const answered = new Set(assessments.filter((item) => item.explanation.trim()).map((item) => item.code));
  return surfacesToAssess(policy).map((surface) => surface.code).filter((code) => !answered.has(code));
}

/**
 * Lifts the floor and human gate of each surface the reviewer assessed as unchanged
 * in what it protects. A surface without an assessment, or assessed as changed,
 * keeps both, so a missing answer never loosens the policy.
 */
export function applySurfaceAssessments(policy: PolicyAssessment, assessments: readonly SurfaceAssessment[]): PolicyAssessment {
  const cleared = new Map<string, string>();
  for (const assessment of assessments) {
    const explanation = assessment.explanation.trim();
    if (!assessment.changesProtection && explanation && !HARD_SURFACE_CODES.has(assessment.code)) {
      cleared.set(assessment.code, explanation);
    }
  }
  const clearedSurfaces = surfacesToAssess(policy)
    .filter((surface) => cleared.has(surface.code))
    .map((surface) => ({ ...surface, explanation: cleared.get(surface.code)! }));
  if (clearedSurfaces.length === 0) return policy;
  const lifted = new Set(clearedSurfaces.map((surface) => surface.code));
  const riskFlags = policy.riskFlags.filter((flag) => !lifted.has(flag.code));
  const humanReviewRequirements = policy.humanReviewRequirements.filter((requirement) => !lifted.has(requirement.code));
  const riskFloor = riskFlags.reduce((score, flag) => Math.max(score, flag.scoreFloor), policy.baseRiskFloor ?? 12);
  return { ...policy, riskFloor, riskFlags, humanReviewRequirements, clearedSurfaces };
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
}
