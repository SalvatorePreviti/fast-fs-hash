import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

let originalCwd: string;
let projectDir: string;
let entry: string;
let cacheDir: string;
let extraConfigFile: string;
let extraInputFile: string;
const TIMEOUT_MS = 4000;

beforeEach(() => {
  originalCwd = process.cwd();
  projectDir = mkdtempSync(path.join(tmpdir(), "precooked-watch-cfg-"));
  mkdirSync(path.join(projectDir, ".git"), { recursive: true });
  writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ name: "consumer" }));
  writeFileSync(path.join(projectDir, "tsconfig.json"), "{}");
  process.chdir(projectDir);
  cacheDir = path.join(projectDir, ".cache");
  mkdirSync(cacheDir, { recursive: true });

  const pkgDir = path.join(projectDir, "pkg");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "@x/p", type: "module", main: "./index.mjs" }),
  );
  entry = path.join(pkgDir, "index.mjs");
  writeFileSync(entry, "export const value = 'v1';\n");

  extraConfigFile = path.join(projectDir, "extra.config.json");
  writeFileSync(extraConfigFile, JSON.stringify({ x: 1 }));
  extraInputFile = path.join(projectDir, "bundle.config.json");
  writeFileSync(extraInputFile, JSON.stringify({ y: 1 }));
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(projectDir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: watch reacts to config-file changes", () => {
  test("a change in an extraInputFiles file fires the rebuild subscriber", async () => {
    await using handle = definePrecookedBundles(
      [
        {
          name: "p",
          entries: { "@x/p": entry },
          extraInputFiles: [extraInputFile],
          cache: false,
        },
      ],
      { cacheDir },
    );

    await handle.resolve("p");

    const fired = new Promise<void>((resolve) => {
      const unsub = handle._subscribe("p", () => {
        unsub();
        resolve();
      });
    });

    // Let @parcel/watcher attach before mutating.
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(extraInputFile, JSON.stringify({ y: 2 }));

    await Promise.race([
      fired,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`watcher did not fire on extraInputFiles change within ${TIMEOUT_MS}ms`)),
          TIMEOUT_MS,
        ),
      ),
    ]);
  });

  test("a change in an extraConfigFiles file fires the rebuild subscriber", async () => {
    await using handle = definePrecookedBundles(
      [
        {
          name: "p",
          entries: { "@x/p": entry },
          cache: false,
        },
      ],
      { cacheDir, extraConfigFiles: [extraConfigFile] },
    );

    await handle.resolve("p");

    const fired = new Promise<void>((resolve) => {
      const unsub = handle._subscribe("p", () => {
        unsub();
        resolve();
      });
    });

    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(extraConfigFile, JSON.stringify({ x: 2 }));

    await Promise.race([
      fired,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`watcher did not fire on extraConfigFiles change within ${TIMEOUT_MS}ms`)),
          TIMEOUT_MS,
        ),
      ),
    ]);
  });

  test("a change in tsconfig.json fires the rebuild subscriber", async () => {
    await using handle = definePrecookedBundles(
      [
        {
          name: "p",
          entries: { "@x/p": entry },
          cache: false,
        },
      ],
      { cacheDir },
    );

    await handle.resolve("p");

    const fired = new Promise<void>((resolve) => {
      const unsub = handle._subscribe("p", () => {
        unsub();
        resolve();
      });
    });

    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(path.join(projectDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));

    await Promise.race([
      fired,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`watcher did not fire on tsconfig.json change within ${TIMEOUT_MS}ms`)),
          TIMEOUT_MS,
        ),
      ),
    ]);
  });
});
