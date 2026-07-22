import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    extensions: [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".cts", ".cjs"],
    alias: {
      // During local development and tests, resolve the package name directly to source
      // so we don't need a build step and don't pick up a stale dist/.
      "vite-plugin-precooked": path.resolve(import.meta.dirname, "packages/vite-plugin-precooked/src/index.ts"),
    },
  },
  test: {
    globals: true,
    include: ["test/**/*.test.ts"],
    exclude: ["test/**/benchmark/**", "test/**/integration/**", "test/**/browser/**"],
    env: {
      // Disable CI detection so cache is always enabled during tests.
      CI: "",
    },
    watch: false,
    reporters: ["default"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: ["packages/vite-plugin-precooked/src/**"],
      exclude: ["**/*.test.ts", "**/*.config.ts", "**/setup-source-maps.mjs"],
      // Coverage floor. Set ~2 points below current baseline so it
      // bites only on regression. Bump upward as the suite grows;
      // never bump downward without a written reason in the commit
      // message.
      thresholds: {
        lines: 85,
        functions: 84,
        branches: 72,
        statements: 86,
      },
    },
  },
});
