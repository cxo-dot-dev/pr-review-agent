import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { PREVIEW_ACCOUNTS, previewAccountEmail } from "../lib/app-map";
import { createClerkSignInTicket } from "../lib/clerk-sign-in";
import { previewCheckConfig } from "../lib/config";
import {
  MAX_ACTIONS, MAX_RUN_MS, callBrowser, previewActionSchema, previewBrowserState, viewForModel, withImage,
} from "../lib/preview-browser";

export default defineTool({
  description: [
    "Take one action in the preview browser opened by preview_browser_start and see the result: a screenshot, the page's visible text and its numbered interactive elements.",
    "Name elements by `ref` from the latest description, or click at x/y in the screenshot when an element is not listed. Type the QA sign-in values with `secret`, never as text.",
    "Use `screenshot` (with a caption, optionally mobile) at each state a reviewer should see; only those are attached to the review.",
    "Tag steps with `flow` so screenshots and browser errors are grouped. The preview uses a non-production database: creating or editing test data is fine; never delete account-level data or change billing or team settings.",
    "When a flow needs something that does not exist yet (a record, a project, a second user), create it as the app map says before testing: through the create dialogs or forms in the app.",
  ].join(" "),
  inputSchema: previewActionSchema,
  approval: never(),
  toModelOutput: viewForModel,
  async execute(input, ctx) {
    const active = previewBrowserState.get().active;
    if (!active) return { status: "not_open", reason: "Call preview_browser_start first." };
    if (active.actions >= MAX_ACTIONS || Date.now() - active.startedAt >= MAX_RUN_MS) {
      return { status: "limit_reached", reason: `The preview check is out of actions or time (${MAX_ACTIONS} actions, ${MAX_RUN_MS / 60_000} minutes). Call preview_browser_finish now.` };
    }
    const next = { ...active, actions: active.actions + 1 };
    previewBrowserState.update(() => ({ active: next }));
    const sandbox = await ctx.getSandbox();
    let action: Record<string, unknown> = input;
    if (input.action === "switch_account") {
      // The model names the account; the one-time sign-in token is made here and never shown to it.
      const config = previewCheckConfig();
      if (!config.clerkSecretKey || !config.loginEmail) {
        return { status: "account_unavailable", reason: "Switching accounts needs ENG_AGENT_PREVIEW_CLERK_SECRET_KEY, which is not set. Stay on the current account; a flow that needs another one is unreachable (plan_entitlement or second_user)." };
      }
      try {
        const ticket = await createClerkSignInTicket({ secretKey: config.clerkSecretKey, email: previewAccountEmail(config.loginEmail, input.account) });
        action = { action: "sign_in_as", ticket, label: input.account, ...(input.flow ? { flow: input.flow } : {}) };
      } catch (error) {
        return { status: "account_unavailable", reason: `Could not sign in as ${input.account} (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}). ${PREVIEW_ACCOUNTS[input.account].is}` };
      }
    }
    const view = await callBrowser(sandbox, action, ctx.abortSignal);
    if (view.unreachable || view.finished) {
      return { status: "browser_stopped", reason: `The browser is no longer running (${view.error ?? "it stopped at its time limit"}). Call preview_browser_finish.` };
    }
    const output = await withImage(sandbox, view, next);
    if (output.actionsLeft <= 5 && previewCheckConfig().mode !== "off") {
      output.hint = "Few actions left: save the screenshots you still need, then call preview_browser_finish.";
    }
    return output;
  },
});
