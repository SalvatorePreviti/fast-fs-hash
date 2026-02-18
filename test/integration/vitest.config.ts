/**
 * Vitest config for integration tests.
 *
 * Uses ViteFuse as a real Vite plugin so that bare imports like
 * `import { add } from "simple-pkg"` are resolved and built by the plugin
 * at vitest startup — exactly as a real consumer would experience.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { ViteFuse } from "../../packages/vite-plugin-fuse/src/index";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "../fixtures");
const SIMPLE_PKG_DIR = path.join(FIXTURES_DIR, "simple-pkg");
const CJS_PKG_A_DIR = path.join(FIXTURES_DIR, "cjs-pkg-a");
const CJS_PKG_B_DIR = path.join(FIXTURES_DIR, "cjs-pkg-b");

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    new ViteFuse({
      packages: [
        {
          name: "simple-pkg",
          subpaths: true,
          subpathsPackageExports: true,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.js"),
        },
        { name: "react", subpaths: false },
        {
          name: "cjs-pkg-a",
          subpaths: false,
          entryPoint: path.join(CJS_PKG_A_DIR, "index.cjs"),
          platform: "node",
        },
        {
          name: "cjs-pkg-b",
          subpaths: false,
          entryPoint: path.join(CJS_PKG_B_DIR, "index.cjs"),
          platform: "node",
        },
      ],
      cacheDir: path.join(FIXTURES_DIR, "integration-cache"),
    }).plugin,
  ],
  test: {
    include: ["*.test.ts"],
    watch: false,
  },
});
