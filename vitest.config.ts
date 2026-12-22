import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    exclude: ["siblings/**", "node_modules/**"],
    globalSetup: ["test/fixtures/install-opencode.ts"],
    fileParallelism: false,
  },
});
