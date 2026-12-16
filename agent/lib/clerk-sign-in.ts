/**
 * One-time Clerk sign-in tokens for the preview check. This is Clerk's own
 * way to sign a test user in without the form: the browser opens the sign-in
 * page with ?__clerk_ticket=<token> and Clerk signs it in, skipping the
 * password, verification code and new-device checks.
 *
 * The secret key stays on the server. The browser gets only the token, which
 * works once and expires in a few minutes.
 */
const CLERK_API = "https://api.clerk.com/v1";
const TOKEN_TTL_SECONDS = 300;

export type ClerkFetch = (url: string, init: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json" | "text">>;

/** Only a development instance key: a sign-in token from a live key would sign in to production. */
export function isDevelopmentClerkKey(secretKey: string): boolean {
  return /^sk_test_[A-Za-z0-9]+$/u.test(secretKey.trim());
}

export async function createClerkSignInTicket(input: {
  secretKey: string;
  email: string;
  fetchImpl?: ClerkFetch;
}): Promise<string> {
  if (!isDevelopmentClerkKey(input.secretKey)) {
    throw new Error("ENG_AGENT_PREVIEW_CLERK_SECRET_KEY must be a Clerk development key (sk_test_...)");
  }
  const call = input.fetchImpl ?? (fetch as ClerkFetch);
  const headers = { authorization: `Bearer ${input.secretKey.trim()}`, "content-type": "application/json" };
  const users = await call(`${CLERK_API}/users?email_address=${encodeURIComponent(input.email)}&limit=2`, { headers });
  if (!users.ok) throw new Error(`Clerk user lookup failed (HTTP ${users.status})`);
  const list = (await users.json()) as Array<{ id?: string }>;
  if (list.length !== 1 || !list[0]?.id) throw new Error(`Clerk has ${list.length} users with the preview login email`);
  const created = await call(`${CLERK_API}/sign_in_tokens`, {
    method: "POST",
    headers,
    body: JSON.stringify({ user_id: list[0].id, expires_in_seconds: TOKEN_TTL_SECONDS }),
  });
  if (!created.ok) throw new Error(`Clerk sign-in token request failed (HTTP ${created.status})`);
  const { token } = (await created.json()) as { token?: string };
  if (!token) throw new Error("Clerk returned no sign-in token");
  return token;
}
