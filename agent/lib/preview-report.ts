import { PREVIEW_BLOCKERS, type PreviewAccount, type PreviewBlocker } from "./app-map";

export interface PreviewShotReport {
  caption: string;
  viewport: "desktop" | "mobile";
  url: string;
}

export interface PreviewFlowReport {
  name: string;
  path: string;
  why: string;
  /** unreachable: the reviewer tried to set the flow up and a real blocker stopped it. */
  status: "passed" | "failed" | "unreachable";
  error?: string;
  /** Set with status unreachable: what stopped the reviewer, and what it tried first. */
  blocker?: PreviewBlocker;
  tried?: string;
  shots: PreviewShotReport[];
  consoleErrors: string[];
  failedRequests: string[];
}

/** One flow of the test plan the reviewer wrote before opening the browser. */
export interface PreviewPlanItem {
  flow: string;
  route: string;
  why: string;
  needs: string;
  setup: string;
  account?: PreviewAccount | undefined;
}

/**
 * The preview check for one head commit. For a PR with customer-facing UI it is the
 * verification step: automatic approval needs every flow to pass (see previewApprovalBlocker).
 * It never raises risk.
 */
export interface PreviewCheckReport {
  headSha: string;
  status: "captured" | "skipped" | "unavailable";
  reason?: string;
  previewUrl?: string;
  previewSource?: "deployment" | "bot_comment";
  login?: { status: "signed_in" | "failed" | "skipped"; detail?: string; shotUrl?: string };
  flows: PreviewFlowReport[];
  plan?: PreviewPlanItem[];
  video?: { gifUrl?: string; mp4Url?: string; error?: string };
}

const MAX_SHOTS_PER_FLOW = 4;

export function renderPreviewSection(report: PreviewCheckReport | null | undefined, headSha: string): string[] {
  if (!report || report.headSha !== headSha) return [];
  if (report.status === "skipped") return [];
  if (report.status === "unavailable") {
    return ["#### Preview check", "", `⚪ Not run: ${clean(report.reason ?? "the preview could not be checked")}. Automatic approval needs a passing preview check.`];
  }

  const passed = report.flows.filter((flow) => flow.status === "passed").length;
  const icon = report.login?.status === "failed" || passed < report.flows.length ? "🟠" : "🟢";
  const preview = report.previewUrl ? `[preview](${report.previewUrl})` : "preview";
  const lines = [
    "#### Preview check",
    "",
    `${icon} ${passed}/${report.flows.length} flow(s) completed on the ${preview} at \`${headSha.slice(0, 7)}\`.${passed === report.flows.length && report.flows.length > 0 && report.login?.status !== "failed" ? " Verified." : " Automatic approval needs every flow to pass."}`,
  ];
  if (report.login?.status === "failed") {
    lines.push("", `> **Sign-in failed:** ${clean(report.login.detail ?? "unknown error")}`);
    if (report.login.shotUrl) lines.push("", `<img src="${attr(report.login.shotUrl)}" alt="Sign-in page when sign-in failed" width="480">`);
  }

  if (report.video?.gifUrl) {
    const link = report.video.mp4Url ?? report.video.gifUrl;
    lines.push("", `**Recording** (click for the full video)`, "", `<a href="${attr(link)}"><img src="${attr(report.video.gifUrl)}" alt="Recording of the preview flows" width="720"></a>`);
  } else if (report.video?.mp4Url) {
    lines.push("", `**Recording:** [watch the video](${report.video.mp4Url})`);
  } else if (report.video?.error) {
    lines.push("", `_Recording unavailable: ${clean(report.video.error)}_`);
  }

  for (const flow of report.flows) {
    const status = flow.status === "passed" ? "✅" : flow.status === "unreachable" ? "🚧" : "❌";
    lines.push("", `**${status} ${clean(flow.name)}** · \`${clean(flow.path)}\` · ${clean(flow.why)}`);
    if (flow.status === "unreachable") {
      lines.push(`> **Needs a human:** ${flow.blocker ? `this flow needs ${PREVIEW_BLOCKERS[flow.blocker]}` : "the reviewer could not reach this flow"}.${flow.tried ? ` Tried: ${clean(flow.tried)}` : ""}`);
    }
    if (flow.error) lines.push(`> ${clean(flow.error)}`);
    const desktop = flow.shots.filter((shot) => shot.viewport === "desktop").slice(0, MAX_SHOTS_PER_FLOW - 1);
    const mobile = flow.shots.filter((shot) => shot.viewport === "mobile").slice(0, 1);
    const shots = [...desktop, ...mobile];
    if (shots.length) {
      lines.push("", `| ${shots.map((shot) => `${shot.viewport === "mobile" ? "📱 " : ""}${clean(shot.caption)}`).join(" | ")} |`);
      lines.push(`|${shots.map(() => " :-: ").join("|")}|`);
      lines.push(`| ${shots.map((shot) => `<a href="${attr(shot.url)}"><img src="${attr(shot.url)}" alt="${attr(shot.caption)}" width="${shot.viewport === "mobile" ? 160 : 360}"></a>`).join(" | ")} |`);
    }
    const issues = [
      ...flow.consoleErrors.slice(0, 3).map((error) => `Console: ${error}`),
      ...flow.failedRequests.slice(0, 3).map((request) => `Request: ${request}`),
    ];
    if (issues.length) {
      lines.push("", "<details><summary>Browser errors</summary>", "", ...issues.map((issue) => `- \`${clean(issue).replace(/`/gu, "'")}\``), "", "</details>");
    }
  }
  if (report.plan?.length) {
    lines.push(
      "", "<details><summary>Test plan</summary>", "",
      ...report.plan.map((item) => `- **${clean(item.flow)}** · \`${clean(item.route)}\` · ${item.account && item.account !== "default" ? `as ${item.account} · ` : ""}needs: ${clean(item.needs)} · setup: ${clean(item.setup)}`),
      "", "</details>",
    );
  }
  return lines;
}

/**
 * The report to publish for this head. When the PR qualified for a preview
 * check but none was captured, say so instead of leaving the section out.
 */
export function previewReportForSubmission(input: {
  report: PreviewCheckReport | null | undefined;
  headSha: string;
  eligible: boolean;
}): PreviewCheckReport | null {
  if (input.report && input.report.headSha === input.headSha) return input.report;
  if (!input.eligible) return null;
  return {
    headSha: input.headSha,
    status: "unavailable",
    reason: "the reviewer did not run the preview check for this commit",
    flows: [],
  };
}

/**
 * A customer-facing change is approved automatically only after it is seen working:
 * the preview check must have signed in and passed every flow it ran. Returns the
 * approval blocker, or null when the check passed or the PR has no UI to verify.
 * A failed or unrun check asks a human to verify; it never raises risk.
 */
export function previewApprovalBlocker(report: PreviewCheckReport | null | undefined, headSha: string, eligible: boolean): string | null {
  if (!eligible) return null;
  if (!report || report.headSha !== headSha) return "preview check did not verify this commit";
  if (report.status === "skipped") return null;
  if (report.status === "unavailable") return `preview check could not run (${report.reason ?? "unknown reason"})`;
  if (report.login?.status === "failed") return "preview sign-in failed, so the change was not verified";
  if (report.flows.length === 0) return "preview check verified no flow";
  const failed = report.flows.filter((flow) => flow.status === "failed").map((flow) => flow.name);
  const unreachable = report.flows
    .filter((flow) => flow.status === "unreachable")
    .map((flow) => `${flow.name}${flow.blocker ? ` (needs ${PREVIEW_BLOCKERS[flow.blocker]})` : ""}`);
  const reasons = [
    ...(failed.length > 0 ? [`preview flow failed: ${failed.join(", ")}`] : []),
    ...(unreachable.length > 0 ? [`preview flow needs a human to verify: ${unreachable.join(", ")}`] : []),
  ];
  return reasons.length > 0 ? reasons.join("; ") : null;
}

/** Short summary for the model's tool result. */
export function summarizePreviewReport(report: PreviewCheckReport) {
  return {
    status: report.status,
    reason: report.reason,
    previewUrl: report.previewUrl,
    login: report.login,
    video: report.video,
    flows: report.flows.map((flow) => ({
      name: flow.name,
      status: flow.status,
      error: flow.error,
      blocker: flow.blocker,
      screenshots: flow.shots.length,
      consoleErrors: flow.consoleErrors,
      failedRequests: flow.failedRequests,
    })),
  };
}

function clean(value: string): string {
  return value.replace(/\s+/gu, " ").replace(/\|/gu, "\\|").replace(/</gu, "&lt;").trim();
}

function attr(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;").replace(/</gu, "&lt;");
}
