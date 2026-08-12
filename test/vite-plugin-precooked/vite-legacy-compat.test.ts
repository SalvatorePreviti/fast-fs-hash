/**
 * Cross-version compatibility test: vite 5.4.19 + vitest 2.1.9.
 *
 * Spawns a child npm-install + vitest run against the OLDEST supported
 * vite/vitest versions, using the plugin's source tree directly. This
 * is the only test that proves the supported-version floor (the rest
 * of the suite runs against whatever's in this workspace's package-
 * lock, which is current).
 *
 * Why a subprocess: vite + vitest are not bundle-version-agnostic
 * within a single Node process — they cache their own resolutions and
 * polyfill differently per version. Installing a second copy of each
 * into a side directory and shelling out is the only honest way to
 * exercise the floor.
 *
 * Why gated on `VITE_LEGACY_PROBE=1`: the install takes ~10 s + npm
 * traversal. Skip by default to keep `npm test` snappy. CI sets it.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const ENABLED = process.env.VITE_LEGACY_PROBE === "1";
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const PKG_DIR = path.join(REPO_ROOT, "packages", "vite-plugin-precooked");

let workDir: string;

beforeAll(() => {
  if (!ENABLED) {
    return;
  }
  workDir = mkdtempSync(path.join(tmpdir(), "vp-legacy-"));
});

afterAll(() => {
  if (!ENABLED || !workDir) {
    return;
  }
  rmSync(workDir, { recursive: true, force: true });
});

describe.skipIf(!ENABLED)("[VITE_LEGACY_PROBE=1 only] vite-plugin-precooked: vite 5.4.19 + vitest 2.1.9 floor", () => {
  test("the plugin works under the oldest supported vite/vitest pair", () => {
    // 1. Pack the plugin from the workspace.
    const tarballName = execFileSync("npm", ["pack", "--silent", "--pack-destination", workDir], {
      cwd: PKG_DIR,
      encoding: "utf8",
    }).trim();
    const tarball = path.join(workDir, tarballName);

    // 2. Set up a tiny consumer workspace pinned to the oldest versions.
    writeFileSync(
      path.join(workDir, "package.json"),
      JSON.stringify(
        {
          name: "vp-legacy-probe",
          private: true,
          type: "module",
        },
        null,
        2
      )
    );

    execFileSync(
      "npm",
      ["install", "--no-audit", "--no-fund", "--silent", tarball, "vite@5.4.19", "vitest@2.1.9", "rolldown@^1.0.0"],
      { cwd: workDir, encoding: "utf8" }
    );

    // 3. Fixture package + consumer + vitest config.
    const pkgDir = path.join(workDir, "pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@legacy/pkg", type: "module", main: "./index.mjs" })
    );
    writeFileSync(
      path.join(pkgDir, "index.mjs"),
      ["export const greeting = 'hello from legacy';", "export const add = (a, b) => a + b;", ""].join("\n")
    );

    writeFileSync(
      path.join(workDir, "vitest.config.mjs"),
      [
        "import { precooked } from 'vite-plugin-precooked';",
        "import path from 'node:path';",
        "export default {",
        "  plugins: [precooked({ bundles: [{",
        "    name: 'legacy',",
        "    entries: { '@legacy/pkg': path.resolve(import.meta.dirname, 'pkg/index.mjs') },",
        "    cache: false,",
        "    watch: false,",
        "  }] })],",
        "  test: { include: ['*.test.mjs'], isolate: false },",
        "};",
        "",
      ].join("\n")
    );

    writeFileSync(
      path.join(workDir, "smoke.test.mjs"),
      [
        "import { greeting, add } from '@legacy/pkg';",
        "import { describe, it, expect } from 'vitest';",
        "describe('legacy floor', () => {",
        "  it('imports through the precooked bundle', () => {",
        "    expect(greeting).toBe('hello from legacy');",
        "    expect(add(2, 5)).toBe(7);",
        "  });",
        "});",
        "",
      ].join("\n")
    );

    // 4. Run the child vitest. If the plugin breaks the worker, this
    //    throws (non-zero exit) and the test fails.
    execFileSync("node_modules/.bin/vitest", ["run"], {
      cwd: workDir,
      encoding: "utf8",
      timeout: 60_000,
    });

    // Reaching this point means the consumer ran vitest 2.1.9 on top
    // of vite 5.4.19 with the plugin loaded and the imports resolved
    // through the precooked bundle successfully.
    expect(true).toBe(true);
  }, 120_000);
});
