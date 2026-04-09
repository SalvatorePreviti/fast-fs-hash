/**
 * Vitest config for benchmark: plugin with virtualize mode.
 * The fuse plugin builds chunky-pkg in-memory (same as bundle mode) but
 * without writing any cache or output files to disk.
 * Each test file runs in an isolated worker (`isolate: true`, the default).
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { FusedPackage } from "../../packages/vite-plugin-fuse/src/core/FusedPackage";
import { ViteFuse } from "../../packages/vite-plugin-fuse/src/index";
import { BENCH_VITEST_PLUGIN_DIR, CHUNKY_PKG_DIR } from "../helpers";

export default defineConfig({
  plugins: [
    new ViteFuse({
      bundles: [
        new FusedPackage({
          name: "chunky-pkg",
          subpaths: false,
          entryPoint: path.join(CHUNKY_PKG_DIR, "src", "index.js"),
          mode: "virtualize",
          internal: ["date-fns"],
        }),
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
