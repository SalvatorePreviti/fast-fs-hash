/**
 * Proves the multi-project setup the README documents for vitest 3.2+ actually
 * works: `test.projects`, one handle shared by every project's plugin instance.
 *
 * Spawned as a child vitest because `test.projects` is resolved by the vitest
 * runner itself — there is no in-process way to exercise it, and the parent
 * suite is a single project.
 *
 * The vitest 2.1–3.1 form (`vitest.workspace.ts`) is covered by
 * `vite-legacy-compat.test.ts`, which is the only place an old vitest exists.
 */

import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { cacheFiles } from "./_cache-dir.ts";
import { testCacheDir } from "./_precooked.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CHILD_CONFIG = "test/vite-plugin-precooked/projects/vitest.projects.config.ts";

const cacheDir = testCacheDir();
afterAll(() => rmSync(cacheDir, { recursive: true, force: true }));

describe("vite-plugin-precooked: test.projects (vitest 3.2+)", () => {
  test("two projects share one handle, one build, one artifact", () => {
    const output = execFileSync("node_modules/.bin/vitest", ["run", "--config", CHILD_CONFIG], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, FORCE_COLOR: "0", PRECOOKED_TEST_CACHE_DIR: cacheDir },
    });

    // Two tests, each asserting the `define` only its own project supplies —
    // so this passing means `test.projects` was honoured, not merely that the
    // root config collected two files.
    expect(output).toMatch(/2 passed/);

    // The point of sharing a handle: one bundle on disk, not one per project.
    const artifacts = cacheFiles(cacheDir).filter((f) => f.endsWith(".precook.mjs"));
    expect(artifacts).toHaveLength(1);
  }, 120_000);
});
