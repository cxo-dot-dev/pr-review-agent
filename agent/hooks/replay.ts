import { defineHook } from "eve/hooks";
import { REPLAY_CASE_MARKER, recordReplaySession, replayDirectory } from "../lib/replay";

/**
 * Offline replay for model evals. Inactive unless ENG_AGENT_REPLAY_DIR is set
 * (only `npm run eval:replay` sets it). When an inbound message names a recorded
 * case, remembers it for the session so get_pr_risk_context and
 * submit_pr_risk_decision serve the recorded PR and publish nothing.
 */
export default defineHook({
  events: {
    "message.received"(event, ctx) {
      if (!replayDirectory()) return;
      const match = JSON.stringify(event.data ?? {}).match(REPLAY_CASE_MARKER);
      if (match) recordReplaySession(ctx.session.id, Number(match[1]));
    },
  },
});
