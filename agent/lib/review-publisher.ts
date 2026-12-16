import { listPullRequestReviews } from "./github-api";
import { formatNeedsHumanGuidance } from "./blocker-guidance";
import { EVIDENCE_VISIBLE_LENGTH, FINDING_VISIBLE_LENGTH, POLICY_VERSION, RISK_CHECK_NAME, RISK_MARKER_PREFIX } from "./config";
import type { ApprovalDecision } from "./decision";
import { APPROVE_HANDOFF, decisionEmoji } from "./decision-presentation";
import { renderPreviewSection, type PreviewCheckReport } from "./preview-report";
import { inlineComments, type ReviewFocus } from "./review-focus";
import { describeRiskSource, displayedRiskBand, type FinalRisk, type PolicyAssessment } from "./risk-policy";
import { readSlackHandoffReceipt, withSlackHandoffReceipt } from "./slack-handoff";
import type {
  GitHubRequester,
  PullRequestReview,
  PullRequestSnapshot,
  RiskDimensions,
  RiskEvidence,
  RiskFinding,
} from "./types";

export interface PublishRiskInput {
  request: GitHubRequester;
  snapshot: PullRequestSnapshot;
  finalRisk: FinalRisk;
  policy: PolicyAssessment;
  dimensions?: RiskDimensions;
  confidence: number;
  summary: string;
  evidence: readonly RiskEvidence[];
  findings: readonly RiskFinding[];
  decision: ApprovalDecision;
  /** Preview screenshots/video; rendered only when it matches the head SHA. */
  preview?: PreviewCheckReport | null;
  /** Lines a human should look at; posted as inline comments when the PR needs a human. */
  focus?: readonly ReviewFocus[];
}

export interface PublishRiskResult {
  checkRunId: number;
  reviewId: number | null;
  reviewEvent: ReviewEvent;
  reusedReview: boolean;
}

export type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

export async function publishRiskAssessment(input: PublishRiskInput): Promise<PublishRiskResult> {
  const { snapshot } = input;
  const prefix = `/repos/${encodeURIComponent(snapshot.owner)}/${encodeURIComponent(snapshot.repo)}`;
  const sha = snapshot.pullRequest.head.sha;
  const reviewEvent = reviewEventFor(input.decision);
  if (input.decision.disposition !== "approve") {
    await dismissSnapshotAgentApprovals(input.request, snapshot);
  }
  const externalId = riskExternalId(sha);
  const reviewBody = renderReviewBody(input, reviewEvent);
  const checkOutput = renderCheckOutput(input, reviewEvent);
  const existingCheck = snapshot.checkRuns.find(
    (run) => run.external_id === externalId || (run.name === RISK_CHECK_NAME && run.app?.slug === (process.env.ENG_AGENT_BOT_NAME ?? "pr-review-agent")),
  );
  const handoffReceipt = readSlackHandoffReceipt(existingCheck?.output?.text);
  if (handoffReceipt) checkOutput.text = withSlackHandoffReceipt(checkOutput.text, handoffReceipt);

  const checkPayload = {
    name: RISK_CHECK_NAME,
    head_sha: sha,
    status: "completed",
    conclusion: checkConclusionFor(input.decision),
    external_id: externalId,
    details_url: pullRequestUrl(snapshot.owner, snapshot.repo, snapshot.pullRequest.number),
    output: checkOutput,
  };
  const check = existingCheck
    ? await input.request<{ id: number }>("PATCH", `${prefix}/check-runs/${existingCheck.id}`, checkPayload)
    : await input.request<{ id: number }>("POST", `${prefix}/check-runs`, checkPayload);

  const marker = riskMarker(sha, reviewEvent);
  const existingReview = snapshot.reviews.find(
    (review) =>
      review.user?.type === "Bot" &&
      review.state.toUpperCase() !== "DISMISSED" &&
      review.body?.includes(marker),
  );
  if (existingReview) {
    // Same head and verdict: keep the review, but refresh its body so a re-run
    // (for example a new preview check) is visible.
    if (existingReview.body !== reviewBody) {
      await input.request(
        "PUT",
        `${prefix}/pulls/${snapshot.pullRequest.number}/reviews/${existingReview.id}`,
        { body: reviewBody },
      ).catch(() => undefined);
    }
    return {
      checkRunId: check.id,
      reviewId: existingReview.id,
      reviewEvent,
      reusedReview: true,
    };
  }

  const reviewsPath = `${prefix}/pulls/${snapshot.pullRequest.number}/reviews`;
  const { comments } = focusForHuman(input);
  // Inline comments point the human at the lines that matter. GitHub rejects the
  // whole review if one comment does not fit the diff, so fall back to the body alone.
  const review = comments.length
    ? await input.request<{ id: number }>("POST", reviewsPath, { commit_id: sha, event: reviewEvent, body: reviewBody, comments })
        .catch(() => input.request<{ id: number }>("POST", reviewsPath, { commit_id: sha, event: reviewEvent, body: reviewBody }))
    : await input.request<{ id: number }>("POST", reviewsPath, { commit_id: sha, event: reviewEvent, body: reviewBody });
  return { checkRunId: check.id, reviewId: review.id, reviewEvent, reusedReview: false };
}

export async function dismissAgentApprovals(input: {
  request: GitHubRequester;
  owner: string;
  repo: string;
  pullNumber: number;
  currentSha: string;
  includeCurrentSha: boolean;
  /** Reviews already loaded for this PR, to avoid listing them again. */
  reviews?: readonly PullRequestReview[];
}): Promise<{ dismissed: number; failed: readonly number[] }> {
  const prefix = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
  const reviews = input.reviews ?? await listPullRequestReviews(input.request, prefix, input.pullNumber);
  const candidates = reviews.filter(
    (review) =>
      review.user?.type === "Bot" &&
      review.state.toUpperCase() === "APPROVED" &&
      review.body?.includes(RISK_MARKER_PREFIX) &&
      (input.includeCurrentSha || review.commit_id !== input.currentSha),
  );
  const failed: number[] = [];
  let dismissed = 0;
  for (const review of candidates) {
    try {
      await input.request(
        "PUT",
        `${prefix}/pulls/${input.pullNumber}/reviews/${review.id}/dismissals`,
        {
          event: "DISMISS",
          message: `PR Review Agent invalidated this approval because commit or check state changed. Current head: ${input.currentSha}.`,
        },
      );
      dismissed += 1;
    } catch {
      failed.push(review.id);
    }
  }
  return { dismissed, failed };
}

export function riskExternalId(sha: string): string {
  return `pr-review-agent:pr-risk:${POLICY_VERSION}:${sha}`;
}

export function riskMarker(sha: string, event: ReviewEvent): string {
  return `${riskAssessmentMarker(sha)}decision=${event} -->`;
}

export function riskAssessmentMarker(sha: string): string {
  return `${RISK_MARKER_PREFIX} policy=${POLICY_VERSION} sha=${sha} `;
}

export function renderReviewBody(input: PublishRiskInput, event: ReviewEvent): string {
  const { finalRisk, policy } = input;
  const orderedFindings = [...input.findings].sort(
    (left, right) => severityWeight(right.severity) - severityWeight(left.severity),
  );
  const findings = orderedFindings.length
    ? orderedFindings.map(renderFinding).join("\n")
    : "✅ Nothing to fix.";
  const flags = policy.riskFlags.length
    ? policy.riskFlags.map((flag) => clean(flag.reason)).join(" · ")
    : "None";
  const humanOnly = policy.humanReviewRequirements.length
    ? policy.humanReviewRequirements.map((requirement) => clean(requirement.reason)).join(" · ")
    : "None";
  const cleared = policy.clearedSurfaces?.length
    ? policy.clearedSurfaces.map((surface) => `${clean(surface.reason)}: ${clean(surface.explanation)}`).join(" · ")
    : "None";
  const reviewability = policy.reviewability.sufficient
    ? `Sufficient · ${policy.reviewability.reviewableFiles} reviewable files · ${policy.reviewability.reviewableChanges} reviewable changes`
    : `Insufficient · ${policy.reviewability.reasons.map(clean).join(" · ")}`;
  const blockers = input.decision.blockers.length
    ? input.decision.blockers.map((blocker) => clean(blocker)).join(" · ")
    : "None";
  const evidence = input.evidence.length
    ? input.evidence
        .map((item) => `- \`${clean(item.path)}\` — ${compact(item.explanation, EVIDENCE_VISIBLE_LENGTH)}`)
        .join("\n")
    : "- No file-specific evidence supplied.";
  const icon = decisionEmoji(input.decision, finalRisk.band);
  const disposition = event === "APPROVE"
    ? `${icon} **APPROVE**`
    : event === "REQUEST_CHANGES"
      ? `${icon} **REQUEST CHANGES**`
      : `${icon} **NEEDS HUMAN**`;
  const findingCounts = countFindings(orderedFindings);
  const dispositionRationale = renderDispositionRationale(event, input);

  return [
    ...renderStatusTable(input, disposition),
    "",
    ...dispositionRationale,
    ...renderFocus(input),
    "",
    `**Summary:** ${singleLine(input.summary)}`,
    "",
    orderedFindings.length ? `#### Findings · ${findingCountLabel(findingCounts)}` : "#### Findings",
    "",
    findings,
    "",
    ...renderPreviewSection(input.preview, input.snapshot.pullRequest.head.sha),
    "",
    "<details>",
    "<summary>Evidence, policy and gates</summary>",
    "",
    "#### Evidence",
    "",
    evidence,
    "",
    "#### Policy and gates",
    "",
    `- Risk floors: ${flags}`,
    `- Human-only surfaces: ${humanOnly}`,
    `- Assessed as unchanged: ${cleared}`,
    `- Reviewability: ${reviewability}`,
    `- Approval blockers: ${blockers}`,
    `- Commit: \`${input.snapshot.pullRequest.head.sha}\``,
    `- Policy: \`${POLICY_VERSION}\``,
    "",
    "</details>",
    "",
    riskMarker(input.snapshot.pullRequest.head.sha, event),
  ].filter((line, index, lines) => line !== "" || lines[index - 1] !== "").join("\n");
}

/** Focus lines only matter when a human has to act. */
function focusForHuman(input: PublishRiskInput) {
  if (input.decision.disposition === "approve" || !input.focus?.length) return { comments: [], unplaced: [] };
  return inlineComments(input.focus, input.snapshot.files);
}

function renderFocus(input: PublishRiskInput): string[] {
  if (input.decision.disposition === "approve" || !input.focus?.length) return [];
  return [
    "",
    "**Where to look:**",
    ...input.focus.slice(0, 5).map((item) => `- \`${clean(item.path)}:${item.line}\` — ${clean(item.why)}`),
  ];
}

function renderDispositionRationale(event: ReviewEvent, input: PublishRiskInput): string[] {
  if (event === "APPROVE") {
    return [
      `> **Why approved:** ${APPROVE_HANDOFF.why}`,
      `> **Next step:** ${APPROVE_HANDOFF.nextStep}`,
    ];
  }

  if (event === "COMMENT") {
    const guidance = formatNeedsHumanGuidance(input.decision.blockers, input.confidence);
    const lines = [
      `> **Why human review is required:** ${clean(guidance.primary.blockedBy)}`,
    ];
    if (guidance.additional.length > 0) {
      lines.push(
        `> **Also blocking auto-approval:** ${guidance.additional.map((item) => clean(item.blockedBy)).join(" · ")}`,
      );
    }
    lines.push(`> **Next step:** ${clean(guidance.primary.nextStep)}`);
    return lines;
  }

  const blockerSummary = input.decision.blockers.length
    ? input.decision.blockers.map((blocker) => friendlyBlocker(blocker, input.confidence)).join(" · ")
    : APPROVE_HANDOFF.why;
  return [`> **${dispositionHeading(event)}:** ${blockerSummary}`];
}

/**
 * The check is a status light, not a second copy of the review: its title carries
 * the verdict and its body points at the review, which holds the reasoning.
 */
export function renderCheckOutput(input: PublishRiskInput, event: ReviewEvent) {
  const decision = dispositionLabel(event);
  const { owner, repo, pullRequest } = input.snapshot;
  return {
    title: `Risk ${displayedRiskBand(input.finalRisk).toUpperCase()} · ${decision}`,
    summary: `The full assessment is the reviewer's review on the PR: ${pullRequestUrl(owner, repo, pullRequest.number)}`,
    text: `Commit: ${pullRequest.head.sha}. Policy: ${POLICY_VERSION}.`,
  };
}

function pullRequestUrl(owner: string, repo: string, number: number): string {
  return `https://github.com/${owner}/${repo}/pull/${number}`;
}

const BAND_DOT: Record<string, string> = { low: "🟢", medium: "🟡", high: "🔴", unknown: "⚪" };

function bandCell(band: string | null): string {
  const value = band ?? "unknown";
  return `${BAND_DOT[value] ?? "⚪"} ${titleCase(value)}`;
}

/**
 * The verdict table: overall risk, the three reviewed consequences next to it,
 * then disposition and confidence, with one line saying what set the overall band.
 */
function renderStatusTable(input: PublishRiskInput, disposition: string): string[] {
  const finalRisk = input.finalRisk;
  const risk = `**${titleCase(displayedRiskBand(finalRisk))}**`;
  const confidence = `**${(input.confidence * 100).toFixed(0)}%**`;
  const c = finalRisk.consequences;
  if (!c) {
    return [
      "| Risk | Disposition | Confidence |",
      "| :-- | :-- | --: |",
      `| ${risk} | ${disposition} | ${confidence} |`,
    ];
  }
  return [
    "| Risk | Customer | Data/security | Recovery | Disposition | Confidence |",
    "| :-- | :-- | :-- | :-- | :-- | --: |",
    `| ${risk} | ${bandCell(c.customer)} | ${bandCell(c.dataSecurity)} | ${bandCell(c.recovery)} | ${disposition} | ${confidence} |`,
    "",
    `<sub>Risk is the highest of the three, a path rule, or a finding. Set by ${clean(describeRiskSource(finalRisk, input.policy))}.</sub>`,
  ];
}

function renderFinding(finding: RiskFinding): string {
  const location = finding.path
    ? ` — \`${clean(finding.path)}${finding.line ? `:${finding.line}` : ""}\``
    : "";
  const action = finding.severity === "low" ? "optional" : "must fix";
  return `- ${FINDING_ICON[finding.severity]} **${compact(finding.title, 120)}** (${finding.severity}, ${action})${location} — ${compact(finding.body, FINDING_VISIBLE_LENGTH)}`;
}

/** Medium and high findings send the review to REQUEST CHANGES, so they are the ones to fix. */
const FINDING_ICON: Record<RiskFinding["severity"], string> = { high: "🔴", medium: "🟠", low: "⚪" };

async function dismissSnapshotAgentApprovals(
  request: GitHubRequester,
  snapshot: PullRequestSnapshot,
): Promise<void> {
  const prefix = `/repos/${encodeURIComponent(snapshot.owner)}/${encodeURIComponent(snapshot.repo)}`;
  const approvals = snapshot.reviews.filter(
    (review) =>
      review.user?.type === "Bot" &&
      review.state.toUpperCase() === "APPROVED" && review.body?.includes(RISK_MARKER_PREFIX),
  );
  for (const review of approvals) {
    await request(
      "PUT",
      `${prefix}/pulls/${snapshot.pullRequest.number}/reviews/${review.id}/dismissals`,
      {
        event: "DISMISS",
        message: `PR Review Agent invalidated this automated approval because the policy ${POLICY_VERSION} assessment for ${snapshot.pullRequest.head.sha} no longer permits automated approval.`,
      },
    );
  }
}

function severityWeight(severity: RiskFinding["severity"]): number {
  return severity === "high" ? 3 : severity === "medium" ? 2 : 1;
}

function countFindings(findings: readonly RiskFinding[]): Record<RiskFinding["severity"], number> {
  return findings.reduce(
    (counts, finding) => ({ ...counts, [finding.severity]: counts[finding.severity] + 1 }),
    { high: 0, medium: 0, low: 0 },
  );
}

function findingCountLabel(counts: Record<RiskFinding["severity"], number>): string {
  const labels = (["high", "medium", "low"] as const)
    .filter((severity) => counts[severity] > 0)
    .map((severity) => `${counts[severity]} ${severity}`);
  return labels.length > 0 ? `${labels.join(" · ")} finding(s)` : "no material findings";
}

function friendlyBlocker(blocker: string, confidence: number): string {
  if (blocker.includes("unresolved review thread")) {
    return blocker.replace("review thread(s)", "review thread");
  }
  if (blocker.includes("Bugbot finding(s) without a reply")) {
    return blocker.replace("finding(s)", "finding");
  }
  if (blocker === "assessment confidence is below policy") {
    return `confidence ${(confidence * 100).toFixed(0)}% (needs 90%)`;
  }
  if (blocker === "risk is medium, not low") {
    return "risk is MEDIUM (only LOW can auto-approve)";
  }
  if (blocker === "risk is high, not low") {
    return "risk is HIGH (only LOW can auto-approve)";
  }
  if (blocker.startsWith("human-only surface: ")) {
    return `human-only: ${clean(blocker.slice("human-only surface: ".length))}`;
  }
  if (blocker.startsWith("autonomous reviewability limit: ")) {
    return `reviewability limit: ${clean(blocker.slice("autonomous reviewability limit: ".length))}`;
  }
  return clean(blocker);
}

function reviewEventFor(decision: ApprovalDecision): ReviewEvent {
  if (decision.disposition === "approve") return "APPROVE";
  if (decision.disposition === "request_changes") return "REQUEST_CHANGES";
  return "COMMENT";
}

function checkConclusionFor(decision: ApprovalDecision): "success" | "action_required" | "neutral" {
  if (decision.disposition === "approve") return "success";
  if (decision.disposition === "request_changes") return "action_required";
  return "neutral";
}

function dispositionHeading(event: ReviewEvent): string {
  if (event === "APPROVE") return "Why approved";
  if (event === "REQUEST_CHANGES") return "What must change";
  return "Why human review is required";
}

function dispositionLabel(event: ReviewEvent): string {
  if (event === "APPROVE") return "APPROVE";
  if (event === "REQUEST_CHANGES") return "REQUEST CHANGES";
  return "NEEDS HUMAN";
}

function titleCase(value: string): string {
  return `${value.charAt(0).toUpperCase()}${value.slice(1).toLowerCase()}`;
}

/** Shortens over-long text at a sentence or word boundary, never mid-word. */
function compact(value: string, maximum: number): string {
  const text = singleLine(value);
  if (text.length <= maximum) return text;
  const head = text.slice(0, maximum);
  const sentenceEnd = Math.max(head.lastIndexOf(". "), head.lastIndexOf("; "));
  if (sentenceEnd >= maximum / 2) return `${head.slice(0, sentenceEnd)}.`;
  const wordEnd = head.lastIndexOf(" ");
  return `${(wordEnd >= maximum / 2 ? head.slice(0, wordEnd) : head.slice(0, maximum - 1)).trimEnd()}…`;
}

function singleLine(value: string): string {
  return clean(value).replace(/\s+/gu, " ");
}

function clean(value: string): string {
  return value.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;").trim();
}
