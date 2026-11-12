/**
 * Extra export conditions. The default (`["source"]`) exists so a linked package is bundled from the
 * sources it is edited in rather than from a `dist` nobody rebuilt — and it is restricted to
 * first-party packages, because a published package that ships a `source` condition still means you
 * to consume what it published.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { ConditionsOption } from "vite-plugin-precooked";
import { precookedNodeEntry } from "vite-plugin-precooked";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

const LINKED = "@precooked-fixtures/linked";

let projectDir: string;
let esmEntry: string;
let cjsEntry: string;

function writePkg(dir: string, json: unknown, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(json));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

beforeEach(() => {
  projectDir = mkdtempSync(path.join(tmpdir(), "precooked-conditions-"));
  mkdirSync(path.join(projectDir, ".git"), { recursive: true });
  writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0" }));

  // A workspace package: it lives outside node_modules and is reached through a symlink, exactly as
  // every package manager links one. Its `source` condition nests the import kinds, so which half a
  // call site gets also proves the kind survived the condition prepend.
  const linkedDir = path.join(projectDir, "packages", "linked");
  writePkg(
    linkedDir,
    {
      name: LINKED,
      version: "1.0.0",
      exports: {
        ".": {
          source: { require: "./src/index.cjs", import: "./src/index.ts" },
          require: "./dist/index.cjs",
          import: "./dist/index.mjs",
        },
      },
    },
    {
      // Typed, so a `dist`-shaped bundler that cannot compile TS would fail loudly rather than pass.
      "src/index.ts": "export const origin: string = 'source-esm';\n",
      "src/index.cjs": "exports.origin = 'source-cjs';\n",
      "dist/index.mjs": "export const origin = 'dist-esm';\n",
      "dist/index.cjs": "exports.origin = 'dist-cjs';\n",
    },
  );
  mkdirSync(path.join(projectDir, "node_modules", "@precooked-fixtures"), { recursive: true });
  symlinkSync(linkedDir, path.join(projectDir, "node_modules", LINKED), "dir");

  // A published dependency that happens to ship a `source` condition, the way preact does.
  writePkg(
    path.join(projectDir, "node_modules", "vendor"),
    { name: "vendor", version: "1.0.0", exports: { ".": { source: "./src/index.mjs", import: "./dist/index.mjs" } } },
    {
      "src/index.mjs": "export const origin = 'vendor-source';\n",
      "dist/index.mjs": "export const origin = 'vendor-dist';\n",
    },
  );

  esmEntry = path.join(projectDir, "esm-entry.mjs");
  writeFileSync(
    esmEntry,
    `export { origin as linked } from ${JSON.stringify(LINKED)};\nexport { origin as vendor } from 'vendor';\n`,
  );

  // `require()` reaching the same package, via the ESM wrapper a CJS graph needs to expose names.
  writeFileSync(path.join(projectDir, "inner.cjs"), `exports.linked = require(${JSON.stringify(LINKED)}).origin;\n`);
  cjsEntry = path.join(projectDir, "cjs-entry.mjs");
  writeFileSync(cjsEntry, "export { linked } from './inner.cjs';\n");
});

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
});

interface Origins {
  linked?: string;
  vendor?: string;
}

/** Build `entry` as one bundle and import the artifact — the only thing a consumer ever sees. */
async function load(entry: string, conditions?: ConditionsOption): Promise<Origins> {
  const spec = "@precooked-fixtures/host";
  const handle = definePrecookedBundles(
    [{ name: "cond", entries: { [spec]: entry }, transitivePackages: "bundle", ...(conditions ? { conditions } : {}) }],
    { projectRoot: projectDir, cacheDir: path.join(projectDir, ".cache") },
  );
  try {
    const file = await precookedNodeEntry(handle, spec);
    return (await import(pathToFileURL(file).href)) as Origins;
  } finally {
    handle.dispose();
  }
}

describe("vite-plugin-precooked: extra export conditions", () => {
  test("a symlinked workspace package is bundled from its source by default", async () => {
    expect((await load(esmEntry)).linked).toBe("source-esm");
  });

  test("a published dependency keeps the build it published", async () => {
    expect((await load(esmEntry)).vendor).toBe("vendor-dist");
  });

  test("firstPartyOnly: false extends the conditions to dependencies", async () => {
    const origins = await load(esmEntry, { names: ["source"], firstPartyOnly: false });
    expect(origins.vendor).toBe("vendor-source");
  });

  test("an empty list disables the feature", async () => {
    expect((await load(esmEntry, [])).linked).toBe("dist-esm");
  });

  test("a require() call site still resolves through the require condition", async () => {
    expect((await load(cjsEntry)).linked).toBe("source-cjs");
  });

  test("changing the conditions invalidates the cached artifact", async () => {
    const handleFor = (conditions: ConditionsOption) =>
      definePrecookedBundles([{ name: "cond-fp", entries: { pkg: esmEntry }, conditions }], {
        projectRoot: projectDir,
        cacheDir: path.join(projectDir, ".cache"),
      });
    const a = handleFor(["source"]);
    const b = handleFor([]);
    try {
      const [fileA, fileB] = await Promise.all([a.resolve("cond-fp"), b.resolve("cond-fp")]);
      expect(fileA.file).toBe(fileB.file);
      expect(fileB.fromCache).toBe(false); // rebuilt in place, not a second copy
    } finally {
      a.dispose();
      b.dispose();
    }
  });
});
