/**
 * Multi-bundle bench: date-fns AND jsdom precooked into two separate
 * bundles, served to every isolated worker as virtual modules. Cache off
 * — measures the cold-build cost across multiple bundles in one handle.
 *
 * `transitivePackages: "bundle"` is pinned (overriding the new "external"
 * default) so this bench measures the **fully-bundled** path; the
 * `external` variant lives in `vitest.multi-precooked-external-deps.config.ts`.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { definePrecookedBundles, precooked } from "../../../packages/vite-plugin-precooked/src/index.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const dateFnsEntry = path.join(repoRoot, "node_modules", "date-fns", "index.js");
const jsdomEntry = path.join(repoRoot, "node_modules", "jsdom", "lib", "api.js");

const handle = definePrecookedBundles(
  [
    {
      name: "date-fns",
      entries: { "date-fns": dateFnsEntry },
      cache: false,
      watch: false,
      transitivePackages: "bundle",
    },
    {
      name: "jsdom",
      entries: { jsdom: jsdomEntry },
      cache: false,
      watch: false,
      transitivePackages: "bundle",
    },
  ],
  { id: "bench-multi" }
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
