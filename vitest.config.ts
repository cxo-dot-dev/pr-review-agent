import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./tests/setup.ts"],
    coverage: { reporter: ["text", "json", "html"] },
    include: ["tests/**/*.test.ts"],
  },
});
