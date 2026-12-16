import { defineState } from "eve/context";
import type { SandboxSession } from "eve/sandbox";
import { toolOutput, toolOutputPart } from "eve/tools";
import { z } from "zod/v4";
import { PREVIEW_ACCOUNT_CODES, PREVIEW_BLOCKER_CODES } from "./app-map";
import { blobUploader, contentTypeFor, deleteExpiredPreviewMedia } from "./preview-media";
import { summarizePreviewReport, type PreviewCheckReport, type PreviewFlowReport, type PreviewPlanItem } from "./preview-report";
import { prReviewState } from "./pr-review-state";
import { BASE_SANDBOX_NETWORK_POLICY } from "./sandbox-policy";

export const WORK_DIR = "/tmp/pr-review-preview";
export const BROWSER_PORT = 9417;
/**
 * Stops the browser daemon and its Chromium by the pid file. Never `pkill -f <path>`: the
 * shell running that command has the same path in its own command line, so
 * it kills itself.
 */
export function stopBrowserCommand(workDir = WORK_DIR): string {
  // KILL the whole process group (timeout, node, Chromium): a parent may have
  // left SIGTERM ignored, and an ignored signal is inherited.
  return `if [ -f ${workDir}/browser.pid ]; then kill -KILL -- -$(cat ${workDir}/browser.pid) 2>/dev/null || kill -KILL $(cat ${workDir}/browser.pid) 2>/dev/null; rm -f ${workDir}/browser.pid; fi`;
}

/**
 * Starts the daemon in the background, waits for it to listen, and prints
 * ready.json (or the end of its log). timeout is a backstop: the daemon also
 * stops itself at MAX_RUN_MS.
 */
export function startBrowserCommand(workDir = WORK_DIR, port = BROWSER_PORT): string {
  return [
    `cd ${workDir}`,
    `(${stopBrowserCommand(workDir)}; true)`,
    "rm -f ready.json",
    `($(command -v setsid || true) nohup timeout -k 10 ${MAX_RUN_MS / 1000 + 180} node ${workDir}/browser.mjs ${workDir} ${port} > browser.log 2>&1 < /dev/null & echo $! > browser.pid)`,
    "for i in $(seq 1 90); do [ -s ready.json ] && break; sleep 1; done",
    "cat ready.json 2>/dev/null || tail -c 400 browser.log",
  ].join(" && ");
}
/** Actions the model may take in one preview check, sign-in included. */
export const MAX_ACTIONS = 45;
/** Wall clock for one preview check, from opening the browser. The daemon stops itself at this point too. */
export const MAX_RUN_MS = 12 * 60 * 1000;
// Pinned, and installed outside the PR checkout so PR code never supplies the browser.
export const BROWSER_PACKAGES = ["playwright-core@1.64.1", "@sparticuz/chromium@153.0.0", "ffmpeg-static@5.3.0"];

type Sandbox = Pick<SandboxSession, "run" | "readTextFile" | "readBinaryFile" | "writeTextFile" | "setNetworkPolicy">;

export interface ActivePreviewBrowser {
  headSha: string;
  owner: string;
  repo: string;
  pullNumber: number;
  previewUrl: string;
  previewSource: "deployment" | "bot_comment";
  startedAt: number;
  actions: number;
  /** The test plan the reviewer wrote before the browser opened. */
  plan?: PreviewPlanItem[];
}

export const previewBrowserState = defineState("pr-review-agent.preview-browser.v1", () => ({
  active: null as ActivePreviewBrowser | null,
}));

const pathSchema = z
  .string()
  .trim()
  .regex(/^\/(?!\/)[^\s]*$/u, "Use a same-origin path that starts with a single /, e.g. /chat.")
  .max(300);
const ref = z.number().int().min(1).max(200).describe("Element number from the last page description.");
const flow = z.string().trim().min(1).max(80).optional()
  .describe("Name of the flow this step belongs to, e.g. 'New chat sidebar'. Sticky until you name another; use 'Sign-in' while signing in.");

export const previewActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("look"), flow }).describe("Describe the page again without doing anything."),
  z.object({ action: z.literal("goto"), path: pathSchema, flow }),
  z.object({
    action: z.literal("click"),
    ref: ref.optional(),
    text: z.string().trim().min(1).max(120).optional().describe("Visible text, when the element has no number."),
    x: z.number().int().min(0).max(1440).optional().describe("Pixel position in the screenshot (1440x900), when neither ref nor text fits."),
    y: z.number().int().min(0).max(900).optional(),
    flow,
  }),
  z.object({
    action: z.literal("type"),
    ref: ref.optional().describe("Field to type into; omit to type into the focused field."),
    text: z.string().max(500).optional().describe("Text to type. Never put the sign-in password or code here; use secret."),
    secret: z.enum(["email", "password", "code"]).optional().describe("Type the configured QA sign-in email, password or verification code. You never see the value."),
    submit: z.boolean().optional().describe("Press Enter after typing."),
    clear: z.boolean().optional().describe("Clear the field first (default true when ref is given)."),
    flow,
  }),
  z.object({ action: z.literal("press"), key: z.string().regex(/^[A-Za-z0-9+]{1,30}$/u).describe("e.g. Enter, Escape, Tab, ArrowDown"), flow }),
  z.object({ action: z.literal("scroll"), direction: z.enum(["up", "down"]).optional(), ref: ref.optional().describe("Scroll this element into view instead."), flow }),
  z.object({ action: z.literal("back"), flow }),
  z.object({
    action: z.literal("switch_account"),
    account: z.enum(PREVIEW_ACCOUNT_CODES).describe("The test account to sign in as, from the app map."),
    flow,
  }).describe("Sign out and sign in as another test account (see the app map). Use it when a flow needs another plan or a second user."),
  z.object({ action: z.literal("wait"), seconds: z.number().int().min(1).max(10), flow }),
  z.object({ action: z.literal("switch_tab"), tab: z.number().int().min(1).max(10).describe("1-based tab number."), flow }),
  z.object({
    action: z.literal("screenshot"),
    caption: z.string().trim().min(1).max(80).describe("What a reviewer sees in this shot."),
    mobile: z.boolean().optional().describe("Also capture this page at phone size (390x844)."),
    flow,
  }).describe("Save a full-quality screenshot for the review. Only these, not the page descriptions, are attached."),
]).refine((action) => action.action !== "type" || (action.text === undefined) !== (action.secret === undefined), {
  message: "type needs exactly one of text or secret.",
}).refine((action) => action.action !== "click" || action.ref !== undefined || action.text !== undefined || (action.x !== undefined && action.y !== undefined), {
  message: "click needs ref, text, or both x and y.",
});

export type PreviewAction = z.infer<typeof previewActionSchema>;

export interface BrowserElement {
  ref: number;
  role: string;
  name: string;
  value?: string;
  placeholder?: string;
  disabled?: boolean;
  expanded?: boolean;
  checked?: boolean;
}

/** One answer from the daemon. `shot` names a JPEG of the viewport. */
export interface BrowserView {
  ok: boolean;
  error?: string;
  note?: string;
  path?: string;
  title?: string;
  tabs?: number;
  text?: string;
  elements?: BrowserElement[];
  shot?: string | null;
  elapsedMs?: number;
  unreachable?: boolean;
  finished?: boolean;
}

export interface BrowserEvidence {
  flow: string;
  caption: string;
  viewport: "desktop" | "mobile";
  file: string;
  path: string;
}

export interface BrowserResult {
  fatal?: string;
  reason?: string;
  evidence: BrowserEvidence[];
  sinks: Record<string, { consoleErrors: string[]; failedRequests: string[] }>;
  /** startsAfterMs: the recording was cut to start after sign-in, this many ms into the session. */
  video: { gif?: string; mp4?: string; error?: string; startsAfterMs?: number };
  lastView?: string | null;
  lastPath?: string | null;
}

/** What the tool returns: the daemon's view plus the viewport image for the model. */
export interface ToolView extends Omit<BrowserView, "shot" | "unreachable" | "finished"> {
  actionsLeft: number;
  secondsLeft: number;
  imageBase64?: string;
  hint?: string;
}

let requestCounter = 0;

/** Sends one action to the daemon in the sandbox and returns its answer. */
export async function callBrowser(sandbox: Sandbox, action: Record<string, unknown>, abortSignal?: AbortSignal): Promise<BrowserView> {
  requestCounter += 1;
  const file = `${WORK_DIR}/request-${Date.now()}-${requestCounter}.json`;
  await sandbox.writeTextFile({ path: file, content: JSON.stringify(action) });
  const result = await sandbox.run({
    command: `timeout -k 5 180 node ${WORK_DIR}/client.mjs ${BROWSER_PORT} ${file}; rm -f ${file}`,
    ...(abortSignal ? { abortSignal } : {}),
  });
  try {
    return JSON.parse(result.stdout) as BrowserView;
  } catch {
    return { ok: false, unreachable: true, error: (result.stderr || result.stdout).trim().slice(-200) || "no answer from the browser" };
  }
}

/** Reads the viewport image the daemon named and drops it from the sandbox. */
export async function withImage(sandbox: Sandbox, view: BrowserView, active: ActivePreviewBrowser): Promise<ToolView> {
  const { shot, unreachable: _unreachable, finished: _finished, ...rest } = view;
  let imageBase64: string | undefined;
  if (shot && /^[\w.-]+$/u.test(shot)) {
    const bytes = await Promise.resolve(sandbox.readBinaryFile({ path: `${WORK_DIR}/out/${shot}` })).catch(() => null);
    if (bytes) imageBase64 = Buffer.from(bytes).toString("base64");
    await Promise.resolve(sandbox.run({ command: `rm -f ${WORK_DIR}/out/${shot}` })).catch(() => undefined);
  }
  return {
    ...rest,
    actionsLeft: Math.max(0, MAX_ACTIONS - active.actions),
    secondsLeft: Math.max(0, Math.round((active.startedAt + MAX_RUN_MS - Date.now()) / 1000)),
    ...(imageBase64 ? { imageBase64 } : {}),
  };
}

/** Text for the model, then the viewport image. The image is not kept in the review. */
export function viewForModel(output: unknown) {
  if (!output || typeof output !== "object" || !("actionsLeft" in output)) return toolOutput.json(output ?? null);
  const { imageBase64, elements, ...rest } = output as ToolView;
  const lines = [JSON.stringify(rest)];
  if (elements?.length) {
    lines.push("Elements (ref role \"name\" [state]):");
    for (const element of elements) {
      const state = [
        element.value ? `value="${element.value}"` : "",
        element.placeholder ? `placeholder="${element.placeholder}"` : "",
        element.disabled ? "disabled" : "",
        element.expanded === undefined ? "" : element.expanded ? "expanded" : "collapsed",
        element.checked ? "checked" : "",
      ].filter(Boolean).join(" ");
      lines.push(`${element.ref} ${element.role} "${element.name}"${state ? ` [${state}]` : ""}`);
    }
  }
  const parts = [toolOutputPart.text(lines.join("\n"))];
  if (imageBase64) parts.push(toolOutputPart.file(imageBase64, { mediaType: "image/jpeg", filename: "viewport.jpg" }));
  return toolOutput.content(parts);
}

/**
 * The test plan, written before the browser opens: one entry per flow, with
 * what the flow needs to exist and how the reviewer will create it.
 */
export const previewPlanSchema = z.array(z.object({
  flow: z.string().trim().min(1).max(80).describe("Flow name. Use the same name in `flow` on each step and in preview_browser_finish."),
  route: z.string().trim().min(1).max(200).describe("Where the change lives, from the app map, e.g. /projects/{id}."),
  why: z.string().trim().min(1).max(200).describe("Which changed file(s) or behaviour this flow exercises."),
  needs: z.string().trim().min(1).max(200).describe("What must exist before this can be tested (a project, a record, a text selection), or 'nothing'."),
  setup: z.string().trim().min(1).max(240).describe("How you will create it: a create dialog, sending a message, another account. 'none' only when needs is 'nothing'."),
  account: z.enum(PREVIEW_ACCOUNT_CODES).optional().describe("The test account this flow needs, from the app map. Defaults to default."),
})).min(1).max(4);

export const previewFlowSummarySchema = z.object({
  name: z.string().trim().min(1).max(80).describe("Flow name, as you passed it in `flow` and in the plan."),
  why: z.string().trim().min(1).max(200).describe("Which changed file(s) this flow exercises."),
  status: z.enum(["passed", "failed", "unreachable"]).describe("passed: you saw the changed UI do what the PR says. failed: you reached it and it did not. unreachable: you could not get to it even after trying to create what it needs."),
  note: z.string().trim().max(240).optional().describe("What went wrong, or anything a reviewer should look at."),
  blocker: z.enum(PREVIEW_BLOCKER_CODES).optional().describe("Required for unreachable: the one thing that stopped you. Missing test data is not a blocker; create it."),
  tried: z.string().trim().min(20).max(300).optional().describe("Required for unreachable: what you created or tried to create, and what the page showed."),
}).refine((flow) => flow.status !== "unreachable" || (flow.blocker !== undefined && flow.tried !== undefined), {
  message: "An unreachable flow needs `blocker` and `tried`: say what you tried to create and what stopped you. If you have not tried to set it up yet (a create dialog, another account), do that first.",
});

export const previewFinishSchema = z.object({
  signIn: z.object({
    status: z.enum(["signed_in", "failed", "skipped"]),
    detail: z.string().trim().max(300).optional().describe("When it failed: what the page showed and what you tried."),
  }),
  flows: z.array(previewFlowSummarySchema).max(6).default([]),
});

export type PreviewFinishInput = z.infer<typeof previewFinishSchema>;

/**
 * Stops the browser, uploads the evidence, saves the report for this head and
 * returns the sandbox to its normal network policy. Safe to call when the
 * daemon already stopped itself.
 */
export async function finishPreviewBrowser(input: {
  sandbox: Sandbox;
  active: ActivePreviewBrowser;
  summary: PreviewFinishInput;
  blobToken: string;
  retentionDays: number;
  buildTag?: string;
  abortSignal?: AbortSignal;
}): Promise<ReturnType<typeof summarizePreviewReport>> {
  const { sandbox, active, summary } = input;
  const save = (report: PreviewCheckReport) => {
    prReviewState.update((current) => ({ ...current, preview: report }));
    previewBrowserState.update(() => ({ active: null }));
    return summarizePreviewReport(report);
  };
  try {
    await callBrowser(sandbox, { action: "finish" }, input.abortSignal);
    let raw: string | null = null;
    for (let attempt = 0; attempt < 10 && !raw; attempt += 1) {
      raw = await Promise.resolve(sandbox.readTextFile({ path: `${WORK_DIR}/out/result.json` })).catch(() => null);
      if (!raw) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (!raw) {
      return save({ headSha: active.headSha, status: "unavailable", reason: `the browser stopped without saving its evidence${input.buildTag ?? ""}`, flows: [] });
    }
    const run = JSON.parse(raw) as BrowserResult;
    if (run.fatal) return save({ headSha: active.headSha, status: "unavailable", reason: `the browser failed to start (${run.fatal})${input.buildTag ?? ""}`, flows: [] });

    const uploader = blobUploader({ token: input.blobToken, owner: active.owner, repo: active.repo, pullNumber: active.pullNumber, sha: active.headSha });
    const uploadFile = async (file: string) => {
      const bytes = await Promise.resolve(sandbox.readBinaryFile({ path: `${WORK_DIR}/out/${file}` })).catch(() => null);
      return bytes ? await uploader.upload(file, bytes, contentTypeFor(file)) : null;
    };
    const flows = await buildFlows(summary, run, uploadFile, active.plan);
    const loginShotUrl = summary.signIn.status === "failed" && run.lastView ? await uploadFile(run.lastView) : null;
    const gifUrl = run.video.gif ? await uploadFile(run.video.gif) : null;
    const mp4Url = run.video.mp4 ? await uploadFile(run.video.mp4) : null;
    const report = save({
      headSha: active.headSha,
      status: "captured",
      previewUrl: active.previewUrl,
      previewSource: active.previewSource,
      login: {
        status: summary.signIn.status,
        ...(summary.signIn.detail ? { detail: summary.signIn.detail } : {}),
        ...(loginShotUrl ? { shotUrl: loginShotUrl } : {}),
      },
      flows,
      ...(active.plan?.length ? { plan: active.plan } : {}),
      video: {
        ...(gifUrl ? { gifUrl } : {}),
        ...(mp4Url ? { mp4Url } : {}),
        ...(run.video.error ? { error: run.video.error } : {}),
      },
    });
    await deleteExpiredPreviewMedia(input.blobToken, input.retentionDays).catch(() => 0);
    return report;
  } catch (error) {
    return save({
      headSha: active.headSha,
      status: "unavailable",
      reason: `the preview check failed (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"})`,
      flows: [],
    });
  } finally {
    await Promise.resolve(sandbox.run({ command: `${stopBrowserCommand()}; rm -rf ${WORK_DIR}/out ${WORK_DIR}/config.json ${WORK_DIR}/ready.json ${WORK_DIR}/request-*.json` })).catch(() => undefined);
    // Always return the sandbox to GitHub/npm-only egress.
    await sandbox.setNetworkPolicy(BASE_SANDBOX_NETWORK_POLICY);
  }
}

/**
 * Groups the saved screenshots and browser errors under the flows the model
 * reported. Shots taken under a flow it didn't report still appear, so
 * nothing the browser saw is dropped. Sign-in shots appear only when sign-in failed.
 * A planned flow the model never reported counts as failed: a plan it did not
 * carry out must not read as verified.
 */
export async function buildFlows(
  summary: PreviewFinishInput,
  run: Pick<BrowserResult, "evidence" | "sinks">,
  upload: (file: string) => Promise<string | null>,
  plan: readonly PreviewPlanItem[] = [],
): Promise<PreviewFlowReport[]> {
  const reported = new Map(summary.flows.map((item) => [item.name, item]));
  const planned = new Map(plan.map((item) => [item.flow, item]));
  const names = [...summary.flows.map((item) => item.name)];
  for (const item of plan) {
    if (!names.includes(item.flow)) names.push(item.flow);
  }
  for (const shot of run.evidence) {
    if (!names.includes(shot.flow) && (shot.flow !== "Sign-in" || summary.signIn.status === "failed")) names.push(shot.flow);
  }
  const flows: PreviewFlowReport[] = [];
  for (const name of names) {
    const item = reported.get(name);
    const evidence = run.evidence.filter((shot) => shot.flow === name);
    const shots = [];
    for (const shot of evidence) {
      const url = await upload(shot.file);
      if (url) shots.push({ caption: shot.caption, viewport: shot.viewport, url });
    }
    const sink = run.sinks[name] ?? { consoleErrors: [], failedRequests: [] };
    const unreported = !item && planned.has(name);
    // Sign-in never worked, so no planned flow could start: that is the preview, not the flow.
    const neverStarted = unreported && summary.signIn.status === "failed";
    flows.push({
      name,
      path: evidence[0]?.path ?? planned.get(name)?.route ?? "",
      why: item?.why ?? planned.get(name)?.why ?? "Not summarized by the reviewer.",
      status: item?.status ?? (neverStarted ? "unreachable" : unreported ? "failed" : "passed"),
      ...(item?.note ? { error: item.note } : unreported && !neverStarted ? { error: "Planned, but the reviewer did not report how it went." } : {}),
      ...(neverStarted ? { blocker: "preview_environment" as const } : {}),
      ...(item?.status === "unreachable" && item.blocker ? { blocker: item.blocker } : {}),
      ...(item?.status === "unreachable" && item.tried ? { tried: item.tried } : {}),
      shots,
      consoleErrors: sink.consoleErrors,
      failedRequests: sink.failedRequests,
    });
  }
  return flows;
}
