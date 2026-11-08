/**
 * Child vitest config used by the parent harness in `../../integration.test.ts`: a project whose package
 * the harness edits between two runs that share vitest's module cache and one bundle cache.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import { precooked } from "../../../../packages/vite-plugin-precooked/src/index.ts";

const root = process.env.PRECOOKED_FIXTURE_ROOT as string;

export default defineConfig({
  root,
  plugins: [
    precooked({
      id: "module-cache-rebuild",
      cacheDir: path.join(root, "precooked-cache"),
      bundles: [
        {
          name: "lib",
          entries: { "rebuilt-lib": path.join(root, "node_modules/rebuilt-lib/index.mjs") },
          subpaths: true,
          cache: false,
          watch: false,
        },
      ],
    }),
  ],
  test: {
    include: ["*.spec.mjs"],
    watch: false,
    reporters: ["default"],
    fsModuleCache: true,
    fsModuleCachePath: path.join(root, "module-cache"),
    // As in `../cross-bundle/vitest.config.ts`: the fixture package lives inside `node_modules`.
    server: { deps: { inline: [/rebuilt-lib/] } },
  },
});
