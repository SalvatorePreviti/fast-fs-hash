/**
 * Vitest config for benchmark: plugin with hot cache.
 * The fuse plugin serves chunky-pkg from a warm `.fuse` cache.
 * Each test file runs in an isolated worker (`isolate: true`, the default).
 */

import path from "node:path";
import { ViteFuse } from "vite-plugin-fuse";
import { defineConfig } from "vitest/config";
import { BENCH_VITEST_PLUGIN_DIR, CHUNKY_PKG_DIR } from "../helpers";

const BENCH_CACHE_DIR = path.resolve(import.meta.dirname, "..", "tmp", "bench");

export default defineConfig({
  plugins: [
    new ViteFuse({
      packages: [
        {
          name: "chunky-pkg",
          subpaths: false,
          entryPoint: path.join(CHUNKY_PKG_DIR, "src", "index.js"),
          // Embed date-fns into the bundle (overrides default bare-specifier externalization).
          external: { "date-fns": false },
        },
      ],
      cache: true,
      cacheDir: BENCH_CACHE_DIR,
      cacheCompressionLevel: 0,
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
