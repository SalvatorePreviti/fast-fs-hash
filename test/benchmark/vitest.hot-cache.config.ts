/**
 * Vitest config for benchmark: plugin with hot cache.
 * The fuse plugin serves chunky-pkg from a warm `.fuse` cache.
 * Each test file runs in an isolated worker (`isolate: true`, the default).
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { FusedPackage } from "../../packages/vite-plugin-fuse/src/core/FusedPackage";
import { ViteFuse } from "../../packages/vite-plugin-fuse/src/index";
import { BENCH_VITEST_PLUGIN_DIR, CHUNKY_PKG_DIR } from "../helpers";

const BENCH_CACHE_DIR = path.resolve(import.meta.dirname, "..", "tmp", "bench");

export default defineConfig({
  plugins: [
    new ViteFuse({
      bundles: [
        new FusedPackage({
          name: "chunky-pkg",
          subpaths: false,
          entryPoint: path.join(CHUNKY_PKG_DIR, "src", "index.js"),
          internal: ["date-fns"],
        }),
      ],
      cache: true,
      cacheDir: BENCH_CACHE_DIR,
      cacheInvalidationGlobs: [path.join(CHUNKY_PKG_DIR, "**"), path.join(BENCH_VITEST_PLUGIN_DIR, "**")],
    }).plugin,
  ],
  test: {
    include: ["test/fixtures/bench-vitest-plugin/**/*.test.mjs"],
    isolate: true,
    watch: false,
    reporters: ["default"],
    env: {
      CI: "", // ensure CI detection doesn't disable cache
    },
  },
});
