import path from "node:path";
import { ViteFuse } from "vite-plugin-fuse";
import { defineConfig } from "vitest/config";

const libDir = path.resolve(import.meta.dirname, "lib");

const preBundler = new ViteFuse({
  packages: [
    {
      name: "smoke-test-lib",
      entryPoint: path.join(libDir, "index.js"),
    },
  ],
  cacheDir: false,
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
