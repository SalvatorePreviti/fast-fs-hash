/**
 * Baseline: no plugin. Each isolated worker resolves and evaluates date-fns
 * fresh from `node_modules` — this is the cost the precooked plugin should
 * eliminate.
 */

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/vite-plugin-precooked/benchmark/fixtures/**/*.test.mjs"],
    isolate: true,
    watch: false,
    reporters: ["default"],
  },
});
