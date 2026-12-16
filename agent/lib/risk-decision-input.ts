import { z } from "zod/v4";
import { EVIDENCE_VISIBLE_LENGTH, REVIEW_SUMMARY_MAX_LENGTH } from "./config";
import { riskConsequencesSchema, riskFindingsSchema } from "./risk-submission";

/**
 * Input of submit_pr_risk_decision. Shared with the offline replay
 * (agent/lib/replay.ts) so evals score exactly what the model submits in production.
 */
export const riskDecisionInputSchema = z.object({
  headSha: z.string().regex(/^[a-f0-9]{40}$/u),
  consequences: riskConsequencesSchema,
  contextComplete: z.boolean().describe("Relevant authority, writes, payload, recovery and caller evidence was inspected. False for unresolved relevant context; this separately blocks approval."),
  confidence: z.number().min(0).max(1),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(
      REVIEW_SUMMARY_MAX_LENGTH,
      `Write one complete summary sentence of at most ${REVIEW_SUMMARY_MAX_LENGTH} characters; do not rely on truncation.`,
    ),
  evidence: z
    .array(
      z.object({
        path: z.string().min(1).max(500),
        explanation: z.string().min(1).max(1_000).describe(
          `One complete sentence of at most ${EVIDENCE_VISIBLE_LENGTH} characters. Longer text is cut short in the published review.`,
        ),
      }),
    )
    .max(10),
  findings: riskFindingsSchema,
  surfaceAssessments: z
    .array(
      z.object({
        code: z.string().min(1).max(80).describe("A code from get_pr_risk_context surfacesToAssess."),
        changesProtection: z.boolean().describe("True when this diff changes what the surface protects: who can reach or do what, billing/identity writes, secrets, or runtime/job behavior. False only when you read the changed lines and they leave that protection as it was."),
        explanation: z.string().trim().min(1).max(300).describe("One sentence naming the changed lines and why protection is or is not affected."),
      }),
    )
    .max(12)
    .default([])
    .describe("One entry per surface in surfacesToAssess, answering its question. The decision is refused until every surface has an answer."),
  reviewFocus: z
    .array(
      z.object({
        path: z.string().min(1).max(500),
        line: z.number().int().min(1).describe("Line number on the new side of the diff (a changed or context line)."),
        why: z.string().trim().min(1).max(300).describe("One sentence: what a human should check on this line and why."),
      }),
    )
    .max(5)
    .default([])
    .describe("When the PR will need a human (a medium/high consequence, a surface that changes what it protects, or a finding), name the exact changed lines that drive it. They are posted as inline review comments. Leave empty for a clean low-risk change."),
});

export type RiskDecisionInput = z.infer<typeof riskDecisionInputSchema>;
