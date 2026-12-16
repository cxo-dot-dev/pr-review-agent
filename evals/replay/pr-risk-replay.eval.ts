import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import { acceptableBands, REPLAY_LABELS } from "./labels";
import { replayPrompt } from "./prompt";

/**
 * Replays recorded PRs through the reviewer's real review turn
 * (instructions, pr-risk-review skill, tool names and schemas) with the replay
 * tools in agent/hooks/replay.ts. Run it with `npm run eval:replay`, which sets
 * the model and the case directory; plain `npm run eval` skips it.
 */
const caseDirectory = process.env.ENG_AGENT_REPLAY_DIR;
const outputFile = process.env.ENG_AGENT_REPLAY_OUTPUT;
const model = process.env.ENG_AGENT_EVAL_MODEL ?? "anthropic/claude-sonnet-5.5";
const onlyPrs = process.env.ENG_AGENT_REPLAY_PRS?.split(",").map(Number);

export default REPLAY_LABELS.map((label) =>
  defineEval({
    description: `Replay PR #${label.pullNumber}`,
    tags: ["replay", "pr-risk", label.source],
    timeoutMs: 900_000,
    async test(t) {
      if (!caseDirectory) {
        t.skip("Set ENG_AGENT_REPLAY_DIR (use npm run eval:replay).");
        return;
      }
      if (onlyPrs && !onlyPrs.includes(label.pullNumber)) {
        t.skip("Not selected with --prs.");
        return;
      }
      const recorded = JSON.parse(readFileSync(join(caseDirectory, `${label.pullNumber}.json`), "utf8")) as { headSha: string; repository: string };
      const started = Date.now();
      const turn = await t.send(replayPrompt(label.pullNumber, recorded.repository, recorded.headSha));
      const latencyMs = Date.now() - started;

      const usage = { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, steps: 0, costKnown: true };
      for (const event of t.events) {
        if (event.type !== "step.completed") continue;
        const u = (event.data as { usage?: Partial<typeof usage> }).usage;
        usage.steps += 1;
        if (u?.costUsd === undefined) usage.costKnown = false;
        usage.costUsd += u?.costUsd ?? 0;
        usage.inputTokens += u?.inputTokens ?? 0;
        usage.outputTokens += u?.outputTokens ?? 0;
        usage.cacheReadTokens += u?.cacheReadTokens ?? 0;
        usage.cacheWriteTokens += u?.cacheWriteTokens ?? 0;
      }
      const submissions = turn.toolCalls.filter((call) => call.name === "submit_pr_risk_decision");
      const scored = [...submissions].reverse().find((call) => (call.output as { status?: string } | undefined)?.status === "scored");
      const output = scored?.output as { displayedRisk?: string; disposition?: string; approvalBlockers?: string[]; risk?: unknown } | undefined;
      const band = output?.displayedRisk ?? null;
      const disposition = output?.disposition ?? null;
      const humanGate = disposition === null ? null : disposition === "approve" ? "approve" : "human";

      const record = {
        model,
        pullNumber: label.pullNumber,
        status: turn.status,
        latencyMs,
        usage,
        toolCalls: turn.toolCalls.map((call) => call.name),
        submissions: submissions.length,
        band,
        disposition,
        approvalBlockers: output?.approvalBlockers ?? [],
        risk: output?.risk ?? null,
        submission: scored?.input ?? null,
        finishedAt: new Date().toISOString(),
      };
      t.log(JSON.stringify(record));
      if (outputFile) {
        mkdirSync(join(outputFile, ".."), { recursive: true });
        if (!existsSync(outputFile)) appendFileSync(outputFile, "");
        appendFileSync(outputFile, `${JSON.stringify(record)}\n`);
      }

      t.check(scored ? "scored" : "missing", satisfies((value) => value === "scored", "submitted a scored decision"));
      t.check(band, satisfies((value) => acceptableBands(label).includes(String(value)), `band in ${acceptableBands(label).join("/")}`)).soft();
      t.check(humanGate, satisfies((value) => value === label.disposition, `disposition ${label.disposition}`)).soft();
    },
  }),
);
