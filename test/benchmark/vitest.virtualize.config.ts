/**
 * Vitest config for benchmark: plugin with virtualize mode.
 * The fuse plugin builds chunky-pkg in-memory (same as bundle mode) but
 * without writing any cache or output files to disk.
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
          mode: "virtualize",
          // Embed date-fns into the bundle (overrides default bare-specifier externalization).
          external: { "date-fns": false },
        },
      ],
      cache: false,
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
