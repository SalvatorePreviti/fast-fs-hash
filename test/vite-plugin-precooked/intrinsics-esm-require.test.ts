/**
 * Two shapes the intrinsics banner used to get wrong, both of them ordinary ESM: a file that makes
 * its own `require`, and a `.js` file that is ESM because its package says so rather than because of
 * its extension.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const pkgRoot = path.resolve(import.meta.dirname, "fixtures/intrinsics-esm-require");
const entry = path.join(pkgRoot, "index.mjs");
const dotjs = path.join(pkgRoot, "dotjs.js");
const consumer = path.resolve(import.meta.dirname, "fixtures/intrinsics-esm-require-consumer.mjs");

interface Result {
  result: { requireIsFunction: boolean; selfUrl: string; dotjsUrl: string; selfDirname: string };
}

describe("vite-plugin-precooked: intrinsics banner vs. ESM that owns its `require`", () => {
  test("a file declaring `const require = createRequire(...)` builds, and keeps its own binding", async () => {
    const { module } = await runnerImport<Result>(consumer, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "esm-require",
              entries: {
                "@precooked-fixtures/intrinsics-esm-require": entry,
                "@precooked-fixtures/intrinsics-esm-require/dotjs": dotjs,
              },
              // The banner is what is under test, so never serve a previous run's artifact.
              cache: false,
            },
          ],
        }),
      ],
    });
    // The file's own `const require` is left alone: renamed, it would redeclare the banner's local,
    // which rolldown rejects before anything runs.
    expect(module.result.requireIsFunction).toBe(true);
    expect(module.result.selfUrl).toBe(pathToFileURL(entry).href);
    // A `.js` in a `"type": "module"` package. The banner classifies it by extension alone — it
    // must not consult the manifest, or it would disagree with rolldown's syntax-based verdict —
    // so this pins that per-file `import.meta` still resolves to the file's own path either way.
    expect(module.result.dotjsUrl).toBe(pathToFileURL(dotjs).href);
    expect(module.result.selfDirname).toBe(pkgRoot);
  });

  test("a file binding or naming `require` (const, destructured, import, export, function) keeps it for a computed call", async () => {
    const imported = await runnerImport<{
      result: {
        exportsProbe: string;
        importNamed: string;
        ownConst: string;
        ownDestructured: boolean;
        ownFunction: string;
        ownImport: boolean;
      };
    }>(path.resolve(import.meta.dirname, "fixtures/intrinsics-esm-require-bindings-consumer.mjs"), {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "esm-require-bindings",
              entries: { "@precooked-fixtures/intrinsics-esm-require/bindings": path.join(pkgRoot, "bindings.mjs") },
              cache: false,
            },
          ],
        }),
      ],
    });
    expect(imported.module.result).toEqual({
      exportsProbe: "from-dep",
      importNamed: "local:x|from-dep",
      ownConst: "from-dep",
      ownDestructured: true,
      ownFunction: "own:x",
      ownImport: true,
    });
  });
});
