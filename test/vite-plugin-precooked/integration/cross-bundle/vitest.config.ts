/**
 * Child vitest config used by the parent harness in `../../integration.test.ts`.
 *
 * A real vitest process rather than `runnerImport`, because the question is which module REGISTRY each
 * route lands in: an artifact reached as a file is node's, one reached through the plugin is the
 * runner's, and `runnerImport` resolves that differently from the runner a test file actually runs on.
 * `PRECOOKED_POOL` runs the same file on both pools, which is the other half of the same question.
 * `PRECOOKED_FS_MODULE_CACHE` (vitest's module cache, off when unset) and a stable `PRECOOKED_CACHE_DIR` are the rest.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { precooked } from "../../../../packages/vite-plugin-precooked/src/index.ts";
import { cacheDirFor } from "../../_cache-dir.ts";

const fixtures = path.resolve(import.meta.dirname, "../../fixtures/cross-bundle-deep");
const pool = process.env.PRECOOKED_POOL === "forks" ? "forks" : "threads";
const fsModuleCachePath = process.env.PRECOOKED_FS_MODULE_CACHE;

export default defineConfig({
  root: fixtures,
  plugins: [
    precooked({
      id: `cross-bundle-${pool}`,
      cacheDir: process.env.PRECOOKED_CACHE_DIR ?? cacheDirFor(`integration-cross-bundle-${pool}`),
      bundles: [
        // `subpaths` on BOTH: the owner needs it to name the module a sibling asks for, and the middle
        // bundle needs it to be reachable by a subpath itself.
        {
          name: "lib",
          entries: { "deep-lib": path.join(fixtures, "node_modules/deep-lib/index.mjs") },
          subpaths: true,
          cache: false,
          watch: false,
        },
        {
          name: "mid",
          entries: { "mid-lib": path.join(fixtures, "node_modules/mid-lib/index.mjs") },
          subpaths: true,
          cache: false,
          watch: false,
        },
      ],
    }),
  ],
  test: {
    include: ["*.spec.ts"],
    watch: false,
    pool,
    reporters: ["default"],
    fsModuleCache: fsModuleCachePath !== undefined,
    ...(fsModuleCachePath !== undefined ? { fsModuleCachePath } : {}),
    // Only so the raw-PATH route reaches a plugin at all: vitest externalizes a path inside
    // `node_modules` to node before any `load` hook runs, and these fixtures live there. Real source
    // trees do not need it — the other four routes are bare specifiers and are unaffected either way.
    server: { deps: { inline: [/deep-lib/, /mid-lib/] } },
  },
});
