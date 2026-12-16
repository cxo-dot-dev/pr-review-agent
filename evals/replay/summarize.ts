/**
 * Scores saved replay runs against evals/replay/labels.ts. Changing a label and
 * re-running this rescores everything without calling a model.
 *
 *   npm run eval:replay:summary -- [--runs .eve/replay/runs] [--output .eve/replay/summary.md]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acceptableBands, REPLAY_LABELS } from "./labels";
import type { ReplayCase, ReplayLabel } from "./types";

export interface RunRecord {
  model: string;
  pullNumber: number;
  status: string;
  latencyMs: number;
  usage: { costUsd: number; costKnown: boolean; inputTokens: number; outputTokens: number; steps: number };
  band: string | null;
  disposition: string | null;
  toolCalls: string[];
}

export interface ModelScore {
  model: string;
  runs: number;
  scored: number;
  bandOk: number;
  bandExact: number;
  dispositionOk: number;
  unsafeApprovals: number;
  missedApprovals: number;
  strongRuns: number;
  strongDispositionOk: number;
  medianLatencyS: number;
  p90LatencyS: number;
  meanCostUsd: number;
  costKnown: boolean;
}

export const gate = (disposition: string | null) =>
  disposition === null ? null : disposition === "approve" ? "approve" : "human";

function quantile(values: readonly number[], q: number): number {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return Number.NaN;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))]!;
}

const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "–");

export function scoreRecords(
  model: string,
  records: readonly RunRecord[],
  replayLabels: readonly ReplayLabel[] = REPLAY_LABELS,
): ModelScore {
  const labels = new Map(replayLabels.map((label) => [label.pullNumber, label]));
  const s: ModelScore = {
    model, runs: 0, scored: 0, bandOk: 0, bandExact: 0, dispositionOk: 0, unsafeApprovals: 0, missedApprovals: 0,
    strongRuns: 0, strongDispositionOk: 0, medianLatencyS: Number.NaN, p90LatencyS: Number.NaN, meanCostUsd: Number.NaN, costKnown: true,
  };
  const latencies: number[] = [];
  const costs: number[] = [];
  for (const r of records) {
    const label = labels.get(r.pullNumber);
    if (!label) continue;
    s.runs += 1;
    const strong = label.source !== "adjudicated";
    if (strong) s.strongRuns += 1;
    latencies.push(r.latencyMs / 1000);
    costs.push(r.usage.costUsd);
    if (!r.usage.costKnown) s.costKnown = false;
    if (r.band === null) continue;
    s.scored += 1;
    if (acceptableBands(label).includes(r.band)) s.bandOk += 1;
    if (r.band === label.band) s.bandExact += 1;
    const g = gate(r.disposition);
    if (g === label.disposition) {
      s.dispositionOk += 1;
      if (strong) s.strongDispositionOk += 1;
    }
    if (g === "approve" && label.disposition === "human") s.unsafeApprovals += 1;
    if (g === "human" && label.disposition === "approve") s.missedApprovals += 1;
  }
  s.medianLatencyS = quantile(latencies, 0.5);
  s.p90LatencyS = quantile(latencies, 0.9);
  s.meanCostUsd = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : Number.NaN;
  return s;
}

/** The most recent verdict PR Review Agent published on each PR (various policy versions, often an earlier head). */
function historical(casesDir: string) {
  const byPr = new Map<number, { band: string | null; disposition: string | null }>();
  const records: RunRecord[] = [];
  for (const label of REPLAY_LABELS) {
    const path = join(casesDir, `${label.pullNumber}.json`);
    if (!existsSync(path)) continue;
    const recorded = JSON.parse(readFileSync(path, "utf8")) as ReplayCase;
    const last = [...recorded.history.reviews].reverse().find((r) => r.author === "pr-review-agent[bot]" && r.band);
    byPr.set(label.pullNumber, { band: last?.band ?? null, disposition: last?.disposition ?? null });
    if (last?.band && last.disposition) {
      records.push({
        model: "historical", pullNumber: label.pullNumber, status: "completed", latencyMs: Number.NaN,
        usage: { costUsd: Number.NaN, costKnown: false, inputTokens: 0, outputTokens: 0, steps: 0 },
        band: last.band, disposition: last.disposition, toolCalls: [],
      });
    }
  }
  return { byPr, score: scoreRecords("PR Review Agent as published (last review; older policy, earlier heads)", records) };
}

function main() {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const runsDir = flag("--runs") ?? ".eve/replay/runs";
  const output = flag("--output") ?? ".eve/replay/summary.md";
  const casesDir = flag("--cases") ?? "evals/replay/cases";

  const byModel = new Map<string, RunRecord[]>();
  const files = existsSync(runsDir) ? readdirSync(runsDir).filter((f) => f.endsWith(".jsonl")) : [];
  for (const file of files) {
    for (const line of readFileSync(join(runsDir, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      const record = JSON.parse(line) as RunRecord;
      byModel.set(record.model, [...(byModel.get(record.model) ?? []), record]);
    }
  }
  const scores = [...byModel.entries()].map(([model, records]) => scoreRecords(model, records));
  const hist = historical(casesDir);

  // Accurate enough: every case scored, no unsafe approval, disposition within 5 points of the best. Then fastest.
  const best = Math.max(0, ...scores.map((s) => (s.scored ? s.dispositionOk / s.scored : 0)));
  const pick = scores
    .filter((s) => s.scored === s.runs && s.unsafeApprovals === 0 && s.dispositionOk / s.scored >= best - 0.05)
    .sort((a, b) => a.medianLatencyS - b.medianLatencyS)[0];

  const row = (s: ModelScore, live: boolean) =>
    `| ${s.model} | ${s.scored}/${s.runs} | ${pct(s.dispositionOk, s.scored)} | ${s.unsafeApprovals} | ${s.missedApprovals} | ${pct(s.bandOk, s.scored)} | ${pct(s.bandExact, s.scored)} | ${pct(s.strongDispositionOk, s.strongRuns)} | ${live ? `${s.medianLatencyS.toFixed(0)}s / ${s.p90LatencyS.toFixed(0)}s` : "–"} | ${live ? `$${s.meanCostUsd.toFixed(2)}${s.costKnown ? "" : "*"}` : "–"} |`;
  const sorted = [...scores].sort((a, b) => a.medianLatencyS - b.medianLatencyS);
  const short = (model: string) => model.replace(/^anthropic\//u, "");
  const lines = [
    "| Model | Scored | Disposition right | Unsafe approvals | Missed approvals | Band acceptable | Band exact | Disposition right (non-adjudicated labels) | Latency median / p90 | Cost per PR |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...sorted.map((s) => row(s, true)),
    row(hist.score, false),
    "",
    `Labels: ${REPLAY_LABELS.length} PRs, ${REPLAY_LABELS.filter((l) => l.disposition === "approve").length} approve and ${REPLAY_LABELS.filter((l) => l.disposition === "human").length} human; ${REPLAY_LABELS.filter((l) => l.source !== "adjudicated").length} not adjudicated.`,
    "Unsafe approval: the model would approve a PR labelled for a human. Missed approval: it sent a PR labelled approve to a human.",
    "Cost marked * had steps that reported no cost.",
    "",
    pick
      ? `Rule (every case scored, no unsafe approvals, disposition within 5 points of the best, then fastest median): **${pick.model}**.`
      : "No model met the rule (every case scored, no unsafe approvals, disposition within 5 points of the best).",
    "",
    "## Per PR (band/disposition)",
    "",
    `| PR | Label | Source | Published | ${sorted.map((s) => short(s.model)).join(" | ")} |`,
    `| --- | --- | --- | --- | ${sorted.map(() => "---").join(" | ")} |`,
    ...REPLAY_LABELS.map((label: ReplayLabel) => {
      const h = hist.byPr.get(label.pullNumber);
      const cells = sorted.map((s) =>
        (byModel.get(s.model) ?? [])
          .filter((r) => r.pullNumber === label.pullNumber)
          .map((r) => `${r.band ?? "none"}/${gate(r.disposition) ?? "none"}`)
          .join(", ") || "–");
      return `| #${label.pullNumber} | ${acceptableBands(label).join(" or ")} / ${label.disposition} | ${label.source} | ${h?.band ? `${h.band}/${gate(h.disposition)}` : "–"} | ${cells.join(" | ")} |`;
    }),
  ];
  writeFileSync(output, `${lines.join("\n")}\n`);
  writeFileSync(output.replace(/\.md$/u, ".json"), JSON.stringify({ scores, historical: hist.score, pick: pick?.model ?? null }, null, 2));
  console.log(lines.join("\n"));
}

if (process.argv[1]?.endsWith("summarize.mjs")) main();
