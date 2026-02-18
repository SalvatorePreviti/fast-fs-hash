/**
 * Vitest config for benchmark: plugin with hot cache.
 * The fuse plugin serves chunky-pkg from a warm `.fuse` cache.
 * Each test file runs in an isolated worker (`isolate: true`, the default).
 */

import path from "node:path";
import { ViteFuse } from "vite-plugin-fuse";
import { defineConfig } from "vitest/config";
import { CHUNKY_PKG_DIR } from "../setup-fixtures";

export default defineConfig({
  plugins: [
    new ViteFuse({
      packages: [
        {
          name: "chunky-pkg",
          subpaths: false,
          entryPoint: path.join(CHUNKY_PKG_DIR, "src", "index.js"),
        },
      ],
      cache: true,
    }).plugin,
  ],
  test: {
    include: ["test/fixtures/bench-vitest-plugin/**/*.test.mjs"],
    isolate: true,
    watch: false,
    reporters: ["default"],
    globalSetup: ["test/setup-fixtures.ts"],
    env: {
      CI: "", // ensure CI detection doesn't disable cache
    },
  },
});
