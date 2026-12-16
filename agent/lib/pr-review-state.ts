import { defineState } from "eve/context";
import type { OperationEvidence } from "./operation-evidence";
import type { OperationTriage } from "./operation-triage";
import type { PreviewCheckReport } from "./preview-report";

export const prReviewState = defineState("pr-review-agent.operation-review.v1", () => ({
  evidence: null as OperationEvidence | null,
  triage: null as OperationTriage | null,
  /** Preview screenshots/video for one head; older sessions may lack the field. */
  preview: null as PreviewCheckReport | null,
}));
