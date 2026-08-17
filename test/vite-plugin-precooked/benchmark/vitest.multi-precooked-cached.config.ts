/**
 * Multi-bundle benchmark with disk cache ENABLED. The bench harness
 * pre-warms this config before timing, so the timed iterations measure
 * cache-hit cost (FileHashCache stat-only validation + payload load) —
 * not the cold rolldown build. This is the realistic vitest-watch /
 * repeated-CI scenario.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { definePrecookedBundles, precooked } from "../../../packages/vite-plugin-precooked/src/index.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const dateFnsEntry = path.join(repoRoot, "node_modules", "date-fns", "index.js");
const jsdomEntry = path.join(repoRoot, "node_modules", "jsdom", "lib", "api.js");
const cacheDir = path.join(repoRoot, "node_modules", ".precooked-bench-multi-cached");

const handle = definePrecookedBundles(
  [
    // Pin transitivePackages: "bundle" so this cached-variant bench
    // measures the same fully-bundled shape as `vitest.multi-precooked.config.ts`.
    {
      name: "date-fns",
      entries: { "date-fns": dateFnsEntry },
      cache: true,
      watch: false,
      transitivePackages: "bundle",
    },
    {
      name: "jsdom",
      entries: { jsdom: jsdomEntry },
      cache: true,
      watch: false,
      transitivePackages: "bundle",
    },
  ],
  { id: "bench-multi-cached", cacheDir }
);

export default defineConfig({
  plugins: [precooked({ handle })],
  test: {
    include: ["test/vite-plugin-precooked/benchmark/fixtures-multi/**/*.test.mjs"],
    isolate: true,
    watch: false,
    reporters: ["default"],
  },
});
