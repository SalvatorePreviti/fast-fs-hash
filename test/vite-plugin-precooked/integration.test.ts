import { execSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CHILD_CONFIG = "test/vite-plugin-precooked/integration/vitest.config.ts";

describe("vite-plugin-precooked: integration (child vitest with the plugin loaded)", () => {
  test("stack-trace correctness — the precooked merged module's source map is honored by V8", () => {
    // Spawns a child vitest that registers `precooked()` in its own
    // config and runs the test files under `./integration/`. This is
    // the only path where V8 picks up the load-hook source map for
    // the merged virtual module — `runnerImport` (used by the rest
    // of our suite) doesn't propagate it. If the child suite passes,
    // it proves the source map ships through vite/vitest end-to-end.
    execSync(`node_modules/.bin/vitest run --config ${CHILD_CONFIG}`, {
      cwd: REPO_ROOT,
      stdio: "pipe",
      timeout: 60_000,
      env: { ...process.env, FORCE_COLOR: "0" },
    });
  }, 60_000);
});
