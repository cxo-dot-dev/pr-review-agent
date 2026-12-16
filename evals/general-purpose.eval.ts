import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";

export default defineEval({
  description: "The root agent presents itself as a general MyApp engineering agent.",
  tags: ["smoke"],
  async test(t) {
    await t.send("Briefly explain what you can help MyApp engineers with.");
    t.succeeded();
    t.check(t.reply, includes(/engineering|repository|pull request/i));
  },
});
