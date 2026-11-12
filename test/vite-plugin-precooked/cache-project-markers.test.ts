import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

/**
 * Build a self-contained fake "consumer project" on disk:
 *   <projectDir>/.git           (sentinel: stops findProjectRootSync's walk)
 *   <projectDir>/package.json
 *   <projectDir>/tsconfig.json
 *   <projectDir>/pkg/{package.json, index.mjs}
 *
 * Tests chdir into <projectDir> for the duration of the test so the
 * plugin's project-marker walker resolves *this* project's files, not the
 * surrounding repo.
 */
function makeFakeProject() {
  const projectDir = mkdtempSync(path.join(tmpdir(), "precooked-proj-"));
  mkdirSync(path.join(projectDir, ".git"), { recursive: true });
  writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ name: "consumer-project", version: "1.0.0" }));
  writeFileSync(path.join(projectDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022" } }));
  const pkgDir = path.join(projectDir, "pkg");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "@precooked-fixtures/proj-pkg", type: "module", main: "./index.mjs" }),
  );
  const entry = path.join(pkgDir, "index.mjs");
  writeFileSync(entry, `export const value = 1;\n`);
  return { projectDir, entry };
}

let originalCwd: string;
let projectDir: string;
let entry: string;
let cacheDir: string;

beforeEach(() => {
  originalCwd = process.cwd();
  ({ projectDir, entry } = makeFakeProject());
  process.chdir(projectDir);
  cacheDir = path.join(projectDir, ".cache");
  mkdirSync(cacheDir, { recursive: true });
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(projectDir, { recursive: true, force: true });
});

function makeHandle(buildCounter: { n: number }) {
  return definePrecookedBundles(
    [
      {
        name: "proj",
        entries: { "@precooked-fixtures/proj-pkg": entry },
        rolldown: (defaults) => ({
          ...defaults,
          plugins: [
            ...(Array.isArray(defaults.plugins) ? defaults.plugins : []),
            {
              name: "build-counter",
              buildStart() {
                buildCounter.n += 1;
              },
            },
          ],
        }),
      },
    ],
    { cacheDir },
  );
}

describe("vite-plugin-precooked: project markers participate in cache invalidation", () => {
  test("changing tsconfig.json invalidates the cache and triggers a rebuild", async () => {
    const counter = { n: 0 };
    await makeHandle(counter).resolve("proj");
    expect(counter.n).toBe(1);

    // Same project state → cache hit.
    counter.n = 0;
    await makeHandle(counter).resolve("proj");
    expect(counter.n).toBe(0);

    // Wait for mtime resolution to advance, then mutate tsconfig.json.
    await new Promise((r) => setTimeout(r, 1100));
    writeFileSync(path.join(projectDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2020" } }));

    // Cache miss: project marker hash changed → fingerprint changed → rebuild.
    counter.n = 0;
    await makeHandle(counter).resolve("proj");
    expect(counter.n).toBe(1);
  });

  test("changing root package.json invalidates the cache", async () => {
    const counter = { n: 0 };
    await makeHandle(counter).resolve("proj");
    expect(counter.n).toBe(1);

    await new Promise((r) => setTimeout(r, 1100));
    writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "consumer-project", version: "2.0.0" }),
    );

    counter.n = 0;
    await makeHandle(counter).resolve("proj");
    expect(counter.n).toBe(1);
  });

  test("touching an unrelated file in the project directory does NOT invalidate the cache", async () => {
    const counter = { n: 0 };
    await makeHandle(counter).resolve("proj");
    expect(counter.n).toBe(1);

    await new Promise((r) => setTimeout(r, 1100));
    writeFileSync(path.join(projectDir, "README.md"), "# project notes\n");

    // README.md isn't a project marker. Cache should still hit.
    counter.n = 0;
    await makeHandle(counter).resolve("proj");
    expect(counter.n).toBe(0);
  });

  test("a config-file change rebuilds in place — the artifact path does not move", async () => {
    // Marker CONTENT is a tracked input, not part of the fingerprint. Were it hashed into the name,
    // every `npm i` would move every artifact on disk and rebuild every dependent that baked one in.
    const counter = { n: 0 };
    const before = await makeHandle(counter).resolve("proj");
    expect(counter.n).toBe(1);

    await new Promise((r) => setTimeout(r, 1100));
    writeFileSync(path.join(projectDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2015" } }));

    counter.n = 0;
    const after = await makeHandle(counter).resolve("proj");
    expect(counter.n).toBe(1); // rebuilt...
    expect(after.file).toBe(before.file); // ...into the very same file
  });

  test("a monorepo package as projectRoot still caches, though its markers sit above it", async () => {
    // The markers come from the repo-root walk, so a `projectRoot` one package deep puts them
    // OUTSIDE it. They are tracked inputs like any other, and an input the cache cannot track
    // stops the manifest being written at all — which rebuilt this bundle on every run, forever.
    const pkgRoot = path.join(projectDir, "pkg");
    const warnings: string[] = [];
    const counter = { n: 0 };
    const build = async (): Promise<void> => {
      await using handle = definePrecookedBundles(
        [
          {
            name: "deep",
            entries: { "@precooked-fixtures/proj-pkg": entry },
            rolldown: (defaults) => ({
              ...defaults,
              plugins: [
                ...(Array.isArray(defaults.plugins) ? defaults.plugins : []),
                { name: "counter", buildStart: () => void (counter.n += 1) },
              ],
            }),
          },
        ],
        { cacheDir, projectRoot: pkgRoot, logger: { warn: (m: string) => void warnings.push(m) } },
      );
      await handle.resolve("deep");
    };

    await build();
    expect(counter.n).toBe(1);

    counter.n = 0;
    await build();
    expect(counter.n).toBe(0);
    expect(warnings).toEqual([]);
  });
});
