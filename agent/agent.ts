import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  model: defineDynamic({
    fallback: "anthropic/claude-sonnet-5.5",
    events: {
      // Model evals (evals/replay) run one candidate per eval run. Production never
      // sets the variable, so it always uses the fallback.
      "session.started": () => process.env.ENG_AGENT_EVAL_MODEL?.trim() || null,
    },
  }),
  // AI Gateway's context window for this model; keeps offline builds deterministic.
  // Update this value together with the model when selecting a different model.
  modelContextWindowTokens: 1_000_000,
  reasoning: "high",
  limits: {
    // Token caps use eve's defaults (40M input, no output cap). Each PR review
    // runs in its own session (see channels/github-pr.ts), so they bound one review.
    sessionTimeoutMs: 14 * 24 * 60 * 60 * 1_000,
  },
});
