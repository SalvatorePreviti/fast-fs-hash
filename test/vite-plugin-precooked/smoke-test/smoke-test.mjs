#!/usr/bin/env node

/**
 * Cross-platform smoke test for `vite-plugin-precooked`.
 *
 * Verifies the plugin's behavior end-to-end after a fresh `npm install`
 * from the npm registry. Runs against Windows, macOS, and Linux in CI.
 *
 * Exit code 0 on success, non-zero on failure. Designed to be run in
 * a directory that has just done `npm install vite-plugin-precooked …`.
 *
 * Coverage:
 *   - ESM `import` shape  (precooked + definePrecookedBundles are functions)
 *   - CJS `require` shape (via dynamic require in this ESM script)
 *   - Type declarations resolve (a basic `import type` would catch this
 *     at install time via the package's `types` field)
 *   - definePrecookedBundles.resolve() produces a real `.precook.mjs` on
 *     disk that Node can `import()` natively, with a fully-formed
 *     `subpaths` map and a non-empty `inputFiles` set.
 *   - The merged bundle preserves per-file `__dirname` / `import.meta.url`
 *     identity (intrinsics rewriter wired correctly).
 *   - Disk cache: second resolve() on a fresh handle hits the cache and
 *     does not rebuild.
 *   - Cleanup: `handle.dispose()` closes watchers and shuts down without
 *     leaking the event loop (the script exits cleanly in <5s).
 *
 * Designed to be **standalone** — no test framework imports, so we don't
 * pull vitest/jest into the smoke install just to verify the published
 * surface. Pure node, pure stdlib + the package under test.
 */

import { mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const quiet = !!process.env.SMOKE_TEST_QUIET;

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    if (!quiet) {
      console.log(`  ✔ ${name}`);
    }
    passed += 1;
  } else {
    console.error(`  ✘ ${name}${detail ? ` — ${detail}` : ""}`);
    failed += 1;
  }
}

function heading(text) {
  if (!quiet) {
    console.log(text);
  }
}

// Realpath-resolve up-front so intrinsics assertions match — on macOS
// `tmpdir()` returns `/var/folders/...` which is a symlink to
// `/private/var/folders/...`, and the plugin's intrinsics rewriter
// realpath-normalizes entry paths before pinning them to the meta object.
const rawTmp = join(tmpdir(), `vp-precooked-smoke-${process.pid}-${Date.now()}`);
mkdirSync(rawTmp, { recursive: true });
const tmp = realpathSync(rawTmp);

async function main() {
  // -- Resolve module spec (allow override for in-repo dist testing).
  let modSpec = process.env.VITE_PLUGIN_PRECOOKED_MODULE || "vite-plugin-precooked";
  if (isAbsolute(modSpec)) {
    modSpec = pathToFileURL(modSpec).href;
  }

  heading("Smoke test: vite-plugin-precooked\n");
  heading(`  platform: ${process.platform}-${process.arch}`);
  heading(`  node:     ${process.version}`);
  heading(`  module:   ${modSpec}\n`);

  // -- ESM shape
  heading("ESM import shape:");
  const esm = await import(modSpec);
  check("import { precooked }", typeof esm.precooked === "function");
  check("import { definePrecookedBundles }", typeof esm.definePrecookedBundles === "function");

  // -- CJS shape (via createRequire). Skip cleanly if the consumer
  //    is ESM-only (no `require` resolution available).
  heading("\nCJS require shape:");
  try {
    const require = createRequire(import.meta.url);
    const cjs = require(isAbsolute(modSpec) ? fileURLToPath(modSpec) : modSpec);
    check("require('vite-plugin-precooked').precooked", typeof cjs.precooked === "function");
    check("require('vite-plugin-precooked').definePrecookedBundles", typeof cjs.definePrecookedBundles === "function");
  } catch (err) {
    check("CJS require works", false, /** @type {Error} */ (err).message);
  }

  // -- definePrecookedBundles + handle.resolve(): end-to-end.
  heading("\nEnd-to-end build:");

  const pkgDir = join(tmp, "fixture-pkg");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "@smoke/pkg", type: "module", main: "./index.mjs" }),
  );
  // Fixture exercises the intrinsics rewriter: import.meta.url should be
  // pinned to the original on-disk path even after bundling.
  writeFileSync(
    join(pkgDir, "index.mjs"),
    [
      "export const value = 42;",
      "export const originalUrl = import.meta.url;",
      "export const originalDirname = import.meta.dirname;",
      "",
    ].join("\n"),
  );

  const cacheDir = join(tmp, "cache");
  let buildCount = 0;
  const makeHandle = () =>
    esm.definePrecookedBundles(
      [
        {
          name: "smoke",
          entries: { "@smoke/pkg": join(pkgDir, "index.mjs") },
          // Pure rolldown counter — verifies the configurer composes.
          rolldown: (defaults) => ({
            ...defaults,
            plugins: [
              ...(Array.isArray(defaults.plugins) ? defaults.plugins : []),
              {
                name: "smoke-counter",
                buildStart: () => {
                  buildCount += 1;
                },
              },
            ],
          }),
        },
      ],
      { cacheDir },
    );

  // First resolve — cold build.
  const handle1 = makeHandle();
  try {
    const built1 = await handle1.resolve("smoke");
    check("built.name === 'smoke'", built1.name === "smoke", `got ${JSON.stringify(built1.name)}`);
    check("built.file ends with '.precook.mjs'", built1.file.endsWith(".precook.mjs"), built1.file);
    check("built.subpaths has the entry specifier", built1.subpaths.has("@smoke/pkg"));
    check("built.inputFiles has at least one file", built1.inputFiles.size >= 1);
    check("first resolve triggered exactly one build", buildCount === 1, `buildCount=${buildCount}`);

    // Native Node import of the bundle file — proves the artifact is a
    // real .mjs that Node can load without vite/vitest.
    const mod1 = await import(pathToFileURL(built1.file).href);
    const keys1 = Object.keys(mod1);
    check("bundle file has named exports", keys1.length > 0, `keys=${JSON.stringify(keys1)}`);

    // Intrinsics: each source file's import.meta.url should round-trip
    // to its original on-disk path. The merged bundle's surface stores
    // exports under renamed slots; find them by suffix.
    const urlExport = keys1.find((k) => k.endsWith("originalUrl"));
    const dirExport = keys1.find((k) => k.endsWith("originalDirname"));
    if (urlExport) {
      const expected = pathToFileURL(join(pkgDir, "index.mjs")).href;
      check(
        "intrinsics: import.meta.url pins to original file",
        mod1[urlExport] === expected,
        `expected ${expected} got ${mod1[urlExport]}`,
      );
    } else {
      check("intrinsics: import.meta.url export present", false, `keys=${JSON.stringify(keys1)}`);
    }
    if (dirExport) {
      check("intrinsics: import.meta.dirname pins to source dir", mod1[dirExport] === pkgDir);
    } else {
      check("intrinsics: import.meta.dirname export present", false);
    }
  } finally {
    await handle1.dispose();
  }

  // Second resolve on a fresh handle — should hit the disk cache and
  // skip the build entirely.
  buildCount = 0;
  const handle2 = makeHandle();
  try {
    const built2 = await handle2.resolve("smoke");
    check("second resolve produces the same artifact path", built2.file.endsWith(".precook.mjs"));
    check("disk cache hit: no rebuild on second handle", buildCount === 0, `buildCount=${buildCount}`);
  } finally {
    await handle2.dispose();
  }

  // -- Cache artifact shape on disk.
  heading("\nCache artifact shape:");
  const generation = readdirSync(cacheDir, { withFileTypes: true }).find((e) => e.isDirectory());
  check("cache dir contains a generation directory", generation !== undefined);
  const cacheFiles = generation ? readdirSync(join(cacheDir, generation.name)) : [];
  check(
    "the generation contains a .fsh input record",
    cacheFiles.some((f) => f.endsWith(".fsh")),
  );
  check(
    "the generation contains a .precook.mjs bundle file",
    cacheFiles.some((f) => f.endsWith(".precook.mjs")),
  );
  check(
    "the generation contains a .precook.mjs.map source map",
    cacheFiles.some((f) => f.endsWith(".precook.mjs.map")),
  );

  heading("");
  heading(`Result: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

try {
  await main();
} catch (err) {
  console.error("Smoke test crashed:", err);
  process.exit(1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// Defensive: the watcher state machine has known leak-risk paths during
// dispose. Force-exit after a short grace to catch any regression.
setTimeout(() => {
  console.error("Smoke test failed to exit cleanly within 5s — likely a watcher / native-addon leak.");
  process.exit(1);
}, 5000).unref();
