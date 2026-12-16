export const POLICY_VERSION = "2026-09-17.1";
export const REVIEW_SUMMARY_MAX_LENGTH = 180;
/** Longest evidence explanation and finding body the published review shows in full. */
export const EVIDENCE_VISIBLE_LENGTH = 320;
export const FINDING_VISIBLE_LENGTH = 360;
export const RISK_CHECK_NAME = "PR Review Agent / risk";
export const RISK_MARKER_PREFIX = "<!-- pr-review-agent:risk";

function csv(name: string, fallback: readonly string[]): readonly string[] {
  const value = process.env[name];
  if (!value) return fallback;
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function checkNames(name: string): readonly string[] {
  const value = process.env[name]?.trim();
  if (!value) return [];
  if (!value.startsWith("[") && !value.startsWith("{")) return csv(name, []);

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${name} must be a valid JSON array of non-empty check names`);
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((item): item is string => typeof item === "string" && item.trim().length > 0)
  ) {
    throw new Error(`${name} must be a JSON array of non-empty check names`);
  }
  return parsed.map((item: string) => item.trim());
}

function minimumConfidence(): number {
  const value = process.env.ENG_AGENT_MIN_CONFIDENCE;
  if (value === undefined) return 0.9;
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new Error("ENG_AGENT_MIN_CONFIDENCE must be a finite number between 0 and 1");
  }
  return parsed;
}

function repositoryReviewerGroups(name: string): Readonly<Record<string, string>> {
  const value = process.env[name]?.trim();
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed)
        .filter((entry): entry is [string, string] => {
          const repository = entry[0].trim();
          return (
            /^[^/\s]+\/[^/\s]+$/u.test(repository) &&
            typeof entry[1] === "string" &&
            /^S[A-Z0-9]+$/u.test(entry[1].trim())
          );
        })
        .map(([repository, groupId]) => [repository.trim().toLowerCase(), groupId.trim()]),
    );
  } catch {
    return {};
  }
}

interface RepositoryPolicy {
  baseBranches: readonly string[];
  requiredSuccessChecks: readonly string[];
  requiredChecks: readonly string[];
  ignoredChecks: readonly string[];
  docsOnlyOptionalChecks: readonly string[];
  allowedNeutralChecks: readonly string[];
  allowedSkippedChecks: readonly string[];
  minimumConfidence: number;
}

function repositoryPolicies(): ReadonlyMap<string, Partial<RepositoryPolicy>> {
  const name = "ENG_AGENT_REPOSITORY_POLICIES";
  const value = process.env[name]?.trim();
  if (!value) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${name} must be a valid JSON object keyed by owner/repository`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${name} must be a JSON object keyed by owner/repository`);
  }

  const policies = new Map<string, Partial<RepositoryPolicy>>();
  for (const [repository, candidate] of Object.entries(parsed)) {
    const normalized = repository.trim().toLowerCase();
    if (!/^[^/\s]+\/[^/\s]+$/u.test(normalized) || policies.has(normalized)) {
      throw new Error(`${name} contains an invalid or duplicate repository: ${repository}`);
    }
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error(`${name}[${repository}] must be a policy object`);
    }
    const policy: Partial<RepositoryPolicy> = {};
    for (const [key, setting] of Object.entries(candidate)) {
      if (key === "minimumConfidence") {
        if (typeof setting !== "number" || !Number.isFinite(setting) || setting < 0 || setting > 1) {
          throw new Error(`${name}[${repository}].${key} must be a finite number between 0 and 1`);
        }
        policy.minimumConfidence = setting;
      } else if (
        key === "baseBranches" || key === "requiredSuccessChecks" || key === "requiredChecks" ||
        key === "ignoredChecks" || key === "docsOnlyOptionalChecks" ||
        key === "allowedNeutralChecks" || key === "allowedSkippedChecks"
      ) {
        if (!Array.isArray(setting) || !setting.every(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        )) {
          throw new Error(`${name}[${repository}].${key} must be an array of non-empty strings`);
        }
        policy[key] = setting.map((item: string) => item.trim());
      } else {
        throw new Error(`${name}[${repository}] contains an unknown policy setting: ${key}`);
      }
    }
    policies.set(normalized, policy);
  }
  return policies;
}

export function runtimePolicy(repository?: string) {
  const policies = repositoryPolicies();
  const globalPolicy = {
    repositories: csv("ENG_AGENT_REPOSITORIES", []),
    baseBranches: csv("ENG_AGENT_BASE_BRANCHES", ["main"]),
    requiredSuccessChecks: checkNames("ENG_AGENT_REQUIRED_CHECKS"),
    // Must report on the head commit before review. Any accepted conclusion is
    // fine: a review bot reports "neutral" when it found issues, and its threads
    // are gated separately.
    requiredChecks: checkNames("ENG_AGENT_REQUIRED_PRESENT_CHECKS"),
    // Never waited on, such as your own merge-gate status.
    ignoredChecks: checkNames("ENG_AGENT_IGNORED_CHECKS"),
    // Not required when a PR only changes documentation, such as a preview deploy.
    docsOnlyOptionalChecks: checkNames("ENG_AGENT_DOCS_ONLY_OPTIONAL_CHECKS"),
    allowedNeutralChecks: checkNames("ENG_AGENT_ALLOWED_NEUTRAL_CHECKS"),
    allowedSkippedChecks: checkNames("ENG_AGENT_ALLOWED_SKIPPED_CHECKS"),
    minimumConfidence: minimumConfidence(),
  } as const;
  // Overrides customize policy only; the original, case-sensitive allowlist
  // remains the sole activation control.
  if (!repository || !globalPolicy.repositories.includes(repository)) return globalPolicy;
  return { ...globalPolicy, ...policies.get(repository.trim().toLowerCase()) };
}

/**
 * GitHub logins (without "[bot]") of your bug-finding review bot, such as "cursor"
 * for Cursor Bugbot. Each of its threads needs a fix or an answer. Empty disables.
 */
export function bugbotLogins(): readonly string[] {
  return csv("ENG_AGENT_BUGBOT_LOGINS", []).map(normalizeLogin);
}

export function normalizeLogin(login: string): string {
  return login.trim().toLowerCase().replace(/\[bot\]$/u, "");
}

export function githubConnectorUid(): string {
  return process.env.ENG_AGENT_GITHUB_CONNECTOR ?? "github/pr-review-agent";
}

export function slackReviewConfig() {
  return {
    connectorUid: process.env.ENG_AGENT_SLACK_CONNECTOR ?? "slack/pr-review-agent",
    channelId: process.env.ENG_AGENT_SLACK_REVIEW_CHANNEL?.trim() ?? "",
    reviewerGroupId: process.env.ENG_AGENT_SLACK_REVIEWER_GROUP_ID?.trim() ?? "",
    repositoryReviewerGroupIds: repositoryReviewerGroups(
      "ENG_AGENT_SLACK_REPOSITORY_REVIEWER_GROUPS",
    ),
  } as const;
}

export type PreviewCheckMode = "off" | "evidence";

/** Preview check: browse the PR's Vercel preview and attach screenshots + video. */
export function previewCheckConfig() {
  const mode = process.env.ENG_AGENT_PREVIEW_CHECK?.trim() === "evidence" ? "evidence" : "off";
  const login = process.env.ENG_AGENT_PREVIEW_LOGIN?.trim() === "none" ? "none" : "password";
  return {
    mode: mode as PreviewCheckMode,
    hostSuffixes: csv("ENG_AGENT_PREVIEW_HOST_SUFFIXES", [".vercel.app"]),
    egress: process.env.ENG_AGENT_PREVIEW_EGRESS?.trim() === "allowlist" ? "allowlist" as const : "open" as const,
    extraHosts: csv("ENG_AGENT_PREVIEW_EXTRA_HOSTS", []),
    // Not VERCEL_AUTOMATION_BYPASS_SECRET: Vercel sets that on the agent itself (the agent's own
    // bypass), and sending it to the app under review gets the Vercel login page instead of Trusted Sources.
    bypassSecret: process.env.ENG_AGENT_PREVIEW_BYPASS_SECRET?.trim() ?? "",
    login: login as "password" | "none",
    loginPath: process.env.ENG_AGENT_PREVIEW_LOGIN_PATH?.trim() || "/sign-in",
    loginEmail: process.env.ENG_AGENT_PREVIEW_LOGIN_EMAIL?.trim() ?? "",
    loginPassword: process.env.ENG_AGENT_PREVIEW_LOGIN_PASSWORD ?? "",
    loginCode: previewLoginCode(),
    /** Clerk development secret key; when set, the browser signs in with a one-time sign-in token. */
    clerkSecretKey: process.env.ENG_AGENT_PREVIEW_CLERK_SECRET_KEY?.trim() ?? "",
    blobToken: process.env.BLOB_READ_WRITE_TOKEN?.trim() ?? "",
    retentionDays: Number(process.env.ENG_AGENT_PREVIEW_MEDIA_RETENTION_DAYS ?? "30"),
  } as const;
}

/** Names of required preview settings that are missing; empty when ready. */
export function missingPreviewSettings(config = previewCheckConfig()): string[] {
  const missing: string[] = [];
  if (!config.blobToken) missing.push("BLOB_READ_WRITE_TOKEN");
  if (config.login === "password" && !config.loginEmail) missing.push("ENG_AGENT_PREVIEW_LOGIN_EMAIL");
  if (config.login === "password" && !config.loginPassword && !config.clerkSecretKey) missing.push("ENG_AGENT_PREVIEW_LOGIN_PASSWORD or ENG_AGENT_PREVIEW_CLERK_SECRET_KEY");
  return missing;
}

/** Clerk test mode: "+clerk_test" emails accept the fixed code 424242 when Clerk asks for one. */
function previewLoginCode(): string {
  const explicit = process.env.ENG_AGENT_PREVIEW_LOGIN_CODE?.trim();
  if (explicit) return explicit;
  return /\+clerk_test@/iu.test(process.env.ENG_AGENT_PREVIEW_LOGIN_EMAIL ?? "") ? "424242" : "";
}
