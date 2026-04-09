/**
 * Vitest config for integration tests.
 *
 * Uses ViteFuse as a real Vite plugin so that bare imports like
 * `import { add } from "simple-pkg"` are resolved and built by the plugin
 * at vitest startup — exactly as a real consumer would experience.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { FusedPackage } from "../../packages/vite-plugin-fuse/src/core/FusedPackage";
import { ViteFuse } from "../../packages/vite-plugin-fuse/src/index";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "../fixtures");
const SIMPLE_PKG_DIR = path.join(FIXTURES_DIR, "simple-pkg");
const CJS_PKG_A_DIR = path.join(FIXTURES_DIR, "cjs-pkg-a");
const CJS_PKG_B_DIR = path.join(FIXTURES_DIR, "cjs-pkg-b");
const ESM_META_PKG_DIR = path.join(FIXTURES_DIR, "esm-meta-pkg");
const TS_PKG_DIR = path.join(FIXTURES_DIR, "ts-pkg");

export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    extensions: [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".cts", ".cjs"],
  },
  plugins: [
    new ViteFuse({
      bundles: [
        new FusedPackage({
          name: "simple-pkg",
          subpaths: true,
          subpathsPackageExports: true,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
        }),
        new FusedPackage({ name: "react", subpaths: false }),
        new FusedPackage({
          name: "cjs-pkg-a",
          subpaths: false,
          entryPoint: path.join(CJS_PKG_A_DIR, "index.cjs"),
          platform: "node",
          preservePaths: true,
        }),
        new FusedPackage({
          name: "cjs-pkg-b",
          subpaths: false,
          entryPoint: path.join(CJS_PKG_B_DIR, "index.cjs"),
          platform: "node",
          preservePaths: true,
        }),
        new FusedPackage({
          name: "esm-meta-pkg",
          subpaths: false,
          entryPoint: path.join(ESM_META_PKG_DIR, "index.mjs"),
          platform: "node",
          preservePaths: true,
        }),
        new FusedPackage({
          name: "ts-pkg",
          subpaths: false,
          entryPoint: path.join(TS_PKG_DIR, "src", "index.ts"),
          platform: "node",
          preservePaths: true,
        }),
      ],
      outDir: path.join(FIXTURES_DIR, "..", "tmp", "integration-cache"),
      // Automatically invalidate the cache when any fixture source changes.
      cacheInvalidationGlobs: [
        path.join(FIXTURES_DIR, "simple-pkg", "**"),
        path.join(FIXTURES_DIR, "cjs-pkg-a", "**"),
        path.join(FIXTURES_DIR, "cjs-pkg-b", "**"),
        path.join(FIXTURES_DIR, "esm-meta-pkg", "**"),
        path.join(FIXTURES_DIR, "ts-pkg", "**"),
      ],
    }).plugin,
  ],
  test: {
    include: ["*.test.ts"],
    watch: false,
  },
});
