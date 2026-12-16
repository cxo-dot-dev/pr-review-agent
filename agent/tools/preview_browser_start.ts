import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { z } from "zod/v4";
import { getVercelOidcToken } from "@vercel/oidc";
import { missingPreviewSettings, previewCheckConfig, runtimePolicy } from "../lib/config";
import { authenticatedGitHubRequester, loadPullRequestSnapshot } from "../lib/github-api";
import {
  BROWSER_PACKAGES, BROWSER_PORT, MAX_ACTIONS, MAX_RUN_MS, WORK_DIR,
  startBrowserCommand, stopBrowserCommand,
  callBrowser, finishPreviewBrowser, previewBrowserState, previewPlanSchema, viewForModel, withImage,
} from "../lib/preview-browser";
import { PREVIEW_BROWSER_SOURCE, PREVIEW_CLIENT_SOURCE } from "../lib/preview-browser-source";
import { previewAccountEmail } from "../lib/app-map";
import { createClerkSignInTicket } from "../lib/clerk-sign-in";
import { findPreviewDeployment } from "../lib/preview-deployment";
import { summarizePreviewReport, type PreviewCheckReport } from "../lib/preview-report";
import { previewScope } from "../lib/preview-scope";
import { prReviewState } from "../lib/pr-review-state";
import { BASE_SANDBOX_NETWORK_POLICY, isVercelLoginWall, previewProtectionHeaders, previewSandboxNetworkPolicy } from "../lib/sandbox-policy";
import { githubSessionTarget } from "../lib/session";

export default defineTool({
  description: [
    "Open the PR's Vercel preview in a headless browser that you drive, and return what the first page shows: a screenshot, its visible text and numbered interactive elements.",
    "Plan first: pass `plan`, the 1-4 flows you will test, written from the diff and get_pr_risk_context.previewCheck.appMap. For each flow say where it lives, what must exist before it can be tested, and how you will create that.",
    "Then call preview_browser_act one action at a time (sign in if asked, do each flow's setup, then click through the changed UI, saving screenshots), and finish with preview_browser_finish.",
    `Limits: ${MAX_ACTIONS} actions and ${MAX_RUN_MS / 60_000} minutes. For a customer-facing change this is the verification: automatic approval needs sign-in and every flow to pass. It never changes the risk.`,
    "Call before submit_pr_risk_decision when get_pr_risk_context.previewCheck.eligible is true.",
  ].join(" "),
  inputSchema: z.object({
    headSha: z.string().regex(/^[a-f0-9]{40}$/u),
    plan: previewPlanSchema.describe("The test plan, before any click: one entry per flow."),
  }),
  approval: never(),
  toModelOutput: viewForModel,
  async execute(input, ctx) {
    const config = previewCheckConfig();
    if (config.mode === "off") return { status: "disabled", reason: "ENG_AGENT_PREVIEW_CHECK is off." };

    const target = githubSessionTarget(ctx);
    if (!runtimePolicy().repositories.includes(target.repository)) {
      return { status: "blocked", reason: `Repository ${target.repository} is not allowlisted.` };
    }
    const request = authenticatedGitHubRequester();
    const snapshot = await loadPullRequestSnapshot(request, target.owner, target.repo, target.pullNumber);
    if (snapshot.pullRequest.head.sha !== input.headSha) {
      return { status: "stale", reason: "The PR head moved; a fresh turn must check the new commit." };
    }

    const save = (report: PreviewCheckReport) => {
      prReviewState.update((current) => ({ ...current, preview: report }));
      return summarizePreviewReport(report);
    };
    const unavailable = (reason: string) => save({ headSha: input.headSha, status: "unavailable", reason, flows: [] });

    const scope = previewScope(snapshot.files);
    if (!scope.eligible) return save({ headSha: input.headSha, status: "skipped", reason: scope.reason, flows: [] });
    const missing = missingPreviewSettings(config);
    if (missing.length) return unavailable(`preview check is not configured (missing ${missing.join(", ")})`);

    const sandbox = await ctx.getSandbox();
    const previous = previewBrowserState.get().active;
    if (previous) {
      if (previous.headSha === input.headSha) {
        return { status: "already_open", reason: "The browser is already open for this commit. Continue with preview_browser_act, or call preview_browser_finish." };
      }
      await finishPreviewBrowser({
        sandbox, active: previous, blobToken: config.blobToken, retentionDays: config.retentionDays,
        summary: { signIn: { status: "skipped" }, flows: [] },
      });
    }

    const preview = await findPreviewDeployment({
      request, owner: target.owner, repo: target.repo, pullNumber: target.pullNumber,
      sha: input.headSha, hostSuffixes: config.hostSuffixes,
    });
    if (!preview) return unavailable("no Vercel preview URL was found for this commit");

    let opened = false;
    try {
      const protection = await previewProtectionHeaders(config.bypassSecret, () => getVercelOidcToken());
      await sandbox.setNetworkPolicy(previewSandboxNetworkPolicy({
        previewHost: preview.host,
        previewHeaders: protection.headers,
        egress: config.egress,
        extraHosts: config.extraHosts,
      }));
      const install = await sandbox.run({
        command: [
          `mkdir -p ${WORK_DIR} && cd ${WORK_DIR}`,
          `if [ ! -f node_modules/.preview-ready ]; then echo '{"private":true}' > package.json && timeout -k 10 240 npm install --no-audit --no-fund --loglevel=error ${BROWSER_PACKAGES.join(" ")} && touch node_modules/.preview-ready; fi`,
        ].join(" && "),
        ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
      });
      if (install.exitCode !== 0) {
        return unavailable(`the browser could not be installed (${(install.stderr || install.stdout).trim().slice(-200)})`);
      }
      const startPath = config.login === "password" ? config.loginPath : "/";
      // Clerk's testing path: a one-time sign-in token skips the form, the code and the new-device check.
      let ticket = "";
      let ticketError = "";
      // Sign in as the account the first planned flow needs; the rest switch with switch_account.
      const account = input.plan[0]?.account ?? "default";
      if (config.login === "password" && config.clerkSecretKey) {
        ticket = await createClerkSignInTicket({ secretKey: config.clerkSecretKey, email: previewAccountEmail(config.loginEmail, account) })
          .catch((error: unknown) => { ticketError = error instanceof Error ? error.message : "unknown error"; return ""; });
      }
      await sandbox.writeTextFile({ path: `${WORK_DIR}/config.json`, content: JSON.stringify({ baseUrl: preview.url, startPath, maxMs: MAX_RUN_MS }) });
      await sandbox.writeTextFile({ path: `${WORK_DIR}/browser.mjs`, content: PREVIEW_BROWSER_SOURCE });
      await sandbox.writeTextFile({ path: `${WORK_DIR}/client.mjs`, content: PREVIEW_CLIENT_SOURCE });
      const start = await sandbox.run({
        command: startBrowserCommand(),
        env: { PREVIEW_LOGIN_EMAIL: config.loginEmail, PREVIEW_LOGIN_PASSWORD: config.loginPassword, PREVIEW_LOGIN_CODE: config.loginCode, PREVIEW_CLERK_TICKET: ticket },
        ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
      });
      let ready: { ok?: boolean; fatal?: string } = {};
      try { ready = JSON.parse(start.stdout.trim()) as typeof ready; } catch { /* reported below */ }
      if (!ready.ok) {
        return unavailable(`the browser failed to start (${(ready.fatal ?? (start.stdout || start.stderr).trim().slice(-200)) || `no output, exit ${start.exitCode}`})${buildTag()}`);
      }

      const active = {
        headSha: input.headSha, owner: target.owner, repo: target.repo, pullNumber: target.pullNumber,
        previewUrl: preview.url, previewSource: preview.source, startedAt: Date.now(), actions: 0,
        plan: input.plan,
      };
      previewBrowserState.update(() => ({ active }));
      opened = true;
      let view = await callBrowser(sandbox, { action: "look", flow: "Sign-in" }, ctx.abortSignal);
      let protectionDetail = protection.detail;
      if (isVercelLoginWall(view)) {
        // Fall back to Trusted Sources (or retry it, if the first token was stale): fetch the OIDC token, re-arm the
        // firewall with it and reload once before giving up.
        const retry = await previewProtectionHeaders("", () => getVercelOidcToken());
        protectionDetail = `${protection.detail}; on a reload it ${retry.detail}`;
        if (retry.method === "trusted_source") {
          await sandbox.setNetworkPolicy(previewSandboxNetworkPolicy({
            previewHost: preview.host, previewHeaders: retry.headers, egress: config.egress, extraHosts: config.extraHosts,
          }));
          view = await callBrowser(sandbox, { action: "goto", path: startPath, flow: "Sign-in" }, ctx.abortSignal);
        }
      }
      if (isVercelLoginWall(view)) {
        // The app never loaded: Vercel's own login page answered instead. Stop here with the cause,
        // rather than letting the model click around a page it cannot get past.
        const reason = `Vercel Deployment Protection blocked the preview: the agent ${protectionDetail}, and Vercel still showed its login page. `
          + (protection.method === "bypass_secret"
            ? "Check that ENG_AGENT_PREVIEW_BYPASS_SECRET on this agent matches the app's Protection Bypass for Automation secret."
            : "Check the app project → Settings → Deployment Protection → Trusted Sources: this agent must be listed with a rule that lets this agent's Production reach the app's Preview, and this agent's OIDC Federation must be on.");
        // Saves the wall's screenshot as sign-in evidence and restores the sandbox's egress.
        const report = await finishPreviewBrowser({
          sandbox, active, blobToken: config.blobToken, retentionDays: config.retentionDays, buildTag: buildTag(),
          summary: { signIn: { status: "failed", detail: `${reason}${buildTag()}` }, flows: [] },
        });
        return { status: "blocked_by_vercel", reason, report, next: "Do not retry. Call submit_pr_risk_decision; the preview report already explains the block." };
      }
      return {
        status: "open",
        previewUrl: preview.url,
        plan: `Your plan: ${input.plan.map((item) => `${item.flow} (setup: ${item.setup})`).join("; ")}. Do each flow's setup before testing it. A flow is unreachable only after you tried to create what it needs.`,
        account: ticket ? account : "default",
        hint: ticket
          ? `The browser opened the sign-in page with a one-time Clerk sign-in token, so it should already be signed in as the ${account} test account. If the page still shows the sign-in form, sign in with preview_browser_act using type + secret ("email", "password", "code"). Then open the changed UI (candidate routes: ${scope.candidateRoutes.join(", ") || "none from the diff"}), and save screenshots with the screenshot action under a named flow.`
          : config.login === "password"
          ? `${ticketError ? `The Clerk sign-in token could not be created (${ticketError}); sign in with the form. ` : ""}This is the sign-in page. Sign in with preview_browser_act using type + secret ("email", "password", "code"); you never see their values. If the first verification-code screen rejects the code, try "Use another method" then "Email code". Use flow "Sign-in" until you are signed in. Then open the changed UI (candidate routes: ${scope.candidateRoutes.join(", ") || "none from the diff"}), and save screenshots with the screenshot action under a named flow.`
          : `Open the changed UI (candidate routes: ${scope.candidateRoutes.join(", ") || "none from the diff"}) and save screenshots with the screenshot action under a named flow.`,
        ...(await withImage(sandbox, view, active)),
      };
    } catch (error) {
      return unavailable(`the preview check failed (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"})${buildTag()}`);
    } finally {
      if (!opened) {
        await Promise.resolve(sandbox.run({ command: `${stopBrowserCommand()}; rm -f ${WORK_DIR}/config.json` })).catch(() => undefined);
        await sandbox.setNetworkPolicy(BASE_SANDBOX_NETWORK_POLICY);
      }
    }
  },
});

/** Which agent build ran the check, so a failure can be matched to a deploy. */
function buildTag(): string {
  const sha = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7);
  return sha ? ` [agent ${sha}]` : "";
}
