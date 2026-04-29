/**
 * Multi-bundle benchmark: jsdom + date-fns precooked. ALL of jsdom's
 * npm transitive deps are external — the merged chunk only contains
 * jsdom's own source + runtime `__require("/abs/path/...")` calls for
 * the deps.
 *
 * The plugin resolves bare specifiers at build time against the
 * importer's location, so even nested `node_modules` copies (jsdom
 * ships its own `whatwg-mimetype@5`) are loaded correctly at runtime.
 *
 * Hypothesis: pushing transitives to runtime require — relying on
 * Node's lazy CJS caching — beats bundling for huge dep trees.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { definePrecookedBundles, precooked } from "../../../packages/vite-plugin-precooked/src/index";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const dateFnsEntry = path.join(repoRoot, "node_modules", "date-fns", "index.js");
const jsdomEntry = path.join(repoRoot, "node_modules", "jsdom", "lib", "api.js");

const handle = definePrecookedBundles([
  {
    name: "date-fns",
    entries: { "date-fns": dateFnsEntry },
    cache: false,
    watch: false,
  },
  {
    name: "jsdom",
    entries: { jsdom: jsdomEntry },
    cache: false,
    watch: false,
    transitivePackages: "external",
  },
]);

export default defineConfig({
  plugins: [precooked({ bundles: handle })],
  test: {
    include: ["test/vite-plugin-precooked/benchmark/fixtures-multi/**/*.test.mjs"],
    isolate: true,
    watch: false,
    reporters: ["default"],
  },
});
