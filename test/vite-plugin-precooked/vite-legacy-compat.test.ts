/**
 * Cross-version compatibility tests: vite 5.4.19 + vitest 2.1.9.
 *
 * Spawns a child npm-install + vitest run against the OLDEST supported
 * vite/vitest versions, using the plugin's source tree directly. This
 * is the only test that proves the supported-version floor (the rest
 * of the suite runs against whatever's in this workspace's package-
 * lock, which is current) — and the only place a vitest old enough to
 * read a `vitest.workspace.*` file exists at all.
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
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const ENABLED = process.env.VITE_LEGACY_PROBE === "1";
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const PKG_DIR = path.join(REPO_ROOT, "packages", "vite-plugin-precooked");

let workDir: string;

/** Run the installed (old) vitest in `cwd`, returning its output. Throws on a non-zero exit. */
const runLegacyVitest = (cwd: string, args: readonly string[] = []): string =>
  execFileSync(path.join(workDir, "node_modules", ".bin", "vitest"), ["run", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });

beforeAll(() => {
  if (!ENABLED) {
    return;
  }
  workDir = mkdtempSync(path.join(tmpdir(), "vp-legacy-"));

  // Pack the plugin from the workspace and install it next to the oldest
  // supported vite/vitest. Done once for every test in this file — the
  // install is the expensive part.
  const tarballName = execFileSync("npm", ["pack", "--silent", "--pack-destination", workDir], {
    cwd: PKG_DIR,
    encoding: "utf8",
  }).trim();

  writeFileSync(
    path.join(workDir, "package.json"),
    JSON.stringify({ name: "vp-legacy-probe", private: true, type: "module" }, null, 2)
  );

  execFileSync(
    "npm",
    [
      "install",
      "--no-audit",
      "--no-fund",
      "--silent",
      // The workspace copy, not the registry: the packed plugin declares a
      // `fast-fs-hash` range that need not be published yet, and this probe is
      // about vite/vitest versions — it must not also depend on release order.
      // The link resolves the native addon out of the source tree's build dir.
      `file:${path.join(REPO_ROOT, "packages", "fast-fs-hash")}`,
      path.join(workDir, tarballName),
      "vite@5.4.19",
      "vitest@2.1.9",
      "rolldown@^1.2.4",
    ],
    { cwd: workDir, encoding: "utf8" }
  );

  // Fixture package every scenario below precooks.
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
}, 180_000);

afterAll(() => {
  if (!ENABLED || !workDir) {
    return;
  }
  rmSync(workDir, { recursive: true, force: true });
});

describe.skipIf(!ENABLED)("[VITE_LEGACY_PROBE=1 only] vite-plugin-precooked: vite 5.4.19 + vitest 2.1.9 floor", () => {
  test("the plugin works under the oldest supported vite/vitest pair", () => {
    const dir = path.join(workDir, "single");
    mkdirSync(dir, { recursive: true });

    writeFileSync(
      path.join(dir, "vitest.config.mjs"),
      [
        "import { precooked } from 'vite-plugin-precooked';",
        "import path from 'node:path';",
        "export default {",
        "  plugins: [precooked({ bundles: [{",
        "    name: 'legacy',",
        "    entries: { '@legacy/pkg': path.resolve(import.meta.dirname, '../pkg/index.mjs') },",
        "    cache: false,",
        "    watch: false,",
        "  }] })],",
        "  test: { include: ['*.test.mjs'], isolate: false },",
        "};",
        "",
      ].join("\n")
    );

    writeFileSync(
      path.join(dir, "smoke.test.mjs"),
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

    // If the plugin breaks the worker, this throws (non-zero exit).
    runLegacyVitest(dir);
  }, 120_000);

  test("a vitest.workspace file shares one handle across projects", () => {
    // The pre-3.2 form of what `projects/vitest.projects.config.ts` does with
    // `test.projects`. Same shape: one handle at module scope, every project's
    // plugin instance pointed at it, one build for all of them.
    const dir = path.join(workDir, "workspace");
    const cacheDir = path.join(dir, "cache");
    mkdirSync(dir, { recursive: true });

    writeFileSync(
      path.join(dir, "handle.mjs"),
      [
        "import path from 'node:path';",
        "import { definePrecookedBundles } from 'vite-plugin-precooked';",
        "export const handle = definePrecookedBundles(",
        "  [{",
        "    name: 'shared',",
        "    entries: { '@legacy/pkg': path.resolve(import.meta.dirname, '../pkg/index.mjs') },",
        "    watch: false,",
        "  }],",
        "  { cacheDir: path.resolve(import.meta.dirname, 'cache'), projectRoot: import.meta.dirname }",
        ");",
        "",
      ].join("\n")
    );

    writeFileSync(path.join(dir, "vitest.workspace.mjs"), "export default ['./alpha', './beta'];\n");

    // Each project injects its own name and its test asserts it: a vitest that
    // ignored the workspace file would still collect both files from the root,
    // with no define, and fail — which is exactly what vitest 4 does.
    for (const [name, args, sum] of [
      ["alpha", "2, 5", "7"],
      ["beta", "20, 22", "42"],
    ] as const) {
      const projectDir = path.join(dir, name);
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        path.join(projectDir, "vitest.config.mjs"),
        [
          "import { precooked } from 'vite-plugin-precooked';",
          "import { handle } from '../handle.mjs';",
          "export default {",
          "  plugins: [precooked({ handle })],",
          `  define: { __PROJECT_NAME__: ${JSON.stringify(JSON.stringify(name))} },`,
          `  test: { name: '${name}', include: ['*.test.mjs'] },`,
          "};",
          "",
        ].join("\n")
      );
      writeFileSync(
        path.join(projectDir, "uses-precooked.test.mjs"),
        [
          "import { greeting, add } from '@legacy/pkg';",
          "import { it, expect } from 'vitest';",
          `it('${name} resolves through the shared precooked bundle', () => {`,
          `  expect(__PROJECT_NAME__).toBe('${name}');`,
          "  expect(greeting).toBe('hello from legacy');",
          `  expect(add(${args})).toBe(${sum});`,
          "});",
          "",
        ].join("\n")
      );
    }

    const output = runLegacyVitest(dir);
    expect(output).toMatch(/2 passed/);

    // One handle, one build: the two projects share a single artifact.
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".precook.mjs"))).toHaveLength(1);
  }, 120_000);
});
