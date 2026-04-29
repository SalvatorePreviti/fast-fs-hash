/**
 * Baseline for the multi-bundle bench: no plugin. Each isolated worker
 * resolves and evaluates date-fns AND jsdom from `node_modules`.
 */

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/vite-plugin-precooked/benchmark/fixtures-multi/**/*.test.mjs"],
    isolate: true,
    watch: false,
    reporters: ["default"],
  },
});
