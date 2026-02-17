import path from "node:path";
import { VitePreBundle } from "vite-plugin-pre-bundle";
import { defineConfig } from "vitest/config";

const libDir = path.resolve(import.meta.dirname, "lib");

const preBundler = new VitePreBundle({
  packages: [
    {
      name: "smoke-test-lib",
      entryPoint: path.join(libDir, "index.js"),
    },
  ],
  cacheDir: false,
  logger: null,
});

export default defineConfig({
  root: import.meta.dirname,
  logLevel: "warn",
  plugins: [preBundler.plugin],
  test: {
    include: ["smoke.test.mjs"],
    watch: false,
  },
});
