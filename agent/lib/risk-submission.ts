import { z } from "zod/v4";
import { MAX_PUBLISHED_FINDINGS, prepareRiskFindings } from "./finding-guards";
import { evaluateCheckGate } from "./check-gate";
import { FINDING_VISIBLE_LENGTH, runtimePolicy } from "./config";
import { evaluateApprovalDecision } from "./decision";
import { calculateFinalRisk, calculatePolicyAssessment } from "./risk-policy";
import type { PullRequestFile, PullRequestSnapshot, RiskDimensions, RiskFinding } from "./types";

export const riskDimensionsSchema = z.object({
  changeSurface: z.number().int().min(0).max(20),
  blastRadius: z.number().int().min(0).max(20),
  reversibility: z.number().int().min(0).max(15),
  dataSecurity: z.number().int().min(0).max(20),
  operationalRisk: z.number().int().min(0).max(15),
  verificationGap: z.number().int().min(0).max(10),
});

export const riskConsequencesSchema = z.object({
  customer: z.enum(["low", "medium", "high"]).nullable(),
  dataSecurity: z.enum(["low", "medium", "high"]).nullable(),
  recovery: z.enum(["low", "medium", "high"]).nullable(),
});

export const riskFindingSchema = z.object({
  severity: z.enum(["low", "medium", "high"]),
  title: z.string().min(1).max(160),
  body: z.string().min(1).max(2_000).describe(
    `One actionable sentence of at most ${FINDING_VISIBLE_LENGTH} characters. Longer text is cut short in the published review.`,
  ),
  path: z.string().min(1).max(500).optional(),
  line: z.number().int().positive().optional(),
});

export const riskFindingsSchema = z
  .array(riskFindingSchema)
  .max(
    MAX_PUBLISHED_FINDINGS,
    `Submit at most ${MAX_PUBLISHED_FINDINGS} findings, ordered high to low.`,
  );

export const calibrationFileSchema = z.object({
  filename: z.string().min(1).max(500),
  status: z.string().min(1).max(40).default("modified"),
  additions: z.number().int().nonnegative().default(0),
  deletions: z.number().int().nonnegative().default(0),
  changes: z.number().int().nonnegative(),
});

export const riskCalibrationInputSchema = z.object({
  pullNumber: z.number().int().positive().optional(),
  title: z.string().min(1).max(500).optional(),
  files: z.array(calibrationFileSchema).min(1).max(200),
  dimensions: riskDimensionsSchema,
  confidence: z.number().min(0).max(1),
  summary: z.string().trim().min(1).max(180),
  findings: riskFindingsSchema,
});

export type RiskCalibrationInput = z.infer<typeof riskCalibrationInputSchema>;

const CALIBRATION_HEAD_SHA = "a".repeat(40);

export function toPullRequestFiles(
  files: readonly z.infer<typeof calibrationFileSchema>[],
): PullRequestFile[] {
  return files.map((file) => ({
    filename: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.changes,
  }));
}

export function buildCalibrationSnapshot(input: {
  files: readonly PullRequestFile[];
  pullNumber?: number | undefined;
  title?: string | undefined;
}): PullRequestSnapshot {
  const additions = input.files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = input.files.reduce((sum, file) => sum + file.deletions, 0);
  return {
    owner: "your-org",
    repo: "your-repository",
    pullRequest: {
      number: input.pullNumber ?? 42,
      title: input.title ?? "Calibration fixture",
      body: null,
      state: "open",
      draft: false,
      mergeable: true,
      additions,
      deletions,
      changed_files: input.files.length,
      user: { login: "engineer", type: "User" },
      base: {
        ref: "base",
        sha: "b".repeat(40),
        repo: { full_name: "your-org/your-repository" },
      },
      head: {
        ref: "feature",
        sha: CALIBRATION_HEAD_SHA,
        repo: { full_name: "your-org/your-repository" },
      },
    },
    files: [...input.files],
    checkRuns: [
      { id: 1, name: "lint", status: "completed", conclusion: "success" },
      { id: 2, name: "Vercel", status: "completed", conclusion: "success" },
      { id: 3, name: "Cursor Bugbot", status: "completed", conclusion: "success" },
    ],
    statuses: [],
    reviews: [],
    reviewThreads: { known: true, unresolved: 0 },
  };
}

export function scoreRiskCalibration(input: RiskCalibrationInput) {
  const policy = runtimePolicy();
  const files = toPullRequestFiles(input.files);
  const preparedFindings = prepareRiskFindings(input.findings);
  const policyAssessment = calculatePolicyAssessment(files);
  const finalRisk = calculateFinalRisk({
    dimensions: input.dimensions,
    confidence: input.confidence,
    findings: preparedFindings.findings,
    policy: policyAssessment,
    minimumConfidence: policy.minimumConfidence,
  });
  const snapshot = buildCalibrationSnapshot({
    files,
    pullNumber: input.pullNumber,
    title: input.title,
  });
  const checkGate = evaluateCheckGate(snapshot.checkRuns, snapshot.statuses, policy, snapshot.files);
  const decision = evaluateApprovalDecision({
    snapshot,
    checkGate,
    finalRisk,
    findings: preparedFindings.findings,
    repositories: policy.repositories,
    baseBranches: policy.baseBranches,
    minimumConfidence: policy.minimumConfidence,
    confidence: input.confidence,
    policy: policyAssessment,
  });

  return {
    headSha: CALIBRATION_HEAD_SHA,
    policyAssessment,
    risk: finalRisk,
    disposition: decision.disposition,
    automaticApproval: decision.disposition === "approve",
    approvalBlockers: decision.blockers,
    checkGate,
    findings: preparedFindings.findings,
    findingAdjustments: preparedFindings.adjustments,
    droppedFindingCount: preparedFindings.droppedCount,
  };
}

export interface ParsedRiskSubmission {
  dimensions: RiskDimensions;
  confidence: number;
  findings: RiskFinding[];
  summary: string;
}

export function parseRiskCalibrationSubmission(input: unknown): ParsedRiskSubmission {
  const parsed = riskCalibrationInputSchema.parse(input);
  return {
    dimensions: parsed.dimensions,
    confidence: parsed.confidence,
    findings: parsed.findings,
    summary: parsed.summary,
  };
}
