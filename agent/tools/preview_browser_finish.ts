import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { previewCheckConfig } from "../lib/config";
import { finishPreviewBrowser, previewBrowserState, previewFinishSchema } from "../lib/preview-browser";

export default defineTool({
  description: "Close the preview browser and attach its evidence to this head's review: the screenshots you saved, grouped by flow, browser errors, and a recording (GIF linking to MP4). Say whether sign-in worked and how each planned flow went: passed (you saw the change work), failed (you reached it and it did not), or unreachable. Unreachable is allowed only after you tried to create what the flow needs, and needs `blocker` and `tried`; missing test data is never the reason. For a customer-facing change this is the verification: automatic approval needs sign-in and every flow to pass. It never changes the risk.",
  inputSchema: previewFinishSchema,
  approval: never(),
  async execute(input, ctx) {
    const active = previewBrowserState.get().active;
    if (!active) return { status: "not_open", reason: "No preview browser is open." };
    const config = previewCheckConfig();
    const sha = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7);
    return finishPreviewBrowser({
      sandbox: await ctx.getSandbox(),
      active,
      summary: input,
      blobToken: config.blobToken,
      retentionDays: config.retentionDays,
      ...(sha ? { buildTag: ` [agent ${sha}]` } : {}),
      ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
    });
  },
});
