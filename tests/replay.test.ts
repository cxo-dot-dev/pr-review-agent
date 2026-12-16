import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  loadReplayCase,
  loadReplayWorkspace,
  REPLAY_CASE_MARKER,
  recordReplaySession,
  replayCaseForSession,
  replayRiskContext,
  scoreReplayDecision,
} from "../agent/lib/replay";
import type { RiskDecisionInput } from "../agent/lib/risk-decision-input";
import { OPERATION_EVIDENCE_VERSION } from "../agent/lib/operation-evidence";
import { replayPrompt } from "../evals/replay/prompt";
import { gate, scoreRecords, type RunRecord } from "../evals/replay/summarize";

const REPOSITORY = "your-org/your-repository";
const CASES = mkdtempSync(join(tmpdir(), "replay-cases-"));

function writeCase(pullNumber: number, filename: string): void {
  const headSha = "a".repeat(40);
  const recorded = {
    id: `case-${pullNumber}`, repository: REPOSITORY, pullNumber, title: "Change", body: "", author: "dev",
    baseRef: "base", headSha, baseSha: "c".repeat(40), additions: 1, deletions: 0, changedFiles: 1,
    files: [{ filename, status: "modified", additions: 1, deletions: 0, changes: 1, patch: "@@ -1 +1,2 @@\n a\n+b" }],
    reviewThreads: { known: true, unresolved: 0 },
    evidence: {
      version: OPERATION_EVIDENCE_VERSION, repository: REPOSITORY, baseSha: "c".repeat(40), headSha,
      comparisonBaseSha: "c".repeat(40), hash: "h", changeUnits: [],
      files: [{ filename, status: "modified", additions: 1, deletions: 0, changes: 1, patch: "@@ -1 +1,2 @@\n a\n+b" }],
      coverage: { completeFileMetadata: true, completeChangedText: true, missing: [], callerSearch: "", testsExecuted: false },
    },
  };
  writeFileSync(join(CASES, `${pullNumber}.json`), JSON.stringify(recorded));
  writeFileSync(join(CASES, `${pullNumber}.workspace.json.gz`), gzipSync(JSON.stringify({ "pr.diff": "" })));
}

beforeAll(() => {
  process.env.ENG_AGENT_REPOSITORIES = REPOSITORY;
  writeCase(1, "tests/example.test.ts");
  writeCase(2, ".github/workflows/merge-gate.yml");
});
afterAll(() => { delete process.env.ENG_AGENT_REPOSITORIES; });

function submission(headSha: string, overrides: Partial<RiskDecisionInput> = {}): RiskDecisionInput {
  return {
    headSha,
    consequences: { customer: "low", dataSecurity: "low", recovery: "low" },
    contextComplete: true,
    confidence: 0.95,
    summary: "Clean change.",
    evidence: [],
    findings: [],
    surfaceAssessments: [],
    reviewFocus: [],
    ...overrides,
  };
}

describe("offline replay", () => {
  it("loads a recorded case and its workspace", () => {
    expect(loadReplayCase(CASES, 1).pullNumber).toBe(1);
    expect(Object.keys(loadReplayWorkspace(CASES, 1))).toContain("pr.diff");
  });

  it("maps a session to the case named in the replay prompt, only in replay mode", () => {
    const prompt = replayPrompt(1, "your-org/your-repository", "a".repeat(40));
    expect(JSON.stringify({ message: prompt }).match(REPLAY_CASE_MARKER)?.[1]).toBe("1");
    const previous = process.env.ENG_AGENT_REPLAY_DIR;
    try {
      delete process.env.ENG_AGENT_REPLAY_DIR;
      recordReplaySession("sess_test", 1);
      expect(replayCaseForSession("sess_test")).toBeNull();
      const directory = mkdtempSync(join(tmpdir(), "replay-"));
      cpSync(join(CASES, "1.json"), join(directory, "1.json"));
      process.env.ENG_AGENT_REPLAY_DIR = directory;
      expect(replayCaseForSession("sess_other")).toBeNull();
      recordReplaySession("sess_test", 1);
      expect(replayCaseForSession("sess_test")?.pullNumber).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.ENG_AGENT_REPLAY_DIR;
      else process.env.ENG_AGENT_REPLAY_DIR = previous;
    }
  });

  it("serves the production context shape with the preview off and no prior reviews", async () => {
    const recorded = loadReplayCase(CASES, 1);
    const context = await replayRiskContext(recorded);
    expect(context.headSha).toBe(recorded.headSha);
    expect(context.checkGate.ready).toBe(true);
    expect(context.previewCheck).toMatchObject({ eligible: false });
    expect(context.reviews).toEqual([]);
    expect(context.operationTriage?.status).toBe("disabled");
  });

  it("approves a clean low submission on a test-only PR", () => {
    const recorded = loadReplayCase(CASES, 1);
    const result = scoreReplayDecision(recorded, submission(recorded.headSha));
    expect(result).toMatchObject({ status: "scored", displayedRisk: "low", disposition: "approve" });
  });

  it("keeps hard governance surfaces with a human whatever the model says", () => {
    const recorded = loadReplayCase(CASES, 2);
    const result = scoreReplayDecision(recorded, submission(recorded.headSha, {
      surfaceAssessments: [{ code: "deployment-workflow", changesProtection: false, explanation: "CI only." }],
    }));
    expect(result.status).toBe("scored");
    if (result.status === "scored") expect(result.disposition).not.toBe("approve");
  });

  it("refuses a submission that skips a surface, like production", async () => {
    const recorded = loadReplayCase(CASES, 2);
    const context = await replayRiskContext(recorded);
    expect(context.surfacesToAssess.length).toBeGreaterThan(0);
    expect(scoreReplayDecision(recorded, submission(recorded.headSha)).status).toBe("assessment_required");
  });

  it("rejects a wrong head", () => {
    const recorded = loadReplayCase(CASES, 1);
    expect(scoreReplayDecision(recorded, submission("b".repeat(40))).status).toBe("stale");
  });
});

describe("replay scoring", () => {
  const record = (pullNumber: number, band: string | null, disposition: string | null): RunRecord => ({
    model: "m", pullNumber, status: "completed", latencyMs: 10_000,
    usage: { costUsd: 0.5, costKnown: true, inputTokens: 0, outputTokens: 0, steps: 1 }, band, disposition, toolCalls: [],
  });

  it("counts unsafe and missed approvals against labels", () => {
    const labels = [
      { pullNumber: 1, band: "low", disposition: "approve", source: "human-outcome", note: "" },
      { pullNumber: 2, band: "high", disposition: "human", source: "policy-floor", note: "" },
      { pullNumber: 3, band: "low", disposition: "approve", source: "adjudicated", note: "" },
    ] as const;
    const score = scoreRecords("m", [
      record(2, "low", "approve"), // labelled human: unsafe
      record(1, "medium", "needs_human"), // labelled approve: missed
      record(3, "low", "approve"),
      record(1, null, null), // no decision
    ], labels);
    expect(score).toMatchObject({ runs: 4, scored: 3, dispositionOk: 1, unsafeApprovals: 1, missedApprovals: 1, bandOk: 1 });
    expect(gate("request_changes")).toBe("human");
  });
});
