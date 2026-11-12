import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { BuiltBundle } from "vite-plugin-precooked";
import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

const jsdomEntry = path.resolve(import.meta.dirname, "../../node_modules/jsdom/lib/api.js");
const nestedDepEntry = path.resolve(import.meta.dirname, "fixtures/nested-dep/node_modules/outer-pkg/index.js");

/** Read the merged bundle file from disk. The plugin emits the bundle as a real .mjs file in the cache dir. */
const readCode = (built: BuiltBundle): string => readFileSync(built.file, "utf8");

describe("vite-plugin-precooked: transitivePackages option", () => {
  test("'bundle' (opt-in) bundles npm transitive deps inline — bundle is large but self-contained", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "auto",
        entries: { jsdom: jsdomEntry },
        cache: false,
        watch: false,
        transitivePackages: "bundle",
      },
    ]);
    const built = await handle.resolve("auto");

    // jsdom transitively pulls in tough-cookie, undici, whatwg-mimetype,
    // etc. With "auto" they're all bundled inline → the merged chunk is
    // huge and contains those packages' INTERNAL symbols (e.g.
    // tough-cookie's MemoryCookieStore class — only present when the
    // tough-cookie source is bundled, not when it's externalized).
    expect(readCode(built).length).toBeGreaterThan(500_000);
    expect(readCode(built)).toContain("MemoryCookieStore");
  });

  test("default ('external') leaves npm transitive deps external — bundle drops the dep source", async () => {
    // Build the same entry both ways and compare sizes; default must
    // produce a strictly smaller bundle than `transitivePackages: "bundle"`
    // since transitive sources are dropped.
    await using auto = definePrecookedBundles([
      { name: "auto", entries: { jsdom: jsdomEntry }, cache: false, watch: false, transitivePackages: "bundle" },
    ]);
    await using ext = definePrecookedBundles([
      {
        // Default: transitivePackages omitted → "external".
        name: "ext",
        entries: { jsdom: jsdomEntry },
        cache: false,
        watch: false,
      },
    ]);
    const [autoBuilt, extBuilt] = await Promise.all([auto.resolve("auto"), ext.resolve("ext")]);

    expect(readCode(extBuilt).length).toBeLessThan(readCode(autoBuilt).length);
    // External: tough-cookie's SOURCE is gone, runtime require remains.
    // `MemoryCookieStore` is a tough-cookie-internal symbol that doesn't
    // appear elsewhere — its presence is a clean fingerprint for "the
    // tough-cookie source itself is in the bundle." (jsdom imports
    // `CookieJar` so that name shows up in jsdom's own source either way.)
    expect(readCode(extBuilt)).not.toContain("MemoryCookieStore");
    // And the auto build DOES contain that symbol (proves the inline
    // form is what we built against).
    expect(readCode(autoBuilt)).toContain("MemoryCookieStore");
  });

  test("callback (sync) returning 'bundle' for tough-cookie, undefined for the rest — bundles tough-cookie inline, externalizes the rest (default fallback)", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "cb-sync",
        entries: { jsdom: jsdomEntry },
        cache: false,
        watch: false,
        transitivePackages: (id) => (id === "tough-cookie" ? "bundle" : undefined),
      },
    ]);
    const built = await handle.resolve("cb-sync");

    // tough-cookie forced inline → its internal source is in the bundle.
    expect(readCode(built)).toContain("MemoryCookieStore");
    // Other transitives (e.g. whatwg-mimetype, undici) fell through to
    // default "external" → emitted as runtime requires.
    expect(readCode(built)).toMatch(
      /\b\w+\(["'`][^"'`]*[/\\]node_modules[/\\][^"'`]*whatwg-mimetype[/\\][^"'`]*["'`]\)/,
    );
  });

  test("callback (async) is awaited and respected — undefined falls through to 'external' default", async () => {
    let calls = 0;
    await using handle = definePrecookedBundles([
      {
        name: "cb-async",
        entries: { jsdom: jsdomEntry },
        cache: false,
        watch: false,
        transitivePackages: async (id) => {
          calls += 1;
          // Force tough-cookie inline; let the rest fall through (= external).
          if (id === "tough-cookie") {
            return "bundle";
          }
          return undefined;
        },
      },
    ]);
    const built = await handle.resolve("cb-async");

    expect(calls).toBeGreaterThan(0);
    // Forced-inline: tough-cookie source present.
    expect(readCode(built)).toContain("MemoryCookieStore");
    // Falls through to "external": whatwg-mimetype emitted as runtime require.
    expect(readCode(built)).toMatch(
      /\b\w+\(["'`][^"'`]*[/\\]node_modules[/\\][^"'`]*whatwg-mimetype[/\\][^"'`]*["'`]\)/,
    );
  });

  test("per-bundle transitivePackages overrides handle-level", async () => {
    // Per-bundle is "auto" (bundle inline). Handle-level is the default
    // "external". If per-bundle precedence works, the bundle is large
    // and self-contained; if handle-level wins, it's small with runtime
    // requires. We assert the per-bundle decision sticks.
    await using handle = definePrecookedBundles(
      [
        {
          name: "ovr",
          entries: { jsdom: jsdomEntry },
          cache: false,
          watch: false,
          transitivePackages: "bundle",
        },
      ],
      { transitivePackages: "external" },
    );
    const built = await handle.resolve("ovr");

    // Per-bundle "auto" won → transitives are bundled inline → big bundle
    // and tough-cookie internals are present.
    expect(readCode(built).length).toBeGreaterThan(500_000);
    expect(readCode(built)).toContain("MemoryCookieStore");
  });

  test("default with no opinion expressed anywhere → 'external'", async () => {
    // Neither per-bundle nor handle-level set → externalize. This is
    // the new default; previously transitives were bundled inline.
    await using handle = definePrecookedBundles([
      { name: "def", entries: { jsdom: jsdomEntry }, cache: false, watch: false },
    ]);
    const built = await handle.resolve("def");

    // Transitives externalized — tough-cookie source gone from the bundle.
    expect(readCode(built)).not.toContain("MemoryCookieStore");
  });

  test("handle-level 'bundle' applied when per-bundle is omitted", async () => {
    // Per-bundle omitted → handle-level "auto" wins → transitives bundled.
    // Verifies the handle-level path actually drives the static fallback
    // when per-bundle has no opinion.
    await using handle = definePrecookedBundles(
      [{ name: "h-auto", entries: { jsdom: jsdomEntry }, cache: false, watch: false }],
      { transitivePackages: "bundle" },
    );
    const built = await handle.resolve("h-auto");

    expect(readCode(built).length).toBeGreaterThan(500_000);
    expect(readCode(built)).toContain("MemoryCookieStore");
  });

  test("'external' requires a package's own nested copy of a dependency, not the hoisted one", async () => {
    // `inner-dep` is installed twice: hoisted, and nested under `outer-pkg`, the copy it depends on. The
    // require is resolved at build time against `outer-pkg`, so the artifact loads that copy wherever it lives.
    await using handle = definePrecookedBundles([
      {
        name: "nested-dep",
        entries: { "outer-pkg": nestedDepEntry },
        cache: false,
        watch: false,
        transitivePackages: "external",
      },
    ]);
    const file = await precookedNodeEntry(handle, "outer-pkg");
    const loaded = (await import(pathToFileURL(file).href)) as { VERSION?: string };
    expect(loaded.VERSION).toBe("inner-dep-2.0.0");
    // Loaded, not inlined: bundling would resolve from `outer-pkg` too, and land on the same value.
    expect(readCode(await handle.resolve("nested-dep"))).not.toContain("inner-dep-2.0.0");
  });

  test("'external' loads a package linked from outside projectRoot by import, dynamic import and require", async () => {
    // Outside projectRoot the artifact names the package by its absolute path, which each kind of import must accept.
    const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "precooked-linked-")));
    try {
      const root = path.join(base, "project");
      mkdirSync(path.join(root, "node_modules"), { recursive: true });
      for (const [name, type, file, code] of [
        ["linked-esm", "module", "index.mjs", "export const v = 'esm';\n"],
        ["linked-cjs", "commonjs", "index.cjs", "exports.v = 'cjs';\n"],
      ]) {
        const pkg = path.join(base, "linked", name);
        mkdirSync(pkg, { recursive: true });
        writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, type, exports: `./${file}` }));
        writeFileSync(path.join(pkg, file), code);
        symlinkSync(pkg, path.join(root, "node_modules", name), "junction");
      }
      const entries = {
        "static-import": ["mjs", "import { v } from 'linked-esm';\nexport const got = v;\n"],
        "dynamic-import": ["mjs", "export const got = (await import('linked-esm')).v;\n"],
        "require-call": ["cjs", "exports.got = require('linked-cjs').v;\n"],
      };
      for (const [name, [ext, code]] of Object.entries(entries)) {
        writeFileSync(path.join(root, `${name}.${ext}`), code);
      }
      await using handle = definePrecookedBundles(
        [
          {
            name: "linked",
            entries: Object.fromEntries(
              Object.entries(entries).map(([n, [ext]]) => [n, path.join(root, `${n}.${ext}`)]),
            ),
            cache: false,
            watch: false,
            transitivePackages: "external",
            // The cherry-pick walk meets each external too, and must pass it by.
            subpaths: true,
          },
        ],
        { projectRoot: root, cacheDir: path.join(root, "node_modules", ".precooked") },
      );
      const got: Record<string, unknown> = {};
      for (const name of Object.keys(entries)) {
        got[name] = (
          (await import(pathToFileURL(await precookedNodeEntry(handle, name)).href)) as { got: unknown }
        ).got;
      }
      expect(got).toEqual({ "static-import": "esm", "dynamic-import": "esm", "require-call": "cjs" });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
