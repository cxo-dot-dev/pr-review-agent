import { spawn, spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { allowedPreviewUrl, findPreviewDeployment, previewUrlFromComment } from "../agent/lib/preview-deployment";
import { buildFlows, previewActionSchema, previewFinishSchema, previewPlanSchema, startBrowserCommand, stopBrowserCommand, viewForModel, type BrowserResult } from "../agent/lib/preview-browser";
import { APP_MAP, PREVIEW_ACCOUNT_CODES, PREVIEW_BLOCKERS, previewAccountEmail, previewPlanningContext, renderAppMap, surfacesForFiles } from "../agent/lib/app-map";
import { previewApprovalBlocker, previewReportForSubmission, renderPreviewSection, type PreviewCheckReport } from "../agent/lib/preview-report";
import { PREVIEW_BROWSER_SOURCE } from "../agent/lib/preview-browser-source";
import { createClerkSignInTicket, isDevelopmentClerkKey } from "../agent/lib/clerk-sign-in";
import { appRouteFor, previewScope } from "../agent/lib/preview-scope";
import { previewCheckConfig } from "../agent/lib/config";
import { BASE_SANDBOX_NETWORK_POLICY, isVercelLoginWall, oidcTokenState, previewProtectionHeaders, previewSandboxNetworkPolicy } from "../agent/lib/sandbox-policy";
import type { GitHubRequester, PullRequestFile } from "../agent/lib/types";

const sha = "a".repeat(40);
const file = (filename: string, status = "modified"): PullRequestFile => ({ filename, status, additions: 1, deletions: 0, changes: 1 });

describe("preview scope", () => {
  it("skips docs, tests and backend-only PRs", () => {
    expect(previewScope([file("docs/changelog.md"), file("src/lib/foo.test.tsx"), file("src/lib/server.ts")]).eligible).toBe(false);
  });

  it("selects UI files and app-router routes", () => {
    const scope = previewScope([
      file("src/app/(signed-in)/(dashboard)/(routes)/(main)/chat/[uuid]/page.tsx"),
      file("src/components/sidebar.tsx"),
      file("src/app/api/chat/route.ts"),
    ]);
    expect(scope.eligible).toBe(true);
    expect(scope.candidateRoutes).toEqual(["/chat/[uuid]"]);
  });

  it("maps app-router files to URL paths", () => {
    expect(appRouteFor("src/app/page.tsx")).toBe("/");
    expect(appRouteFor("src/app/(auth)/(routes)/sign-in/[[...sign-in]]/page.tsx")).toBe("/sign-in/[[...sign-in]]");
    expect(appRouteFor("src/app/settings/mypage.tsx")).toBeNull();
    expect(appRouteFor("src/app/api/x/page.tsx")).toBeNull();
  });
});

describe("preview deployment", () => {
  const suffixes = [".vercel.app"];

  it("accepts only https preview hosts with the configured suffix", () => {
    expect(allowedPreviewUrl("https://my-app-git-x-myteam.vercel.app/", suffixes)?.host).toBe("my-app-git-x-myteam.vercel.app");
    expect(allowedPreviewUrl("http://my-app-git-x-myteam.vercel.app/", suffixes)).toBeNull();
    expect(allowedPreviewUrl("https://evil.example.com/?x=.vercel.app", suffixes)).toBeNull();
    expect(allowedPreviewUrl("https://vercel.com/myteam/my-app/abc", [".vercel.com"])).toBeNull();
  });

  it("prefers the exact-commit deployment status", async () => {
    const request = (async (_method: string, url: string) => {
      if (url.includes("/deployments?")) return [{ id: 7, sha, environment: "Preview", created_at: "2026-11-19" }];
      if (url.includes("/deployments/7/statuses")) return [{ state: "success", environment_url: "https://myteam-abc123-myteam.vercel.app" }];
      throw new Error(`unexpected ${url}`);
    }) as GitHubRequester;
    await expect(findPreviewDeployment({ request, owner: "your-org", repo: "your-repository", pullNumber: 1, sha, hostSuffixes: suffixes }))
      .resolves.toEqual({ url: "https://myteam-abc123-myteam.vercel.app", host: "myteam-abc123-myteam.vercel.app", source: "deployment" });
  });

  it("falls back to Vercel's comment when deployments are not readable", async () => {
    const request = (async (_method: string, url: string) => {
      if (url.includes("/deployments")) throw new Error("HTTP 403");
      return [
        { user: { login: "someone" }, body: "https://my-app-git-fake-myteam.vercel.app" },
        { user: { login: "vercel[bot]" }, body: "| [Preview](https://vercel.com/myteam/x) | https://my-app-git-feature-myteam.vercel.app |" },
      ];
    }) as GitHubRequester;
    const found = await findPreviewDeployment({ request, owner: "your-org", repo: "your-repository", pullNumber: 1, sha, hostSuffixes: suffixes });
    expect(found).toMatchObject({ host: "my-app-git-feature-myteam.vercel.app", source: "bot_comment" });
  });

  it("ignores comment links that are not branch aliases", () => {
    expect(previewUrlFromComment("see https://myteam-abc-myteam.vercel.app", [".vercel.app"])).toBeNull();
  });
});

describe("preview sandbox policy", () => {
  it("injects the bypass header only for the preview host and keeps private networks denied", () => {
    const policy = previewSandboxNetworkPolicy({ previewHost: "p.vercel.app", previewHeaders: { "x-vercel-protection-bypass": "s3cret" }, egress: "allowlist", extraHosts: ["clerk.example.com"] });
    expect(policy).toMatchObject({
      allow: {
        "p.vercel.app": [{ transform: [{ headers: { "x-vercel-protection-bypass": "s3cret" } }] }],
        "clerk.example.com": [],
        "registry.npmjs.org": [],
      },
      subnets: BASE_SANDBOX_NETWORK_POLICY.subnets,
    });
    expect(JSON.stringify((policy as { allow: Record<string, unknown> }).allow["clerk.example.com"])).not.toContain("s3cret");
    expect((policy as { allow: Record<string, unknown> }).allow["*"]).toBeUndefined();
  });

  it("opens public egress only in open mode", () => {
    const policy = previewSandboxNetworkPolicy({ previewHost: "p.vercel.app", previewHeaders: {}, egress: "open", extraHosts: [] });
    expect((policy as { allow: Record<string, unknown> }).allow["*"]).toEqual([]);
  });
});

describe("preview protection header", () => {
  const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
  const now = 1_700_000_000_000;

  it("prefers the bypass secret, then the Trusted Sources OIDC token, then nothing", async () => {
    await expect(previewProtectionHeaders("s3cret", async () => "oidc")).resolves.toMatchObject({ headers: { "x-vercel-protection-bypass": "s3cret" }, method: "bypass_secret" });
    await expect(previewProtectionHeaders("", async () => "oidc")).resolves.toMatchObject({ headers: { "x-vercel-trusted-oidc-idp-token": "oidc" }, method: "trusted_source" });
    const none = await previewProtectionHeaders("", async () => { throw new Error("no token"); });
    expect(none).toMatchObject({ headers: {}, method: "none" });
    expect(none.detail).toContain("no token");
  });

  it("says whether the OIDC token was expired, without exposing it", async () => {
    const live = await previewProtectionHeaders("", async () => jwt(now / 1000 + 600), now);
    expect(live.detail).toContain("token valid for 600s more");
    const stale = await previewProtectionHeaders("", async () => jwt(now / 1000 - 30), now);
    expect(stale.detail).toContain("token expired 30s ago");
    expect(stale.detail).not.toContain(jwt(now / 1000 - 30));
    expect(oidcTokenState("not-a-jwt", now)).toBe("token is not a readable JWT");
  });

  it("recognises Vercel's login wall and not the app", () => {
    expect(isVercelLoginWall({ path: "https://vercel.com/login", title: "Login – Vercel" })).toBe(true);
    expect(isVercelLoginWall({ path: "/sign-in", title: "", text: "Log in to Vercel\nContinue with GitHub" })).toBe(true);
    expect(isVercelLoginWall({ path: "/sign-in", title: "MyApp", text: "Sign in to MyApp" })).toBe(false);
    expect(isVercelLoginWall({ path: "https://accounts.example.com/sign-in", title: "Sign in" })).toBe(false);
    expect(isVercelLoginWall({ path: "/docs", text: "Deployed on Vercel" })).toBe(false);
  });
});

describe("preview login code", () => {
  it("uses Clerk's fixed test code only for +clerk_test emails unless set explicitly", () => {
    const saved = { ...process.env };
    try {
      process.env.ENG_AGENT_PREVIEW_LOGIN_EMAIL = "qa+clerk_test@example.com";
      delete process.env.ENG_AGENT_PREVIEW_LOGIN_CODE;
      expect(previewCheckConfig().loginCode).toBe("424242");
      process.env.ENG_AGENT_PREVIEW_LOGIN_EMAIL = "qa@example.com";
      expect(previewCheckConfig().loginCode).toBe("");
      process.env.ENG_AGENT_PREVIEW_LOGIN_CODE = "111111";
      expect(previewCheckConfig().loginCode).toBe("111111");
    } finally {
      process.env = saved;
    }
  });
});

describe("preview bypass secret", () => {
  it("ignores Vercel's own VERCEL_AUTOMATION_BYPASS_SECRET, which belongs to the agent", () => {
    const saved = { ...process.env };
    try {
      process.env.VERCEL_AUTOMATION_BYPASS_SECRET = "agent-own-secret";
      delete process.env.ENG_AGENT_PREVIEW_BYPASS_SECRET;
      expect(previewCheckConfig().bypassSecret).toBe("");
      process.env.ENG_AGENT_PREVIEW_BYPASS_SECRET = "my-app-secret";
      expect(previewCheckConfig().bypassSecret).toBe("my-app-secret");
    } finally {
      process.env = saved;
    }
  });
});

describe("preview report for submission", () => {
  const sha = "b".repeat(40);
  it("says the check was not run when the PR qualified but nothing was captured for this head", () => {
    expect(previewReportForSubmission({ report: null, headSha: sha, eligible: true })).toMatchObject({ status: "unavailable", reason: expect.stringContaining("did not run") });
    expect(previewReportForSubmission({ report: { headSha: "c".repeat(40), status: "captured", flows: [] }, headSha: sha, eligible: true })?.status).toBe("unavailable");
  });
  it("keeps the captured report and stays silent for PRs that do not qualify", () => {
    const report: PreviewCheckReport = { headSha: sha, status: "captured", flows: [] };
    expect(previewReportForSubmission({ report, headSha: sha, eligible: true })).toBe(report);
    expect(previewReportForSubmission({ report: null, headSha: sha, eligible: false })).toBeNull();
  });
});

describe("preview report", () => {
  const report: PreviewCheckReport = {
    headSha: sha,
    status: "captured",
    previewUrl: "https://p.vercel.app",
    login: { status: "signed_in" },
    video: { gifUrl: "https://blob/rec.gif", mp4Url: "https://blob/rec.mp4" },
    flows: [{
      name: "New chat | sidebar", path: "/chat", why: "sidebar.tsx", status: "failed", error: "locator.click: Timeout",
      shots: [{ caption: "Sidebar", viewport: "desktop", url: "https://blob/1.png" }, { caption: "Sidebar", viewport: "mobile", url: "https://blob/2.png" }],
      consoleErrors: ["TypeError: x is undefined"], failedRequests: [],
    }],
  };

  it("renders screenshots, the GIF linked to the MP4 and errors", () => {
    const body = renderPreviewSection(report, sha).join("\n");
    expect(body).toContain("#### Preview check");
    expect(body).toContain("0/1 flow(s) completed");
    expect(body).toContain('<a href="https://blob/rec.mp4"><img src="https://blob/rec.gif"');
    expect(body).toContain('<img src="https://blob/2.png" alt="Sidebar" width="160">');
    expect(body).toContain("New chat \\| sidebar");
    expect(body).toContain("TypeError: x is undefined");
    expect(body).toContain("Automatic approval needs every flow to pass.");
  });

  it("blocks automatic approval until a customer-facing change is seen working", () => {
    const passed: PreviewCheckReport = { ...report, flows: [{ ...report.flows[0]!, status: "passed" }] };
    expect(previewApprovalBlocker(passed, sha, true)).toBeNull();
    expect(renderPreviewSection(passed, sha).join("\n")).toContain("1/1 flow(s) completed on the [preview](https://p.vercel.app) at `aaaaaaa`. Verified.");
    expect(previewApprovalBlocker(report, sha, true)).toBe("preview flow failed: New chat | sidebar");
    expect(previewApprovalBlocker({ ...passed, login: { status: "failed" } }, sha, true)).toContain("sign-in failed");
    expect(previewApprovalBlocker({ headSha: sha, status: "unavailable", reason: "no preview URL", flows: [] }, sha, true))
      .toBe("preview check could not run (no preview URL)");
    expect(previewApprovalBlocker(null, sha, true)).toBe("preview check did not verify this commit");
    // No UI to verify, or the check was skipped: nothing to wait for.
    expect(previewApprovalBlocker(report, sha, false)).toBeNull();
    expect(previewApprovalBlocker({ headSha: sha, status: "skipped", flows: [] }, sha, true)).toBeNull();
  });

  it("is omitted for another commit or a skipped check", () => {
    expect(renderPreviewSection(report, "b".repeat(40))).toEqual([]);
    expect(renderPreviewSection({ headSha: sha, status: "skipped", flows: [] }, sha)).toEqual([]);
    expect(renderPreviewSection({ headSha: sha, status: "unavailable", reason: "no Vercel preview URL was found", flows: [] }, sha).join("\n"))
      .toContain("Not run: no Vercel preview URL was found");
  });

  it("shows the sign-in page screenshot when sign-in failed", () => {
    const text = renderPreviewSection({
      headSha: sha, status: "captured", flows: [],
      login: { status: "failed", detail: "Timeout (buttons on page: Request access)", shotUrl: "https://blob.example/login-failed.png" },
    }, sha).join("\n");
    expect(text).toContain("**Sign-in failed:** Timeout (buttons on page: Request access)");
    expect(text).toContain('<img src="https://blob.example/login-failed.png" alt="Sign-in page when sign-in failed"');
  });
});

describe("preview browser actions", () => {
  it("accepts same-origin paths and one of text or secret", () => {
    expect(previewActionSchema.safeParse({ action: "goto", path: "//evil.com" }).success).toBe(false);
    expect(previewActionSchema.safeParse({ action: "goto", path: "https://evil.com" }).success).toBe(false);
    expect(previewActionSchema.safeParse({ action: "goto", path: "/chat" }).success).toBe(true);
    expect(previewActionSchema.safeParse({ action: "type", ref: 2, secret: "password", submit: true }).success).toBe(true);
    expect(previewActionSchema.safeParse({ action: "type", ref: 2, text: "x", secret: "password" }).success).toBe(false);
    expect(previewActionSchema.safeParse({ action: "type", ref: 2 }).success).toBe(false);
    expect(previewActionSchema.safeParse({ action: "secret", value: "x" }).success).toBe(false);
    expect(previewActionSchema.safeParse({ action: "click", x: 100, y: 200 }).success).toBe(true);
    expect(previewActionSchema.safeParse({ action: "click", x: 100 }).success).toBe(false);
  });

  it("shows the model the page as text plus the viewport image", () => {
    const output = viewForModel({
      ok: true, path: "/sign-in", text: "Sign in", actionsLeft: 40, secondsLeft: 600, imageBase64: "AAAA",
      elements: [{ ref: 1, role: "input:email", name: "Email address", value: "" }, { ref: 2, role: "button", name: "Continue", disabled: true }],
    });
    expect(output.type).toBe("content");
    const parts = (output as { value: Array<{ type: string; text?: string; mediaType?: string }> }).value;
    expect(parts[0]?.text).toContain('2 button "Continue" [disabled]');
    expect(parts[0]?.text).not.toContain("AAAA");
    expect(parts[1]).toMatchObject({ type: "file", mediaType: "image/jpeg" });
    expect(viewForModel({ status: "not_open" })).toEqual({ type: "json", value: { status: "not_open" } });
  });

  it("groups saved screenshots and browser errors under the flows the model reported", async () => {
    const run: Pick<BrowserResult, "evidence" | "sinks"> = {
      evidence: [
        { flow: "Sign-in", caption: "Code screen", viewport: "desktop", file: "shot-01-desktop.png", path: "/sign-in" },
        { flow: "Panel", caption: "Opened", viewport: "desktop", file: "shot-02-desktop.png", path: "/home" },
        { flow: "Panel", caption: "Opened", viewport: "mobile", file: "shot-02-mobile.png", path: "/home" },
        { flow: "Extra", caption: "Other", viewport: "desktop", file: "shot-03-desktop.png", path: "/x" },
      ],
      sinks: { Panel: { consoleErrors: ["boom"], failedRequests: [] } },
    };
    const flows = await buildFlows(
      { signIn: { status: "signed_in" }, flows: [{ name: "Panel", why: "panel.tsx", status: "passed" }] },
      run,
      async (file) => `https://blob/${file}`,
    );
    expect(flows.map((flow) => flow.name)).toEqual(["Panel", "Extra"]);
    expect(flows[0]).toMatchObject({ path: "/home", why: "panel.tsx", consoleErrors: ["boom"] });
    expect(flows[0]?.shots.map((shot) => shot.viewport)).toEqual(["desktop", "mobile"]);
    const failed = await buildFlows({ signIn: { status: "failed" }, flows: [] }, run, async (file) => file);
    expect(failed.map((flow) => flow.name)).toContain("Sign-in");
  });
});

describe("app map", () => {
  it("gives every surface a route, a way in, what it needs and how to set that up", () => {
    expect(APP_MAP.length).toBeGreaterThan(0);
    expect(new Set(APP_MAP.map((surface) => surface.id)).size).toBe(APP_MAP.length);
    for (const surface of APP_MAP) {
      expect(surface.routes.length, surface.id).toBeGreaterThan(0);
      for (const route of surface.routes) expect(route, surface.id).toMatch(/^\/[^\s]*$/u);
      for (const field of [surface.reach, surface.needs, surface.setup]) expect(field.length, surface.id).toBeGreaterThan(5);
      expect(surface.code.length, surface.id).toBeGreaterThan(0);
    }
    // Short enough to hand over whole on every UI review.
    expect(renderAppMap().length).toBeLessThan(12_000);
  });

  it("points changed files at the surfaces they belong to", () => {
    const names = (paths: string[]) => surfacesForFiles(paths).map((surface) => surface.id);
    expect(names(["src/components/projects/CreateProject.tsx"])).toEqual(["projects"]);
    expect(names(["src/lib/unrelated.ts"])).toEqual([]);
    const context = previewPlanningContext(["src/components/ui/button.tsx", "src/app/settings/page.tsx"]);
    expect(context.likelySurfaces).toEqual(["Settings"]);
    expect(context.sharedUi).toContain("Shared components changed");
    expect(context.appMap).toContain("## Projects");
  });
});

describe("preview test accounts", () => {
  it("derives each account's email from the configured QA login", () => {
    const base = "pr-review-agent+clerk_test@example.com";
    expect(previewAccountEmail(base, "default")).toBe(base);
    expect(previewAccountEmail(base, "free")).toBe("pr-review-agent-free+clerk_test@example.com");
    expect(previewAccountEmail(base, "team_admin")).toBe("pr-review-agent-admin+clerk_test@example.com");
    expect(previewAccountEmail(base, "team_member")).toBe("pr-review-agent-member+clerk_test@example.com");
    expect(previewAccountEmail("qa@example.com", "free")).toBe("qa-free@example.com");
  });

  it("lists the accounts in the map and lets a flow or a step name one", () => {
    const text = renderAppMap();
    for (const code of PREVIEW_ACCOUNT_CODES) expect(text).toContain("- " + code + ": ");
    // An account that looks free when it should not means the preview's database predates the seed.
    expect(text).toContain("blocker unseeded_preview");
    expect(PREVIEW_BLOCKERS.unseeded_preview).toContain("reseed");
    expect(previewActionSchema.safeParse({ action: "switch_account", account: "team_member" }).success).toBe(true);
    expect(previewActionSchema.safeParse({ action: "switch_account", account: "someone@example.com" }).success).toBe(false);
    // The model can never hand the browser a sign-in token itself.
    expect(previewActionSchema.safeParse({ action: "sign_in_as", ticket: "x".repeat(20) }).success).toBe(false);
    const item = { flow: "Upgrade prompt", route: "/projects", why: "PlanPromptAction.tsx", needs: "an account with no plan", setup: "none" };
    expect(previewPlanSchema.safeParse([{ ...item, account: "free" }]).success).toBe(true);
    expect(previewPlanSchema.safeParse([{ ...item, account: "enterprise" }]).success).toBe(false);
  });
});

describe("preview test plan", () => {
  const item = { flow: "Editor toolbar", route: "/documents/{id}", why: "EditorToolbar.tsx", needs: "a document with text", setup: "create a document, then select text" };

  it("needs at least one flow, each with what it needs and how to set it up", () => {
    expect(previewPlanSchema.safeParse([item]).success).toBe(true);
    expect(previewPlanSchema.safeParse([]).success).toBe(false);
    expect(previewPlanSchema.safeParse([{ ...item, setup: "" }]).success).toBe(false);
    expect(previewPlanSchema.safeParse([{ flow: "Editor toolbar", route: "/chat", why: "x" }]).success).toBe(false);
    expect(previewPlanSchema.safeParse([item, item, item, item, item]).success).toBe(false);
  });

  it("accepts unreachable only with what was tried and a real blocker", () => {
    const finish = (flow: Record<string, unknown>) => previewFinishSchema.safeParse({ signIn: { status: "signed_in" }, flows: [{ name: "Editor toolbar", why: "x", ...flow }] });
    expect(finish({ status: "passed" }).success).toBe(true);
    expect(finish({ status: "failed", note: "The menu never opened." }).success).toBe(true);
    expect(finish({ status: "unreachable" }).success).toBe(false);
    expect(finish({ status: "unreachable", blocker: "second_user" }).success).toBe(false);
    expect(finish({ status: "unreachable", tried: "Created a test document and selected text." }).success).toBe(false);
    // Missing data is not on the list: the reviewer has to create it.
    expect(finish({ status: "unreachable", blocker: "no_document", tried: "The account has no documents to open." }).success).toBe(false);
    expect(Object.keys(PREVIEW_BLOCKERS)).not.toContain("missing_data");
    expect(finish({ status: "unreachable", blocker: "second_user", tried: "Created a document and a comment; mentioning needs a teammate." }).success).toBe(true);
    expect(finish({ status: "unreachable", blocker: "unseeded_preview", tried: "Signed in as default; the sidebar shows \"Used 0 of 3 free chats\"." }).success).toBe(true);
  });

  it("counts a planned flow the reviewer never reported as failed, never as verified", async () => {
    const run: Pick<BrowserResult, "evidence" | "sinks"> = { evidence: [], sinks: {} };
    const plan = [item, { ...item, flow: "Export menu" }];
    const flows = await buildFlows(
      { signIn: { status: "signed_in" }, flows: [{ name: "Editor toolbar", why: "EditorToolbar.tsx", status: "passed" }] },
      run, async (file) => file, plan,
    );
    expect(flows.map((flow) => [flow.name, flow.status])).toEqual([["Editor toolbar", "passed"], ["Export menu", "failed"]]);
    expect(flows[1]).toMatchObject({ path: item.route, error: "Planned, but the reviewer did not report how it went." });
    // Sign-in never worked: the plan could not start, which is the preview's fault.
    const blocked = await buildFlows({ signIn: { status: "failed" }, flows: [] }, run, async (file) => file, plan);
    expect(blocked.map((flow) => [flow.status, flow.blocker])).toEqual([["unreachable", "preview_environment"], ["unreachable", "preview_environment"]]);
  });

  it("shows an unreachable flow as needing a human, with the blocker and what was tried, and keeps it out of approval", () => {
    const report: PreviewCheckReport = {
      headSha: sha, status: "captured", login: { status: "signed_in" }, plan: [item],
      flows: [
        { name: "Editor toolbar", path: "/chat/x", why: "EditorToolbar.tsx", status: "passed", shots: [], consoleErrors: [], failedRequests: [] },
        {
          name: "Mention a teammate", path: "/chat/x", why: "use-comment-mentions.tsx", status: "unreachable", blocker: "second_user",
          tried: "Created a document and a comment; the mention list was empty.", shots: [], consoleErrors: [], failedRequests: [],
        },
      ],
    };
    const body = renderPreviewSection(report, sha).join("\n");
    expect(body).toContain("1/2 flow(s) completed");
    expect(body).toContain("**🚧 Mention a teammate**");
    expect(body).toContain("**Needs a human:** this flow needs a person the team test accounts cannot stand in for. Tried: Created a document and a comment; the mention list was empty.");
    expect(body).toContain("<details><summary>Test plan</summary>");
    expect(body).toContain("needs: a document with text · setup: create a document, then select text");
    expect(previewApprovalBlocker(report, sha, true)).toBe("preview flow needs a human to verify: Mention a teammate (needs a person the team test accounts cannot stand in for)");
  });
});

describe("clerk sign-in token", () => {
  it("looks up the QA user and asks Clerk for a short-lived sign-in token", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const body = url.includes("/users?") ? [{ id: "user_1" }] : { token: "tok_abc" };
      return { ok: true, status: 200, json: async () => body, text: async () => "" };
    };
    await expect(createClerkSignInTicket({ secretKey: "sk_test_abc123", email: "qa+clerk_test@example.com", fetchImpl })).resolves.toBe("tok_abc");
    expect(calls[0]?.url).toBe("https://api.clerk.com/v1/users?email_address=qa%2Bclerk_test%40example.com&limit=2");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ user_id: "user_1", expires_in_seconds: 300 });
  });

  it("refuses a production key and an ambiguous user", async () => {
    expect(isDevelopmentClerkKey("sk_live_abc")).toBe(false);
    await expect(createClerkSignInTicket({ secretKey: "sk_live_abc", email: "x@example.com" })).rejects.toThrow("development key");
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => [{ id: "a" }, { id: "b" }], text: async () => "" });
    await expect(createClerkSignInTicket({ secretKey: "sk_test_abc", email: "x@example.com", fetchImpl })).rejects.toThrow("2 users");
  });
});

describe("preview browser launch errors", () => {
  it("reports the Chromium stderr cause instead of the long launch command line", () => {
    const source = PREVIEW_BROWSER_SOURCE.match(/function fatalSummary[\s\S]*?\n\}\n\nfunction short[\s\S]*?\n\}\n/u)?.[0];
    expect(source).toBeTruthy();
    const fatalSummary = new Function(`${source}; return fatalSummary;`)() as (message: string) => string;
    const message = [
      "browserType.launch: Target page, context or browser has been closed",
      "Browser logs:",
      "<launching> /tmp/chromium --disable-field-trial-config --disable-background-networking",
      "[pid=418][err] /tmp/chromium: error while loading shared libraries: libnspr4.so: cannot open shared object file",
      "\u001b[2m  - [pid=418][err] /tmp/chromium: error while loading shared libraries: libnspr4.so: cannot open shared object file\u001b[22m",
    ].join("\n");
    expect(fatalSummary(message)).toBe("browserType.launch: /tmp/chromium: error while loading shared libraries: libnspr4.so: cannot open shared object file");
    expect(fatalSummary("plain failure")).toBe("plain failure");
  });

  it("opts @sparticuz/chromium into its bundled Amazon Linux libraries before loading it", () => {
    const optIn = PREVIEW_BROWSER_SOURCE.indexOf('process.env.AWS_LAMBDA_JS_RUNTIME = "nodejs22.x"');
    expect(optIn).toBeGreaterThan(-1);
    expect(optIn).toBeLessThan(PREVIEW_BROWSER_SOURCE.indexOf('require("@sparticuz/chromium")'));
  });
});

// Runs the real sandbox daemon against a local Clerk-like site and drives it
// the way the model does. Needs playwright-core, @sparticuz/chromium and
// ffmpeg-static installed in PREVIEW_PREVIEW_RUNNER_DIR (PREVIEW_CHROMIUM_PATH swaps in
// a local Chromium); skipped in CI.
const runnerDir = process.env.PREVIEW_PREVIEW_RUNNER_DIR;
describe.skipIf(!runnerDir)("preview browser daemon (local browser)", () => {
  it.each([false, true])("is driven step by step through sign-in and a flow, hides the password and code, and records evidence (behind a re-signing TLS proxy: %s)", async (tls) => {
    const certs = await mkdtemp(path.join(tmpdir(), "preview-ca-"));
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      const authed = (req.headers.cookie ?? "").includes("s=1");
      const html = (body: string) => `<!doctype html><body>${body}</body>`;
      if (req.url?.startsWith("/sign-in")) {
        // Like Clerk on a new device: the first code screen never accepts the
        // code; "Use another method" -> "Email code to ..." does.
        res.end(html(`<form id="f1" onsubmit="event.preventDefault();var p=document.getElementById('pw');if(p.style.display==='none'){p.style.display='block'}else{document.getElementById('f1').style.display='none';document.getElementById('c').style.display='block'}"><input name="identifier" type="email" aria-label="Email address"><div id="pw" style="display:none"><input name="password" type="password" aria-label="Password"></div><button class="cl-formButtonPrimary">Continue</button></form><div id="c" style="display:none"><p>Check your email</p><div><input autocomplete="one-time-code" aria-label="First code"></div><a href="#" onclick="document.getElementById('c').style.display='none';document.getElementById('alt').style.display='block'">Use another method</a></div><div id="alt" style="display:none"><button onclick="this.style.display='none';document.getElementById('c2').style.display='block'">Email code to qa+clerk_test@example.com</button><div id="c2" style="display:none"><input autocomplete="one-time-code" aria-label="Email code" onkeydown="if(event.key==='Enter'&&this.value==='424242'){document.cookie='s=1;path=/';location.href='/home'}"></div></div>`));
      } else if (req.url === "/home" && authed) {
        res.end(html(`<h1>Home</h1><button onclick="this.textContent='Opened'">Open panel</button><script>console.error('boom')</script>`));
      } else {
        res.writeHead(302, { location: "/sign-in" }); res.end();
      }
    };
    if (tls) {
      const openssl = (...args: string[]) => expect(spawnSync("openssl", args, { cwd: certs }).status).toBe(0);
      openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=preview-test-proxy-ca");
      openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=127.0.0.1");
      await writeFile(path.join(certs, "ext.cnf"), "subjectAltName=IP:127.0.0.1\n");
      openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "1", "-extfile", "ext.cnf");
    }
    const server = tls
      ? createHttpsServer({ key: await readFile(path.join(certs, "leaf.key")), cert: await readFile(path.join(certs, "leaf.pem")) }, handler)
      : createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const daemonPort = 20000 + Math.floor(Math.random() * 20000);
    const work = await mkdtemp(path.join(tmpdir(), "preview-run-"));
    let daemon: ReturnType<typeof spawn> | undefined;
    try {
      spawnSync("ln", ["-s", path.join(runnerDir!, "node_modules"), path.join(work, "node_modules")]);
      await writeFile(path.join(work, "package.json"), "{}");
      await writeFile(path.join(work, "browser.mjs"), PREVIEW_BROWSER_SOURCE);
      await writeFile(path.join(work, "config.json"), JSON.stringify({ baseUrl: `${tls ? "https" : "http"}://127.0.0.1:${port}`, startPath: "/sign-in", maxMs: 90_000 }));
      const exited = new Promise<number | null>((resolve) => {
        daemon = spawn("node", [path.join(work, "browser.mjs"), work, String(daemonPort)], {
          env: { ...process.env, PREVIEW_LOGIN_EMAIL: "qa+clerk_test@example.com", PREVIEW_LOGIN_PASSWORD: "hunter2-secret", PREVIEW_LOGIN_CODE: "424242",
            PREVIEW_PROXY_CA_PATH: tls ? path.join(certs, "ca.pem") : "/nonexistent" }, stdio: "inherit",
        });
        daemon.on("exit", resolve);
      });
      for (let i = 0; i < 60 && !existsSync(path.join(work, "ready.json")); i += 1) await new Promise((resolve) => setTimeout(resolve, 500));
      expect(JSON.parse(await readFile(path.join(work, "ready.json"), "utf8"))).toEqual({ ok: true });

      const answers: string[] = [];
      const act = async (action: Record<string, unknown>) => {
        const response = await fetch(`http://127.0.0.1:${daemonPort}/`, { method: "POST", body: JSON.stringify(action) });
        const text = await response.text();
        answers.push(text);
        return JSON.parse(text) as { ok: boolean; error?: string; path?: string; text?: string; shot?: string; elements?: Array<{ ref: number; role: string; name: string; value?: string }> };
      };
      const refOf = (view: Awaited<ReturnType<typeof act>>, name: string) => {
        const found = view.elements?.find((element) => element.name === name);
        expect(found, `element "${name}" in ${JSON.stringify(view.elements)}`).toBeTruthy();
        return found!.ref;
      };

      let view = await act({ action: "look", flow: "Sign-in" });
      expect(view.path).toBe("/sign-in");
      expect(view.shot && existsSync(path.join(work, "out", view.shot))).toBe(true);
      view = await act({ action: "type", ref: refOf(view, "Email address"), secret: "email", submit: true });
      view = await act({ action: "type", ref: refOf(view, "Password"), secret: "password", submit: true });
      expect(view.ok).toBe(true);
      view = await act({ action: "type", ref: refOf(view, "First code"), secret: "code", submit: true });
      expect(view.path).toBe("/sign-in");
      expect(view.elements?.find((element) => element.name === "First code")?.value).toBe("[hidden]");
      // Click by position, the way computer use does.
      const link = await act({ action: "look" });
      expect(link.elements?.some((element) => element.name === "Use another method")).toBe(true);
      view = await act({ action: "click", x: 40, y: 89 });
      view = await act({ action: "click", ref: refOf(view, "Email code to qa+clerk_test@example.com") });
      view = await act({ action: "type", ref: refOf(view, "Email code"), secret: "code", submit: true });
      expect(view.path).toBe("/home");
      // Errors land in the flow the model named at the time.
      view = await act({ action: "goto", path: "/home", flow: "Panel" });
      view = await act({ action: "click", ref: refOf(view, "Open panel") });
      expect(view.text).toContain("Opened");
      view = await act({ action: "screenshot", caption: "Opened", mobile: true });
      expect(view.ok).toBe(true);
      view = await act({ action: "click", ref: 99 });
      expect(view.ok).toBe(false);

      const done = await act({ action: "finish" });
      expect(await exited).toBe(0);
      expect(answers.join("\n")).not.toContain("hunter2-secret");
      expect(answers.join("\n")).not.toContain("424242");
      const result = (done as unknown as { result: BrowserResult }).result;
      expect(result.evidence.map((shot) => [shot.flow, shot.viewport, shot.path])).toEqual([["Panel", "desktop", "/home"], ["Panel", "mobile", "/home"]]);
      expect(result.sinks.Panel?.consoleErrors).toEqual(["boom"]);
      expect(result.sinks["Sign-in"]?.consoleErrors).toEqual(["boom"]);
      expect(result.video.gif).toBe("recording.gif");
      expect(result.video.mp4).toBe("recording.mp4");
      // The recording skips the sign-in steps and starts at the "Panel" flow.
      expect(result.video.startsAfterMs).toBeGreaterThan(0);
      expect(existsSync(path.join(work, "out", "shot-01-mobile.png"))).toBe(true);
      expect(JSON.parse(await readFile(path.join(work, "out", "result.json"), "utf8")).evidence).toHaveLength(2);
    } finally {
      daemon?.kill();
      server.close();
    }
  }, 180_000);

  it("signs in with a one-time Clerk sign-in token and never shows it", async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/sign-in" && url.searchParams.get("__clerk_ticket") === "tok_secret_123") {
        res.writeHead(302, { location: "/home", "set-cookie": "s=1; Path=/" }); res.end();
      } else if (url.pathname === "/home" && (req.headers.cookie ?? "").includes("s=1")) {
        res.end("<!doctype html><body><h1>Home</h1></body>");
      } else {
        res.end("<!doctype html><body><input name=identifier></body>");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const daemonPort = 20000 + Math.floor(Math.random() * 20000);
    const work = await mkdtemp(path.join(tmpdir(), "preview-run-"));
    let daemon: ReturnType<typeof spawn> | undefined;
    try {
      spawnSync("ln", ["-s", path.join(runnerDir!, "node_modules"), path.join(work, "node_modules")]);
      await writeFile(path.join(work, "package.json"), "{}");
      await writeFile(path.join(work, "browser.mjs"), PREVIEW_BROWSER_SOURCE);
      await writeFile(path.join(work, "config.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, startPath: "/sign-in", maxMs: 60_000 }));
      daemon = spawn("node", [path.join(work, "browser.mjs"), work, String(daemonPort)], {
        env: { ...process.env, PREVIEW_CLERK_TICKET: "tok_secret_123", PREVIEW_PROXY_CA_PATH: "/nonexistent" }, stdio: "inherit",
      });
      for (let i = 0; i < 60 && !existsSync(path.join(work, "ready.json")); i += 1) await new Promise((resolve) => setTimeout(resolve, 500));
      const response = await fetch(`http://127.0.0.1:${daemonPort}/`, { method: "POST", body: JSON.stringify({ action: "look" }) });
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ ok: true, path: "/home" });
      expect(text).not.toContain("tok_secret_123");
      await fetch(`http://127.0.0.1:${daemonPort}/`, { method: "POST", body: JSON.stringify({ action: "finish" }) });
    } finally {
      daemon?.kill();
      server.close();
    }
  }, 120_000);

  it("starts in the background with the production start command and stops by pid", async () => {
    const server = createServer((_req, res) => res.end("<!doctype html><body><h1>Hi</h1></body>"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const daemonPort = 20000 + Math.floor(Math.random() * 20000);
    const work = await mkdtemp(path.join(tmpdir(), "preview-run-"));
    try {
      spawnSync("ln", ["-s", path.join(runnerDir!, "node_modules"), path.join(work, "node_modules")]);
      await writeFile(path.join(work, "package.json"), "{}");
      await writeFile(path.join(work, "browser.mjs"), PREVIEW_BROWSER_SOURCE);
      await writeFile(path.join(work, "config.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, startPath: "/", maxMs: 60_000 }));
      const start = await new Promise<{ code: number | null; out: string }>((resolve) => {
        let out = "";
        const child = spawn("bash", ["-c", startBrowserCommand(work, daemonPort)], { env: { ...process.env, PREVIEW_PROXY_CA_PATH: "/nonexistent" } });
        child.stdout.on("data", (chunk) => { out += chunk; });
        child.on("exit", (code) => resolve({ code, out }));
      });
      expect(start).toEqual({ code: 0, out: JSON.stringify({ ok: true }) });
      const answer = await (await fetch(`http://127.0.0.1:${daemonPort}/`, { method: "POST", body: JSON.stringify({ action: "look" }) })).json() as { text?: string };
      expect(answer.text).toContain("Hi");
      const stop = spawnSync("bash", ["-c", `${stopBrowserCommand(work)}; echo stopped`], { encoding: "utf8" });
      expect(stop.stdout.trim()).toBe("stopped");
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await expect(fetch(`http://127.0.0.1:${daemonPort}/`, { method: "POST", body: "{}" })).rejects.toThrow();
    } finally {
      server.close();
    }
  }, 120_000);
});
