import { defineSandbox } from "eve/sandbox";
import { vercel } from "eve/sandbox/vercel";
import { BASE_SANDBOX_NETWORK_POLICY } from "./lib/sandbox-policy";

export default defineSandbox({
  backend: vercel({
    networkPolicy: BASE_SANDBOX_NETWORK_POLICY,
  }),
  async onSession({ use }) {
    const sandbox = await use();
    const result = await sandbox.run({
      command: "git config --global --replace-all safe.directory /workspace",
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `Could not configure the sandbox checkout directory as safe: ${result.stderr || result.stdout}`,
      );
    }
  },
});
