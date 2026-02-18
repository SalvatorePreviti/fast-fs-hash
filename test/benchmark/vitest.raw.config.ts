/**
 * Vitest config for benchmark: no plugin (raw source).
 * Test files import the 2000-module chunky-pkg source tree directly.
 * Each test file runs in an isolated worker (`isolate: true`, the default).
 */

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/fixtures/bench-vitest-raw/**/*.test.mjs"],
    isolate: true,
    watch: false,
    reporters: ["default"],
    globalSetup: ["test/setup-fixtures.ts"],
  },
});
