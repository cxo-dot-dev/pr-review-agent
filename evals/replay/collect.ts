/**
 * Records the replay dataset: for each labelled PR, the exact head,
 * the GitHub file list, Bugbot threads, the reviewer's historical verdicts and the
 * production operation evidence collected from a local clone of the repository.
 *
 * Read-only: it calls the GitHub API with `gh` and runs `git` against the clone.
 * It never posts reviews, statuses or comments.
 *
 *   node_modules/.bin/esbuild evals/replay/collect.ts --bundle --platform=node --format=esm \
 *     --packages=external --outfile=.eve/replay/collect.mjs
 *   node .eve/replay/collect.mjs --repo your-org/your-repository --source ../your-repository [--prs 12,34]
 *
 * The clone must contain each PR's base and head commits
 * (`git fetch --depth=150 origin <sha>...`).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { summarizeReviewThreads, type ReviewThreadNode } from "../../agent/lib/bugbot";
import { bugbotLogins } from "../../agent/lib/config";
import { collectOperationEvidence, excludedEvidencePath } from "../../agent/lib/operation-evidence";
import type { PullRequestFile } from "../../agent/lib/types";
import { REPLAY_LABELS } from "./labels";
import type { ReplayCase, HistoricalReview } from "./types";

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const REPO = flag("--repo") ?? process.env.ENG_AGENT_REPLAY_REPOSITORY ?? "";
if (!/^[^/\s]+\/[^/\s]+$/u.test(REPO)) throw new Error("Pass --repo owner/name (or set ENG_AGENT_REPLAY_REPOSITORY).");
const [OWNER, NAME] = REPO.split("/");
const source = flag("--source") ?? `../${NAME}`;
const only = flag("--prs")?.split(",").map(Number);
const outDir = flag("--output") ?? "evals/replay/cases";
mkdirSync(outDir, { recursive: true });

const gh = <T>(path: string): T => JSON.parse(execFileSync("gh", ["api", path], { maxBuffer: 256 << 20 }).toString()) as T;
const ghPaged = <T>(path: string): T[] =>
  JSON.parse(`[${execFileSync("gh", ["api", "--paginate", path], { maxBuffer: 256 << 20 }).toString().replace(/\]\s*\[/gu, ",").replace(/^\[|\]\s*$/gu, "")}]`) as T[];
const git = async (gitArgs: readonly string[]) => {
  const r = spawnSync("git", ["-C", source, ...gitArgs], { maxBuffer: 512 << 20 });
  return { stdout: r.stdout?.toString() ?? "", exitCode: r.status ?? 1 };
};

const REVIEW_TABLE = /\|\s*\*\*(Low|Medium|High|Unknown)\*\*\s*\|(?:[^|]*\|){0,3}?\s*[^|*]*\*\*(APPROVE|NEEDS HUMAN|REQUEST CHANGES)\*\*\s*\|\s*\*\*(\d+)%\*\*/u;

for (const label of REPLAY_LABELS) {
  if (only && !only.includes(label.pullNumber)) continue;
  const n = label.pullNumber;
  const pr = gh<any>(`repos/${REPO}/pulls/${n}`);
  const files: PullRequestFile[] = ghPaged<any>(`repos/${REPO}/pulls/${n}/files?per_page=100`).map((f) => ({
    filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, changes: f.changes,
    ...(f.previous_filename ? { previous_filename: f.previous_filename } : {}),
  }));
  const reviews = ghPaged<any>(`repos/${REPO}/pulls/${n}/reviews?per_page=100`);
  const history: HistoricalReview[] = reviews.map((r) => {
    const m = String(r.body ?? "").match(REVIEW_TABLE);
    return {
      author: r.user?.login ?? "unknown", state: r.state, commitId: r.commit_id, submittedAt: r.submitted_at,
      ...(m ? { band: m[1]!.toLowerCase(), disposition: m[2]!.toLowerCase().replace(/ /gu, "_"), confidence: Number(m[3]) / 100 } : {}),
    };
  });
  const nodes = loadThreadNodes(n);
  const reviewThreads = summarizeReviewThreads(nodes, bugbotLogins());

  const headSha: string = pr.head.sha;
  const baseSha: string = pr.base.sha;
  const evidence = await collectOperationEvidence(git, {
    repository: REPO, baseSha, headSha, files, expectedFiles: pr.changed_files, verifyCheckout: false,
  });
  const comparisonBaseSha = evidence.comparisonBaseSha;
  const diff = (await git(["diff", "--find-renames", comparisonBaseSha, headSha, "--", ".", ":(exclude)package-lock.json", ":(exclude)**/package-lock.json", ":(exclude)pnpm-lock.yaml"])).stdout;
  const workspace: Record<string, string> = { "pr.diff": diff };
  for (const file of files) {
    if (file.status === "removed" || excludedEvidencePath(file.filename) || /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml)$/u.test(file.filename)) continue;
    const size = await git(["cat-file", "-s", `${headSha}:${file.filename}`]);
    if (size.exitCode || Number(size.stdout) > 200_000) continue;
    const content = await git(["show", `${headSha}:${file.filename}`]);
    if (!content.exitCode && !content.stdout.includes("\0")) workspace[file.filename] = content.stdout;
  }

  const record: ReplayCase = {
    id: `${NAME}-${n}`,
    repository: REPO,
    pullNumber: n,
    title: pr.title,
    body: String(pr.body ?? "").slice(0, 6_000),
    author: pr.user.login,
    baseRef: pr.base.ref,
    headSha, baseSha,
    additions: pr.additions, deletions: pr.deletions, changedFiles: pr.changed_files,
    files,
    reviewThreads,
    evidence,
    history: { reviews: history, merged: Boolean(pr.merged_at), mergedAt: pr.merged_at ?? null },
    collectedAt: new Date().toISOString(),
  };
  writeFileSync(join(outDir, `${n}.json`), JSON.stringify(record));
  writeFileSync(join(outDir, `${n}.workspace.json.gz`), gzipSync(JSON.stringify(workspace)));
  console.log(`${n}: ${files.length} files, ${evidence.changeUnits.length} units, complete=${evidence.coverage.completeFileMetadata && evidence.coverage.completeChangedText}`);
}

/**
 * Review threads as the production GraphQL query returns them. Where GraphQL is
 * unavailable, rebuilds them from REST review comments: replies hang off
 * in_reply_to_id, a thread is outdated when its comment no longer has a position,
 * and resolution is unknown (treated as unresolved).
 */
function loadThreadNodes(n: number): ReviewThreadNode[] {
  try {
    const threads = JSON.parse(execFileSync("gh", ["api", "graphql", "-F", `owner=${OWNER}`, "-F", `repo=${NAME}`, "-F", `number=${n}`, "-f",
      "query=query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved isOutdated path comments(first:20){nodes{author{login} body url}}}}}}}"],
      { stdio: ["ignore", "pipe", "ignore"] }).toString());
    return threads.data.repository.pullRequest.reviewThreads.nodes;
  } catch {
    const comments = ghPaged<any>(`repos/${REPO}/pulls/${n}/comments?per_page=100`);
    const roots = comments.filter((c) => !c.in_reply_to_id);
    return roots.map((root) => ({
      isResolved: false,
      isOutdated: root.position == null,
      path: root.path,
      comments: { nodes: [root, ...comments.filter((c) => c.in_reply_to_id === root.id)]
        .map((c) => ({ author: { login: c.user?.login ?? "" }, body: c.body ?? "", url: c.html_url })) },
    }));
  }
}
