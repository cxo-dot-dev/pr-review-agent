import type { SandboxNetworkPolicy } from "eve/sandbox";

const PRIVATE_SUBNETS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];

/** Default egress for every review session: GitHub and npm only. */
export const BASE_SANDBOX_NETWORK_POLICY = {
  allow: [
    "github.com",
    "api.github.com",
    "*.githubusercontent.com",
    "registry.npmjs.org",
  ],
  subnets: { deny: PRIVATE_SUBNETS },
} satisfies SandboxNetworkPolicy;

/**
 * Egress while the preview browser runs. The Deployment Protection header
 * (bypass secret or Trusted Sources OIDC token) is injected by the sandbox
 * firewall for the preview host only, so it never enters the sandbox process. `open` lets the page load its own
 * third-party scripts (auth, fonts); private networks stay denied either way.
 */
export function previewSandboxNetworkPolicy(input: {
  previewHost: string;
  previewHeaders: Record<string, string>;
  egress: "open" | "allowlist";
  extraHosts: readonly string[];
}): SandboxNetworkPolicy {
  const previewRules = Object.keys(input.previewHeaders).length
    ? [{ transform: [{ headers: { ...input.previewHeaders } }] }]
    : [];
  const allow: Record<string, []> = {};
  for (const host of BASE_SANDBOX_NETWORK_POLICY.allow) allow[host] = [];
  for (const host of input.extraHosts) allow[host] = [];
  if (input.egress === "open") allow["*"] = [];
  return {
    allow: { ...allow, [input.previewHost]: previewRules },
    subnets: { deny: PRIVATE_SUBNETS },
  };
}

export const BYPASS_HEADER = "x-vercel-protection-bypass";
export const TRUSTED_SOURCE_HEADER = "x-vercel-trusted-oidc-idp-token";

/**
 * Header that gets the browser past the app's Deployment Protection.
 * A bypass secret wins when set; otherwise the agent's own Vercel OIDC token,
 * which the app accepts once this agent is one of its Trusted Sources.
 * `detail` says which pass was used and, for OIDC, whether the token looked usable,
 * so a Vercel login wall can be explained without guessing.
 */
export async function previewProtectionHeaders(
  bypassSecret: string,
  getOidcToken: () => Promise<string>,
  now: number = Date.now(),
): Promise<{ headers: Record<string, string>; method: "bypass_secret" | "trusted_source" | "none"; detail: string }> {
  if (bypassSecret) {
    return { headers: { [BYPASS_HEADER]: bypassSecret }, method: "bypass_secret", detail: "sent the automation bypass secret (ENG_AGENT_PREVIEW_BYPASS_SECRET)" };
  }
  let failure = "";
  const token = await getOidcToken().catch((error: unknown) => {
    failure = error instanceof Error ? error.message.slice(0, 120) : "unknown error";
    return "";
  });
  if (token) {
    return { headers: { [TRUSTED_SOURCE_HEADER]: token }, method: "trusted_source", detail: `sent the agent's Vercel OIDC token as a Trusted Source (${oidcTokenState(token, now)})` };
  }
  return {
    headers: {},
    method: "none",
    detail: `sent no pass: ENG_AGENT_PREVIEW_BYPASS_SECRET is not set and no Vercel OIDC token was available${failure ? ` (${failure})` : ""}`,
  };
}

/** Expiry of a Vercel OIDC token, read from its JWT payload without verifying it. Never returns the token. */
export function oidcTokenState(token: string, now: number = Date.now()): string {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown };
    if (typeof payload.exp !== "number") return "token has no expiry";
    const seconds = Math.round(payload.exp - now / 1000);
    return seconds <= 0 ? `token expired ${-seconds}s ago` : `token valid for ${seconds}s more`;
  } catch {
    return "token is not a readable JWT";
  }
}

/**
 * True when the page is Vercel's Deployment Protection wall ("Log in to Vercel")
 * instead of the app: the browser was sent to vercel.com, or the page says so.
 */
export function isVercelLoginWall(view: { path?: string; title?: string; text?: string }): boolean {
  const path = view.path ?? "";
  if (/^https?:\/\/(?:[a-z0-9-]+\.)*vercel\.com(?:[/?#]|$)/iu.test(path)) return true;
  const haystack = `${view.title ?? ""}\n${(view.text ?? "").slice(0, 600)}`;
  return /log in to vercel|vercel authentication|continue with vercel/iu.test(haystack);
}
