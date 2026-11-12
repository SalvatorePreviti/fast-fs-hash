import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

let originalCwd: string;
let projectDir: string;
let entry: string;
let entry2: string;
let cacheDir: string;
let configFile: string;
let bundleFile: string;
let bundle2File: string;

beforeEach(() => {
  originalCwd = process.cwd();
  projectDir = mkdtempSync(path.join(tmpdir(), "precooked-extras-"));
  mkdirSync(path.join(projectDir, ".git"), { recursive: true });
  writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));
  writeFileSync(path.join(projectDir, "tsconfig.json"), "{}");
  process.chdir(projectDir);
  cacheDir = path.join(projectDir, ".cache");
  mkdirSync(cacheDir, { recursive: true });

  // Two bundle entry packages so we can verify per-bundle scoping.
  const pkgA = path.join(projectDir, "pkg-a");
  mkdirSync(pkgA, { recursive: true });
  writeFileSync(path.join(pkgA, "package.json"), JSON.stringify({ name: "@x/a", type: "module", main: "./index.mjs" }));
  entry = path.join(pkgA, "index.mjs");
  writeFileSync(entry, "export const value = 'a';\n");

  const pkgB = path.join(projectDir, "pkg-b");
  mkdirSync(pkgB, { recursive: true });
  writeFileSync(path.join(pkgB, "package.json"), JSON.stringify({ name: "@x/b", type: "module", main: "./index.mjs" }));
  entry2 = path.join(pkgB, "index.mjs");
  writeFileSync(entry2, "export const value = 'b';\n");

  // User-supplied files that we'll list as extras.
  configFile = path.join(projectDir, "my.config.json");
  writeFileSync(configFile, JSON.stringify({ flag: true }));
  bundleFile = path.join(projectDir, "bundle-a.config.json");
  writeFileSync(bundleFile, JSON.stringify({ kind: "a", v: 1 }));
  bundle2File = path.join(projectDir, "bundle-b.config.json");
  writeFileSync(bundle2File, JSON.stringify({ kind: "b", v: 1 }));
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(projectDir, { recursive: true, force: true });
});

interface Counter {
  a: number;
  b: number;
}
function makeBuildCounterPlugin(name: "a" | "b", counter: Counter) {
  return {
    name: `counter-${name}`,
    buildStart() {
      counter[name] += 1;
    },
  };
}

describe("vite-plugin-precooked: extraConfigFiles (handle level)", () => {
  test("changing an extraConfigFiles entry invalidates every bundle", async () => {
    const counter: Counter = { a: 0, b: 0 };
    const make = () =>
      definePrecookedBundles(
        [
          {
            name: "a",
            entries: { "@x/a": entry },
            rolldown: (d) => ({
              ...d,
              plugins: [...(Array.isArray(d.plugins) ? d.plugins : []), makeBuildCounterPlugin("a", counter)],
            }),
          },
          {
            name: "b",
            entries: { "@x/b": entry2 },
            rolldown: (d) => ({
              ...d,
              plugins: [...(Array.isArray(d.plugins) ? d.plugins : []), makeBuildCounterPlugin("b", counter)],
            }),
          },
        ],
        { cacheDir, extraConfigFiles: [configFile] },
      );

    await make().resolve("a");
    await make().resolve("b");
    expect(counter).toEqual({ a: 1, b: 1 });

    // Cache hit on second invocation, identical config.
    counter.a = 0;
    counter.b = 0;
    await make().resolve("a");
    await make().resolve("b");
    expect(counter).toEqual({ a: 0, b: 0 });

    // Mutate the shared config file → both bundles should rebuild.
    await new Promise((r) => setTimeout(r, 1100));
    writeFileSync(configFile, JSON.stringify({ flag: false }));

    counter.a = 0;
    counter.b = 0;
    await make().resolve("a");
    await make().resolve("b");
    expect(counter).toEqual({ a: 1, b: 1 });
  });

  test("extraConfigFiles accepts an async callback that is invoked at most once per process", async () => {
    let callCount = 0;
    const supplier = async () => {
      callCount += 1;
      return [configFile];
    };

    const counter: Counter = { a: 0, b: 0 };
    const handle = definePrecookedBundles(
      [
        {
          name: "a",
          entries: { "@x/a": entry },
          rolldown: (d) => ({
            ...d,
            plugins: [...(Array.isArray(d.plugins) ? d.plugins : []), makeBuildCounterPlugin("a", counter)],
          }),
        },
        {
          name: "b",
          entries: { "@x/b": entry2 },
          rolldown: (d) => ({
            ...d,
            plugins: [...(Array.isArray(d.plugins) ? d.plugins : []), makeBuildCounterPlugin("b", counter)],
          }),
        },
      ],
      { cacheDir, extraConfigFiles: supplier },
    );

    await handle.resolve("a");
    await handle.resolve("b");

    // Both bundles consult the same project-marker hash, computed once
    // from a single supplier evaluation. Two bundles → still one call.
    expect(callCount).toBe(1);
  });
});

describe("vite-plugin-precooked: extraInputFiles (per-bundle)", () => {
  test("changing a bundle's extraInputFiles entry invalidates ONLY that bundle", async () => {
    const counter: Counter = { a: 0, b: 0 };
    const make = () =>
      definePrecookedBundles(
        [
          {
            name: "a",
            entries: { "@x/a": entry },
            extraInputFiles: [bundleFile],
            rolldown: (d) => ({
              ...d,
              plugins: [...(Array.isArray(d.plugins) ? d.plugins : []), makeBuildCounterPlugin("a", counter)],
            }),
          },
          {
            name: "b",
            entries: { "@x/b": entry2 },
            extraInputFiles: [bundle2File],
            rolldown: (d) => ({
              ...d,
              plugins: [...(Array.isArray(d.plugins) ? d.plugins : []), makeBuildCounterPlugin("b", counter)],
            }),
          },
        ],
        { cacheDir },
      );

    await make().resolve("a");
    await make().resolve("b");
    expect(counter).toEqual({ a: 1, b: 1 });

    // Mutate only bundle-a's input. Only bundle-a should rebuild.
    await new Promise((r) => setTimeout(r, 1100));
    writeFileSync(bundleFile, JSON.stringify({ kind: "a", v: 2 }));

    counter.a = 0;
    counter.b = 0;
    await make().resolve("a");
    await make().resolve("b");
    expect(counter).toEqual({ a: 1, b: 0 });
  });

  test("extraInputFiles accepts a sync callback, invoked once per bundle for the lifetime of the handle", async () => {
    let callCount = 0;
    const supplier = () => {
      callCount += 1;
      return [bundleFile];
    };

    const counter: Counter = { a: 0, b: 0 };
    const handle = definePrecookedBundles(
      [
        {
          name: "a",
          entries: { "@x/a": entry },
          extraInputFiles: supplier,
          rolldown: (d) => ({
            ...d,
            plugins: [...(Array.isArray(d.plugins) ? d.plugins : []), makeBuildCounterPlugin("a", counter)],
          }),
        },
      ],
      { cacheDir },
    );

    // Build once.
    await handle.resolve("a");
    // Force a fresh build via invalidate, so we re-enter buildOnce.
    handle.invalidate("a");
    await handle.resolve("a");

    // Even across two builds the supplier should be called only once
    // (memoized at handle scope).
    expect(callCount).toBe(1);
  });

  test("extraInputFiles accepts an async callback", async () => {
    const counter: Counter = { a: 0, b: 0 };
    const handle = definePrecookedBundles(
      [
        {
          name: "a",
          entries: { "@x/a": entry },
          extraInputFiles: async () => [bundleFile],
          rolldown: (d) => ({
            ...d,
            plugins: [...(Array.isArray(d.plugins) ? d.plugins : []), makeBuildCounterPlugin("a", counter)],
          }),
        },
      ],
      { cacheDir },
    );

    await handle.resolve("a");
    expect(counter.a).toBe(1);
  });
});
