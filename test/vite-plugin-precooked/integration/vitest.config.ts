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
import { precooked } from "../../../packages/vite-plugin-precooked/src/index.ts";
import { cacheDirFor } from "../_cache-dir.ts";

const fixturesDir = path.resolve(import.meta.dirname, "../fixtures");
const mjsFixtureEntry = path.join(fixturesDir, "throwing-pkg/index.mjs");
const tsFixtureEntry = path.join(fixturesDir, "ts-throwing-pkg/index.ts");

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    precooked({
      id: "integration",
      cacheDir: cacheDirFor("integration"),
      bundles: [
        {
          name: "throws",
          entries: { "@precooked-fixtures/throwing-pkg": mjsFixtureEntry },
          cache: false,
          watch: false,
        },
        {
          name: "ts-throws",
          entries: { "@precooked-fixtures/ts-throwing-pkg": tsFixtureEntry },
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
    // Each run's bundle cache dir is per process, so vitest's module cache could never reuse an entry.
    fsModuleCache: false,
  },
});
