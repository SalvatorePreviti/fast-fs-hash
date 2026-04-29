/**
 * Child vitest config used by the parent harness in
 * `../integration.test.ts`. Registers `precooked()` for the
 * `throwing-pkg` fixture so the child's static `import` flows through
 * the real plugin pipeline at vitest startup — the only path that
 * exercises V8's source-map machinery against our bundled output.
 *
 * `runnerImport`-based tests in the rest of this suite don't apply
 * load-hook source maps to V8 stack frames, so end-to-end stack-trace
 * correctness can only be proven by running the plugin inside a real
 * vitest process. The parent test spawns this config via `execSync`.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { precooked } from "../../../packages/vite-plugin-precooked/src/index";

const fixtureEntry = path.resolve(import.meta.dirname, "../fixtures/throwing-pkg/index.mjs");

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    precooked({
      bundles: [
        {
          name: "throws",
          entries: { "@precooked-fixtures/throwing-pkg": fixtureEntry },
          cache: false,
          watch: false,
        },
      ],
    }),
  ],
  test: {
    include: ["*.test.ts"],
    watch: false,
    reporters: ["default"],
  },
});
