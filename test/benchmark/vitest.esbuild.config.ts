/**
 * Vitest config for benchmark: plugin with esbuild bundler, no cache.
 * Uses esbuild's build() API directly instead of Vite/Rollup for faster bundling.
 * Each test file runs in an isolated worker (`isolate: true`, the default).
 */

import path from "node:path";
import { ViteFuse } from "vite-plugin-fuse";
import { defineConfig } from "vitest/config";
import { BENCH_VITEST_PLUGIN_DIR, CHUNKY_PKG_DIR } from "../helpers";

export default defineConfig({
  plugins: [
    new ViteFuse({
      packages: [
        {
          name: "chunky-pkg",
          subpaths: false,
          entryPoint: path.join(CHUNKY_PKG_DIR, "src", "index.js"),
          internal: ["date-fns"],
        },
      ],
      cache: false,
      bundler: "esbuild",
      cacheInvalidationGlobs: [path.join(CHUNKY_PKG_DIR, "**"), path.join(BENCH_VITEST_PLUGIN_DIR, "**")],
    }).plugin,
  ],
  test: {
    include: ["test/fixtures/bench-vitest-plugin/**/*.test.mjs"],
    isolate: true,
    watch: false,
    reporters: ["default"],
  },
});
