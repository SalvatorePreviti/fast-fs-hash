/**
 * Vitest config for integration tests.
 *
 * Uses VitePreBundle as a real Vite plugin so that bare imports like
 * `import { add } from "simple-pkg"` are resolved and built by the plugin
 * at vitest startup — exactly as a real consumer would experience.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { VitePreBundle } from "../../packages/vite-plugin-pre-bundle/src/index";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "../fixtures");
const SIMPLE_PKG_DIR = path.join(FIXTURES_DIR, "simple-pkg");

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    new VitePreBundle({
      packages: [
        {
          name: "simple-pkg",
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.js"),
        },
        { name: "react" },
      ],
      cacheDir: path.join(FIXTURES_DIR, "integration-cache"),
      logger: null,
    }).plugin,
  ],
  test: {
    include: ["*.test.ts"],
    watch: false,
  },
});
