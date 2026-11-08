/**
 * Child vitest config used by the parent harness in `../../integration.test.ts`: a project that aliases a
 * declared package back to its own source while the plugin still declares it.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { precooked } from "../../../../packages/vite-plugin-precooked/src/index.ts";
import { cacheDirFor } from "../../_cache-dir.ts";

const fixtures = path.resolve(import.meta.dirname, "../../fixtures/cross-bundle-deep");
const deepLibEntry = path.join(fixtures, "node_modules/deep-lib/index.mjs");

export default defineConfig({
  root: fixtures,
  resolve: { alias: { "deep-lib": deepLibEntry } },
  plugins: [
    precooked({
      id: "alias-source",
      cacheDir: cacheDirFor("integration-alias-source"),
      // The alias is the point of this project, so the warning about it is expected.
      logger: { warn() {} },
      bundles: [{ name: "lib", entries: { "deep-lib": deepLibEntry }, subpaths: true, cache: false, watch: false }],
    }),
  ],
  test: {
    include: ["alias-source/*.spec.ts"],
    watch: false,
    reporters: ["default"],
    // Each run's bundle cache dir is per process, so vitest's module cache could never reuse an entry.
    fsModuleCache: false,
    // As in `../cross-bundle/vitest.config.ts`: these fixtures live inside `node_modules`.
    server: { deps: { inline: [/deep-lib/] } },
  },
});
