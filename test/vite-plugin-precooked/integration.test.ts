import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, test } from "vite-plus/test";

import { cacheDirFor } from "./_cache-dir.ts";
import { VITEST_BIN } from "./_precooked.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CHILD_CONFIG = "test/vite-plugin-precooked/integration/vitest.config.ts";
const FORKS_CONFIG = "test/vite-plugin-precooked/integration/forks/vitest.config.ts";
const CHAIN_CONFIG = "test/vite-plugin-precooked/integration/cross-bundle/vitest.config.ts";
const ALIAS_SOURCE_CONFIG = "test/vite-plugin-precooked/integration/alias-source/vitest.config.ts";
const MODULE_CACHE_REBUILD_CONFIG = "test/vite-plugin-precooked/integration/module-cache-rebuild/vitest.config.ts";

describe("vite-plugin-precooked: integration (child vitest with the plugin loaded)", () => {
  test("stack-trace correctness — the precooked merged module's source map is honored by V8", () => {
    // Spawns a child vitest that registers `precooked()` in its own
    // config and runs the test files under `./integration/`. This is
    // the only path where V8 picks up the load-hook source map for
    // the merged virtual module — `runnerImport` (used by the rest
    // of our suite) doesn't propagate it. If the child suite passes,
    // it proves the source map ships through vite/vitest end-to-end.
    runChild(CHILD_CONFIG, {});
  }, 60_000);

  test("the worker runtime survives `child_process.fork` — vitest's default pool", () => {
    // A fork has a COPY of the environment taken at spawn, so the manifest path has to be published
    // before the pool starts, and everything that changes after it (a lazily built bundle's entry)
    // has to live in the file rather than the variable. Threads are covered by the rest of the suite.
    runChild(FORKS_CONFIG, {});
  }, 60_000);

  test.each(["threads", "forks"])(
    "cross-bundle identity holds through a two-hop chain (%s)",
    (pool) => {
      // A real vitest process, not `runnerImport`: the question is which module REGISTRY each route
      // lands in, and only the runner a test file actually runs on answers it the way a user sees it.
      runChild(CHAIN_CONFIG, { PRECOOKED_POOL: pool });
    },
    60_000,
  );

  test.each(["threads", "forks"])(
    "cross-bundle identity holds with vitest's module cache warm from earlier runs (%s)",
    (pool) => {
      const fsModuleCache = cacheDirFor(`integration-fs-module-cache-${pool}`);
      const stableCacheDir = cacheDirFor(`integration-cross-bundle-stable-${pool}`);
      // Cold, on the child's own bundle cache; then warm, from that run on another bundle cache; then
      // warm from a run on this same bundle cache, as every run of a real project is.
      runChild(CHAIN_CONFIG, { PRECOOKED_POOL: pool, PRECOOKED_FS_MODULE_CACHE: fsModuleCache });
      for (let run = 0; run < 2; ++run) {
        runChild(CHAIN_CONFIG, {
          PRECOOKED_POOL: pool,
          PRECOOKED_FS_MODULE_CACHE: fsModuleCache,
          PRECOOKED_CACHE_DIR: stableCacheDir,
        });
      }
    },
    3 * 60_000,
  );

  test(
    "a deep import whose module left the bundle loads as source from a test vitest's module cache kept",
    () => {
      const root = cacheDirFor("integration-module-cache-rebuild");
      const pkg = path.join(root, "node_modules", "rebuilt-lib");
      mkdirSync(path.join(pkg, "src"), { recursive: true });
      writeFileSync(
        path.join(pkg, "package.json"),
        JSON.stringify({ name: "rebuilt-lib", type: "module", exports: { ".": "./index.mjs", "./*": "./src/*.mjs" } }),
      );
      writeFileSync(path.join(pkg, "src", "deep.mjs"), 'export const deep = "deep-source";\n');
      writeFileSync(path.join(pkg, "index.mjs"), 'export { deep } from "./src/deep.mjs";\n');
      writeFileSync(
        // `.mjs`: written under the suite's tmp folder, where the type check would otherwise pick it up.
        path.join(root, "deep.spec.mjs"),
        'import { deep } from "rebuilt-lib/deep";\nimport { expect, test } from "vitest";\n' +
          'test("deep", () => { expect(deep).toBe("deep-source"); });\n',
      );
      const env = { PRECOOKED_FIXTURE_ROOT: root };

      runChild(MODULE_CACHE_REBUILD_CONFIG, env); // the bundle holds `deep.mjs`, served from its chunk
      writeFileSync(path.join(pkg, "index.mjs"), "export const other = 1;\n");
      runChild(MODULE_CACHE_REBUILD_CONFIG, env); // rebuilt without it; the spec comes from the cache
    },
    2 * 60_000,
  );

  test("a project aliasing a declared package back to source keeps loading it as source", () => {
    runChild(ALIAS_SOURCE_CONFIG, {});
  }, 60_000);
});

/** Runs a child vitest; a failing child test throws, carrying its output. */
function runChild(config: string, env: Record<string, string>): void {
  execFileSync(process.execPath, [VITEST_BIN, "run", "--config", config], {
    cwd: REPO_ROOT,
    stdio: "pipe",
    timeout: 60_000,
    env: { ...process.env, FORCE_COLOR: "0", ...env },
  });
}
