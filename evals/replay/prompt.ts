/**
 * The production automated-review turn (agent/channels/github-pr.ts), adapted for
 * the replay checkout. The marker lets agent/hooks/replay.ts find the recorded case.
 */
export function replayPrompt(pullNumber: number, repository: string, headSha: string): string {
  return [
    `[replay-case: ${pullNumber}]`,
    "This is an automated PR-risk review turn.",
    `Review ${repository}#${pullNumber} at exact head ${headSha}.`,
    "This is an offline replay of a recorded pull request: nothing is published. The sandbox is not a git checkout. get_pr_risk_context places the changed files at the exact head under /workspace and the full diff in /workspace/pr.diff (lockfiles omitted); read them instead of running git. The preview check is not run.",
    "Load the pr-risk-review skill, call get_pr_risk_context, inspect the changed files, then call submit_pr_risk_decision exactly once.",
    "Do not modify the repository and do not post a separate conversational reply.",
  ].join("\n");
}
