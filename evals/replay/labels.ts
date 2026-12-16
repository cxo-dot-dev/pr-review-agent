import type { ReplayLabel } from "./types";

/**
 * Ground truth for the replay set: merged PRs from your own repository with the
 * verdict you wanted. Scoring reads this file at summary time, so a corrected label
 * rescores saved runs without calling any model again.
 *
 * "approve" means the agent may approve on its own once every other gate passes,
 * including the preview check for UI changes (the replay does not run the preview).
 *
 * Example:
 *   { pullNumber: 123, band: "low", disposition: "approve", source: "human-outcome", note: "Copy change." },
 */
export const REPLAY_LABELS: readonly ReplayLabel[] = [];

export function acceptableBands(label: ReplayLabel): readonly string[] {
  return [...new Set([label.band, ...(label.acceptableBands ?? [])])];
}
