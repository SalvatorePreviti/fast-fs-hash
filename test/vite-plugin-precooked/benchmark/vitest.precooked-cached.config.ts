/**
 * Plugin enabled with the disk cache ON. The bench harness pre-warms this
 * config before timing, so the timed iterations measure cache-hit cost
 * (stat-only validation + cached payload load — no rolldown invocation).
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { definePrecookedBundles, precooked } from "../../../packages/vite-plugin-precooked/src/index";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const dateFnsEntry = path.join(repoRoot, "node_modules", "date-fns", "index.js");
// Dedicated cache dir so this bench's cache state is isolated from
// production runs and from the other benches.
const cacheDir = path.join(repoRoot, "node_modules", ".vite", "precooked-bench-cached");

const handle = definePrecookedBundles(
  [
    {
      name: "date-fns",
      entries: { "date-fns": dateFnsEntry },
      cache: true,
      watch: false,
    },
  ],
  { cacheDir }
);

export default defineConfig({
  plugins: [precooked({ bundles: handle })],
  test: {
    include: ["test/vite-plugin-precooked/benchmark/fixtures/**/*.test.mjs"],
    isolate: true,
    watch: false,
    reporters: ["default"],
  },
});
