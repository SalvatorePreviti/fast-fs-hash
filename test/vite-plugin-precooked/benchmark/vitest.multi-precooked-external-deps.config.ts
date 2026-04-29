/**
 * Multi-bundle benchmark: jsdom + date-fns precooked. jsdom's heaviest
 * transitive deps (tough-cookie, undici, parse5, css-tree, etc.) are
 * marked external — the merged chunk only contains jsdom's own source +
 * runtime `__require()` calls for those deps. version-sensitive
 * transitives like `whatwg-mimetype` (jsdom ships its own nested @5)
 * stay bundled, since externalizing them would resolve to the wrong
 * top-level copy at runtime.
 *
 * Hypothesis: cherry-picking which transitives to externalize shrinks
 * the merged chunk dramatically while still working.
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
    // Cherry-pick: heavy + safe-to-resolve-at-runtime deps are external;
    // version-sensitive deps stay bundled (e.g. whatwg-mimetype, since
    // jsdom ships @5 nested but the host project may have @3).
    transitivePackages: (id) => {
      const heavy = new Set([
        "tough-cookie",
        "undici",
        "parse5",
        "css-tree",
        "saxes",
        "lru-cache",
        "html-encoding-sniffer",
      ]);
      if (heavy.has(id)) {
        return "external";
      }
      return undefined;
    },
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
