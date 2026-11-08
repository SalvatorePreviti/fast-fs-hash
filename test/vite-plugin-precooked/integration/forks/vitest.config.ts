/**
 * Child vitest config used by the parent harness in `../../integration.test.ts`, on the **forks**
 * pool — vitest's own default, and the one pool where the worker runtime cannot be reached by any
 * in-process channel: a fork is a separate process with a copy of the environment taken at spawn.
 */

import path from "node:path";
import { defineConfig } from "vitest/config";
import {
  definePrecookedBundles,
  precooked,
  precookedSetup,
} from "../../../../packages/vite-plugin-precooked/src/index.ts";
import { cacheDirFor } from "../../_cache-dir.ts";

const fixtures = path.resolve(import.meta.dirname, "../../fixtures");

const handle = definePrecookedBundles(
  [
    {
      name: "forks",
      entries: {
        "@precooked-fixtures/throwing-pkg": path.join(fixtures, "throwing-pkg/index.mjs"),
        "#forks-setup": path.resolve(import.meta.dirname, "setup.ts"),
      },
      cache: false,
      watch: false,
    },
  ],
  { id: "forks", cacheDir: cacheDirFor("integration-forks"), registerHooks: true }
);

export default defineConfig({
  root: import.meta.dirname,
  plugins: [precooked({ handle })],
  test: {
    include: ["*.test.ts"],
    watch: false,
    pool: "forks",
    setupFiles: precookedSetup(handle, "#forks-setup"),
    reporters: ["default"],
    // Each run's bundle cache dir is per process, so vitest's module cache could never reuse an entry.
    fsModuleCache: false,
  },
});
