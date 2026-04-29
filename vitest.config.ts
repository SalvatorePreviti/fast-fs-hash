import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    extensions: [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".cts", ".cjs"],
    alias: {
      // During local development and tests, resolve the package name directly to source
      // so we don't need a build step and don't pick up a stale dist/.
      "vite-plugin-fuse": path.resolve(import.meta.dirname, "packages/vite-plugin-fuse/src/index.ts"),
      "vite-plugin-precooked": path.resolve(import.meta.dirname, "packages/vite-plugin-precooked/src/index.ts"),
    },
  },
  test: {
    globals: true,
    include: ["test/**/*.test.ts"],
    exclude: ["test/**/benchmark/**", "test/**/integration/**"],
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
