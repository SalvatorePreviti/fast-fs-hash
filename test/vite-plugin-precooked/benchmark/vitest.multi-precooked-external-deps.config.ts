/**
 * Multi-bundle benchmark: jsdom + date-fns precooked, transitives left
 * external (the new default). The merged chunk only contains the
 * entry's own source + runtime `__require("/abs/path/...")` calls for
 * the deps. Hugely smaller bundle than the bundled-transitives variant
 * for jsdom-class packages → much smaller IPC payload to workers.
 *
 * The plugin resolves bare specifiers at build time against the
 * importer's location, so even nested `node_modules` copies (jsdom
 * ships its own `whatwg-mimetype@5`) are loaded correctly at runtime.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { definePrecookedBundles, precooked } from "../../../packages/vite-plugin-precooked/src/index.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const dateFnsEntry = path.join(repoRoot, "node_modules", "date-fns", "index.js");
const jsdomEntry = path.join(repoRoot, "node_modules", "jsdom", "lib", "api.js");

// transitivePackages omitted — defaults to "external" everywhere.
const handle = definePrecookedBundles(
  [
    { name: "date-fns", entries: { "date-fns": dateFnsEntry }, cache: false, watch: false },
    { name: "jsdom", entries: { jsdom: jsdomEntry }, cache: false, watch: false },
  ],
  { id: "bench-multi-external" }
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
