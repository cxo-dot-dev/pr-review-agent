import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { evaluateCheckGate } from "../lib/check-gate";
import { runtimePolicy } from "../lib/config";
import { evaluateApprovalDecision } from "../lib/decision";
import { prepareRiskFindings } from "../lib/finding-guards";
import { authenticatedGitHubRequester, loadPullRequestSnapshot } from "../lib/github-api";
import { applySurfaceAssessments, calculateConsequenceRisk, calculatePolicyAssessment, displayedRiskBand, unassessedSurfaces } from "../lib/risk-policy";
import { riskDecisionInputSchema } from "../lib/risk-decision-input";
import { replayCaseForSession, scoreReplayDecision } from "../lib/replay";
import { prReviewState } from "../lib/pr-review-state";
import { previewApprovalBlocker, previewReportForSubmission } from "../lib/preview-report";
import { previewCheckConfig } from "../lib/config";
import { previewScope } from "../lib/preview-scope";
import { finishPreviewBrowser, previewBrowserState } from "../lib/preview-browser";
import { globalMutationFloor } from "../lib/operation-triage";
import { gitCommand } from "../lib/operation-evidence";
import { reviewContextIsComplete } from "../lib/review-evidence-gate";
import { dismissAgentApprovals, publishRiskAssessment } from "../lib/review-publisher";
import { githubSessionTarget } from "../lib/session";
import { notifySlackReviewReady } from "../lib/slack-review-notifier";

export default defineTool({
  description:
    "Submit independently reviewed customer, data/security, and recovery risk categories (null when unknown), context completeness, evidence and findings for the exact head. Maximum consequence and policy determine risk; trusted GitHub/source gates determine disposition. Jev triage is advisory.",
  inputSchema: riskDecisionInputSchema,
  approval: never(),
  async execute(input, ctx) {
    // Model evals only (ENG_AGENT_REPLAY_DIR): score with the same code and publish nothing.
    const replay = replayCaseForSession(ctx.session.id);
    if (replay) return scoreReplayDecision(replay.recorded, input);
    const target = githubSessionTarget(ctx);
    const policy = runtimePolicy(target.repository);
    if (!policy.repositories.includes(target.repository)) {
      return { status: "blocked", reason: `Repository ${target.repository} is not allowlisted.` };
    }

    const request = authenticatedGitHubRequester();
    const snapshot = await loadPullRequestSnapshot(
      request,
      target.owner,
      target.repo,
      target.pullNumber,
    );
    if (snapshot.pullRequest.head.sha !== input.headSha) {
      return {
        status: "stale",
        reason: "The PR head moved during review. A fresh turn must assess the new commit.",
        reviewedSha: input.headSha,
        currentSha: snapshot.pullRequest.head.sha,
      };
    }

    if (snapshot.pullRequest.state !== "open") {
      // A PR merged or closed while the review ran needs no assessment. Publishing one
      // would add a "pull request is not open" review to a finished PR.
      return {
        status: "not_open",
        reason: "The pull request was merged or closed during review. Nothing was published; stop.",
      };
    }

    const checkGate = evaluateCheckGate(snapshot.checkRuns, snapshot.statuses, policy, snapshot.files);
    if (!checkGate.ready) {
      return {
        status: "checks_not_ready",
        reason: "The exact reviewed commit no longer has a fully green configured check gate.",
        checkGate,
      };
    }

    if (input.findings.some(f => f.severity !== "low" && !f.path?.trim())) {
      const invalidation = await dismissAgentApprovals({ request, owner: target.owner, repo: target.repo,
        pullNumber: target.pullNumber, currentSha: input.headSha, includeCurrentSha: true });
      return { status: invalidation.failed.length ? "approval_invalidation_failed" : "evidence_required",
        reason: "A medium/high finding needs a concrete source path. No new decision was published; prior bot approvals were invalidated where possible. Unsupported blocking findings cannot become an approval.", invalidation };
    }
    const preparedFindings = prepareRiskFindings(input.findings);
    const basePolicy = calculatePolicyAssessment(snapshot.files);
    const missingSurfaces = unassessedSurfaces(basePolicy, input.surfaceAssessments ?? []);
    if (missingSurfaces.length > 0) {
      return {
        status: "assessment_required",
        reason: `Answer each surface's question from get_pr_risk_context surfacesToAssess before submitting. Missing: ${missingSurfaces.join(", ")}. Nothing was published.`,
      };
    }
    const policyAssessment = applySurfaceAssessments(basePolicy, input.surfaceAssessments ?? []);
    // A preview browser left open still holds evidence and wider egress: close it first.
    const openBrowser = previewBrowserState.get().active;
    if (openBrowser) {
      const previewConfig = previewCheckConfig();
      await finishPreviewBrowser({
        sandbox: await ctx.getSandbox(),
        active: openBrowser,
        summary: { signIn: { status: "skipped", detail: "The reviewer did not report how sign-in went." }, flows: [] },
        blobToken: previewConfig.blobToken,
        retentionDays: previewConfig.retentionDays,
      }).catch(() => undefined);
    }
    const { evidence: sourceEvidence, preview: capturedPreview } = prReviewState.get();
    const previewEligible = previewCheckConfig().mode !== "off" && previewScope(snapshot.files).eligible;
    const preview = previewReportForSubmission({
      report: capturedPreview,
      headSha: input.headSha,
      eligible: previewEligible,
    });
    let checkoutMatches = false;
    try {
      const sandbox = await ctx.getSandbox();
      const head = await sandbox.run({ command: gitCommand(["rev-parse", "HEAD"]) });
      checkoutMatches = head.exitCode === 0 && head.stdout.trim() === input.headSha;
    } catch { /* source verification remains incomplete */ }
    const finalRisk = calculateConsequenceRisk({
      consequences: input.consequences,
      operationFloor: sourceEvidence?.repository === target.repository && sourceEvidence.headSha === input.headSha ? globalMutationFloor(sourceEvidence) : "low",
      confidence: input.confidence,
      findings: preparedFindings.findings,
      policy: policyAssessment,
      minimumConfidence: policy.minimumConfidence,
    });
    const decision = evaluateApprovalDecision({
      contextComplete: reviewContextIsComplete({ evidence: sourceEvidence, snapshot, consequences: input.consequences, reviewerContextComplete: input.contextComplete, checkoutMatches }),
      snapshot,
      checkGate,
      finalRisk,
      findings: preparedFindings.findings,
      repositories: policy.repositories,
      baseBranches: policy.baseBranches,
      minimumConfidence: policy.minimumConfidence,
      confidence: input.confidence,
      policy: policyAssessment,
      previewBlocker: previewApprovalBlocker(preview, input.headSha, previewEligible),
    });
    const published = await publishRiskAssessment({
      request,
      snapshot,
      finalRisk,
      policy: policyAssessment,
      confidence: input.confidence,
      summary: input.summary,
      evidence: input.evidence,
      findings: preparedFindings.findings,
      decision,
      preview: preview ?? null,
      focus: input.reviewFocus ?? [],
    });
    const slackNotification = await notifySlackReviewReady({
      snapshot,
      finalRisk,
      decision,
      summary: input.summary,
      confidence: input.confidence,
      policy: policyAssessment,
    }, { request });

    const consequences = finalRisk.consequences;
    const reviewUrl = published.reviewId
      ? `https://github.com/${snapshot.owner}/${snapshot.repo}/pull/${snapshot.pullRequest.number}#pullrequestreview-${published.reviewId}`
      : `https://github.com/${snapshot.owner}/${snapshot.repo}/pull/${snapshot.pullRequest.number}`;
    const reply = [
      `${decision.disposition === "approve" ? "Approved" : decision.disposition === "request_changes" ? "Changes requested" : "Needs a human reviewer"} · risk ${displayedRiskBand(finalRisk)}${consequences ? ` (customer ${consequences.customer ?? "unknown"}, data/security ${consequences.dataSecurity ?? "unknown"}, recovery ${consequences.recovery ?? "unknown"})` : ""}.`,
      `Details are in the [review](${reviewUrl}).`,
    ].join("\n");

    return {
      status: "published",
      reply,
      headSha: input.headSha,
      risk: finalRisk,
      displayedRisk: displayedRiskBand(finalRisk),
      disposition: decision.disposition,
      automaticApproval: decision.disposition === "approve",
      approvalBlockers: decision.blockers,
      findingAdjustments: preparedFindings.adjustments,
      droppedFindingCount: preparedFindings.droppedCount,
      checkGate,
      published,
      slackNotification,
    };
  },
});
