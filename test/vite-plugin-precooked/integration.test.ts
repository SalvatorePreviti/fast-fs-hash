import { execSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CHILD_CONFIG = "test/vite-plugin-precooked/integration/vitest.config.ts";
const FORKS_CONFIG = "test/vite-plugin-precooked/integration/forks/vitest.config.ts";
const CHAIN_CONFIG = "test/vite-plugin-precooked/integration/cross-bundle/vitest.config.ts";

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

  test("the worker runtime survives `child_process.fork` — vitest's default pool", () => {
    // A fork has a COPY of the environment taken at spawn, so the manifest path has to be published
    // before the pool starts, and everything that changes after it (a lazily built bundle's entry)
    // has to live in the file rather than the variable. Threads are covered by the rest of the suite.
    execSync(`node_modules/.bin/vitest run --config ${FORKS_CONFIG}`, {
      cwd: REPO_ROOT,
      stdio: "pipe",
      timeout: 60_000,
      env: { ...process.env, FORCE_COLOR: "0" },
    });
  }, 60_000);

  test.each(["threads", "forks"])(
    "cross-bundle identity holds through a two-hop chain (%s)",
    (pool) => {
      // A real vitest process, not `runnerImport`: the question is which module REGISTRY each route
      // lands in, and only the runner a test file actually runs on answers it the way a user sees it.
      execSync(`node_modules/.bin/vitest run --config ${CHAIN_CONFIG}`, {
        cwd: REPO_ROOT,
        stdio: "pipe",
        timeout: 60_000,
        env: { ...process.env, FORCE_COLOR: "0", PRECOOKED_POOL: pool },
      });
    },
    60_000
  );
});
