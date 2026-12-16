import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { z } from "zod/v4";
import { evaluateCheckGate } from "../lib/check-gate";
import { runtimePolicy } from "../lib/config";
import { authenticatedGitHubRequester, loadPullRequestSnapshot } from "../lib/github-api";
import { calculatePolicyAssessment } from "../lib/risk-policy";
import { buildRiskContext } from "../lib/risk-context";
import { replayCaseForSession, replayGetRiskContext } from "../lib/replay";
import { githubSessionTarget } from "../lib/session";
import { collectOperationEvidence, gitCommand, OPERATION_EVIDENCE_VERSION } from "../lib/operation-evidence";
import { classifyOperationEvidence, triageDefinitionHash } from "../lib/operation-triage";
import { prReviewState } from "../lib/pr-review-state";
import { missingPreviewSettings, previewCheckConfig } from "../lib/config";
import { previewScope } from "../lib/preview-scope";
import { previewPlanningContext } from "../lib/app-map";

export default defineTool({
  description:
    "Load the exact current GitHub PR, checks, reviews, deterministic risk floor, human-only surfaces, and reviewability before assessing PR risk.",
  inputSchema: z.object({}),
  approval: never(),
  async execute(_input, ctx) {
    // Model evals only (ENG_AGENT_REPLAY_DIR): serve a recorded PR instead of GitHub.
    const replay = replayCaseForSession(ctx.session.id);
    if (replay) return await replayGetRiskContext(replay, await ctx.getSandbox());
    const target = githubSessionTarget(ctx);
    const policy = runtimePolicy(target.repository);
    if (!policy.repositories.includes(target.repository)) {
      return { status: "blocked" as const, reason: `Repository ${target.repository} is not allowlisted.` };
    }
    const snapshot = await loadPullRequestSnapshot(
      authenticatedGitHubRequester(),
      target.owner,
      target.repo,
      target.pullNumber,
    );
    const checkGate = evaluateCheckGate(snapshot.checkRuns, snapshot.statuses, policy, snapshot.files);
    const policyAssessment = calculatePolicyAssessment(snapshot.files);
    const disabled = process.env.ENG_AGENT_JEV_TRIAGE !== "advisory";
    const cached = prReviewState.get();
    const filesAgree = cached.evidence && JSON.stringify(cached.evidence.files) === JSON.stringify([...snapshot.files].sort((a,b)=>a.filename.localeCompare(b.filename)));
    let operationEvidence = cached.evidence;
    let operationTriage = cached.triage;
    let operationEvidenceStatus = "revision_verified";
    const matchingEvidence = operationEvidence?.version === OPERATION_EVIDENCE_VERSION && operationEvidence.repository === target.repository && operationEvidence.headSha === snapshot.pullRequest.head.sha && operationEvidence.baseSha === snapshot.pullRequest.base.sha && snapshot.files.length === snapshot.pullRequest.changed_files && filesAgree;
    try {
      const sandbox = await ctx.getSandbox();
      const git = async (args: readonly string[]) => await sandbox.run({ command: gitCommand(args) });
      // Recheck checkout even for a durable cache hit; a cache never proves checkout identity.
      const checkout = await git(["rev-parse", "HEAD"]);
      if (checkout.exitCode || checkout.stdout.trim() !== snapshot.pullRequest.head.sha) throw new Error("Checkout is stale");
      if (!matchingEvidence) {
        // Shallow event checkouts may lack the comparison commit. Fetch only
        // GitHub revisions; never put credentials in sandbox commands.
        const base = await git(["merge-base", snapshot.pullRequest.base.sha, snapshot.pullRequest.head.sha]);
        if (base.exitCode) await git(["fetch", "--no-tags", "--depth=200", `https://github.com/${target.repository}.git`, snapshot.pullRequest.base.sha, snapshot.pullRequest.head.sha]);
        operationEvidence = await collectOperationEvidence(git, { repository: target.repository,
          baseSha: snapshot.pullRequest.base.sha, headSha: snapshot.pullRequest.head.sha,
          files: snapshot.files, expectedFiles: snapshot.pullRequest.changed_files });
      }
      if (!operationEvidence) throw new Error("No source evidence");
      if (!matchingEvidence || !operationTriage || operationTriage.evidenceHash !== operationEvidence.hash || operationTriage.definitionHash !== triageDefinitionHash() || (operationTriage.status === "disabled") !== disabled) {
        operationTriage = await classifyOperationEvidence(operationEvidence, policyAssessment, { disabled, abortSignal: ctx.abortSignal });
      }
      prReviewState.update((current) => ({ ...current, evidence: operationEvidence, triage: operationTriage }));
    } catch {
      operationEvidence = null; operationTriage = null;
      operationEvidenceStatus = "unavailable_or_checkout_mismatch; full source inspection required; automatic approval blocked";
      prReviewState.update((current) => ({ ...current, evidence: null, triage: null }));
    }

    return buildRiskContext({
      repository: target.repository,
      pullNumber: target.pullNumber,
      snapshot,
      checkGate,
      policyAssessment,
      operationEvidenceStatus,
      operationEvidence,
      operationTriage,
      previewCheck: previewCheckContext(snapshot.files),
    });
  },
});

export function previewCheckContext(files: Parameters<typeof previewScope>[0]) {
  const config = previewCheckConfig();
  if (config.mode === "off") return { eligible: false, reason: "Preview check is turned off." };
  const scope = previewScope(files);
  const missing = missingPreviewSettings(config);
  return {
    eligible: scope.eligible,
    reason: scope.eligible && missing.length
      ? `Preview check is not configured (missing ${missing.join(", ")}); call preview_browser_start anyway so the review says so.`
      : scope.reason,
    signedIn: config.login === "password",
    uiFiles: scope.uiFiles,
    candidateRoutes: scope.candidateRoutes,
    ...(scope.eligible ? previewPlanningContext(files.map((file) => file.filename)) : {}),
    instructions: scope.eligible
      ? "Before submit_pr_risk_decision, check the preview. Plan first: from the diff and appMap, write the 1-4 flows you will test, where each lives, what it needs to exist and how you will create that, and pass them as `plan` to preview_browser_start. Then preview_browser_act one step at a time: sign in with the secret values, do each flow's setup (create dialogs, forms), test the changed UI and save a screenshot at each state a reviewer should see. Finish with preview_browser_finish. Reach dynamic pages by creating or opening the thing rather than guessing IDs. A flow is unreachable only after you tried to create what it needs; only the map's human-only blockers go to a human. Results never change risk."
      : "Do not open the preview browser.",
  };
}
