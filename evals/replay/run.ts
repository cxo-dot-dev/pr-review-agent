/**
 * Runs the replay eval once per candidate model, then summarizes.
 *
 *   npm run eval:replay -- --models anthropic/claude-haiku-5.5,anthropic/claude-sonnet-5.5 [--repeats 1] [--concurrency 4] [--prs 12,34]
 *
 * Each run is a normal `eve eval replay` with ENG_AGENT_EVAL_MODEL and
 * ENG_AGENT_REPLAY_DIR set, so the local dev server picks the model and the replay
 * tools. Needs AI Gateway and Vercel Sandbox credentials (for example `vercel env run --`).
 * Results append to .eve/replay/runs/<model>.jsonl; re-running adds repeats.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

export const DEFAULT_MODELS = [
  "anthropic/claude-opus-4.8",
  "anthropic/claude-haiku-5.5",
  "anthropic/claude-sonnet-5.5",
  "anthropic/claude-opus-5.5",
  "anthropic/claude-fable-5.2",
];

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const models = flag("--models")?.split(",").map((m) => m.trim()).filter(Boolean) ?? DEFAULT_MODELS;
const repeats = Number(flag("--repeats") ?? "1");
const concurrency = flag("--concurrency") ?? "4";
const prs = flag("--prs");
const runsDir = resolve(flag("--runs") ?? ".eve/replay/runs");

export const modelSlug = (model: string) => model.replace(/[^a-z0-9.]+/giu, "-");

for (const model of models) {
  for (let repeat = 0; repeat < repeats; repeat += 1) {
    console.log(`\n=== ${model} (run ${repeat + 1}/${repeats})`);
    const evalArgs = ["eve", "eval", "replay", "--max-concurrency", concurrency, "--skip-report"];
    const env = {
      ...process.env,
      ENG_AGENT_EVAL_MODEL: model,
      ENG_AGENT_REPLAY_DIR: resolve("evals/replay/cases"),
      ENG_AGENT_REPLAY_OUTPUT: `${runsDir}/${modelSlug(model)}.jsonl`,
      ...(prs ? { ENG_AGENT_REPLAY_PRS: prs } : {}),
    };
    const result = spawnSync("npx", evalArgs, { stdio: "inherit", env });
    if (result.status === 2) process.exit(2);
  }
}
spawnSync("node", [resolve(".eve/replay/summarize.mjs"), "--runs", runsDir], { stdio: "inherit" });
