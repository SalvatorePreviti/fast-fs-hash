/**
 * Child vitest config used by the parent harness in `../../integration.test.ts`: two bundles, cache on, whose
 * packages the harness edits, breaks or removes between runs that share vitest's module cache.
 */

import path from "node:path";

import { defineConfig } from "vite-plus";

import { precooked } from "../../../../packages/vite-plugin-precooked/src/index.ts";

const root = process.env.PRECOOKED_FIXTURE_ROOT as string;

export default defineConfig({
  root,
  plugins: [
    precooked({
      id: "startup-check",
      cacheDir: path.join(root, "precooked-cache"),
      bundles: [
        {
          name: "lib",
          entries: { "edited-lib": path.join(root, "node_modules/edited-lib/index.mjs") },
          watch: false,
          // PRECOOKED_SLOW_BUILD: a build slower than the workers' start, so a run that does not wait for it fails.
          rolldown: (options) => ({
            ...options,
            plugins: [
              options.plugins,
              {
                name: "slow",
                buildStart: () =>
                  process.env.PRECOOKED_SLOW_BUILD ? new Promise((done) => setTimeout(done, 1500)) : undefined,
              },
            ],
          }),
        },
        { name: "other", entries: { "other-lib": path.join(root, "node_modules/other-lib/index.mjs") }, watch: false },
      ],
    }),
  ],
  test: {
    include: [process.env.PRECOOKED_SPEC ?? "*.spec.mjs"],
    watch: false,
    reporters: ["default"],
    fsModuleCache: true,
    fsModuleCachePath: path.join(root, "module-cache"),
    server: { deps: { inline: [/edited-lib/, /other-lib/] } },
  },
});
