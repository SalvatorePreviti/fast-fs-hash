/**
 * Plugin enabled. date-fns is precooked once in the parent vitest process
 * and served to each isolated worker as a virtual module — workers never
 * read date-fns from `node_modules`.
 *
 * Cache disabled so the bench measures the cold build path. Pre-warm runs
 * (handled by the bench harness) make sure the build cost is amortized
 * before timing.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { definePrecookedBundles, precooked } from "../../../packages/vite-plugin-precooked/src/index.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const dateFnsEntry = path.join(repoRoot, "node_modules", "date-fns", "index.js");

const handle = definePrecookedBundles(
  [
    {
      name: "date-fns",
      entries: { "date-fns": dateFnsEntry },
      cache: false,
      watch: false,
    },
  ],
  { id: "bench" }
);

export default defineConfig({
  plugins: [precooked({ handle })],
  test: {
    include: ["test/vite-plugin-precooked/benchmark/fixtures/**/*.test.mjs"],
    isolate: true,
    watch: false,
    reporters: ["default"],
  },
});
