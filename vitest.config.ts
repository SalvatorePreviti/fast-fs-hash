import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    include: ["test/**/*.test.ts"],
    exclude: ["test/benchmark/**", "test/integration/**"],
    globalSetup: ["test/setup-fixtures.ts"],
    env: {
      // Disable CI detection so cache is always enabled during tests.
      CI: "",
    },
    watch: false,
    reporters: ["default"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      exclude: ["node_modules/**", "dist/**", "packages/**/dist/**", "**/*.test.ts", "**/*.config.ts"],
    },
  },
});
