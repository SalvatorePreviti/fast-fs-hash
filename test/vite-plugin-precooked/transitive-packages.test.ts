import { readFileSync } from "node:fs";
import path from "node:path";
import type { BuiltBundle } from "vite-plugin-precooked";
import { definePrecookedBundles } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

const jsdomEntry = path.resolve(import.meta.dirname, "../../node_modules/jsdom/lib/api.js");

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
      /\b\w+\(["'`][^"'`]*[/\\]node_modules[/\\][^"'`]*whatwg-mimetype[/\\][^"'`]*["'`]\)/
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
      /\b\w+\(["'`][^"'`]*[/\\]node_modules[/\\][^"'`]*whatwg-mimetype[/\\][^"'`]*["'`]\)/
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
      { transitivePackages: "external" }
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
      { transitivePackages: "bundle" }
    );
    const built = await handle.resolve("h-auto");

    expect(readCode(built).length).toBeGreaterThan(500_000);
    expect(readCode(built)).toContain("MemoryCookieStore");
  });

  test("'external' resolves to absolute paths so version-sensitive deps stay correct", async () => {
    // jsdom ships its own nested `whatwg-mimetype@5` whose API differs
    // from the top-level `@3` install. With external mode, the plugin
    // resolves at build time against jsdom's location and emits an
    // **absolute path** for the runtime require — so Node loads the
    // right copy regardless of where the bundle file lives.
    await using handle = definePrecookedBundles([
      {
        name: "abs-paths",
        entries: { jsdom: jsdomEntry },
        cache: false,
        watch: false,
        transitivePackages: "external",
      },
    ]);
    const built = await handle.resolve("abs-paths");

    // The require call should contain a path segment proving it's the
    // nested copy (`/jsdom/node_modules/whatwg-mimetype/`). Mangled
    // require identifier + template-literal path tolerated.
    expect(readCode(built)).toMatch(
      /\b\w+\(["'`][^"'`]*[/\\]jsdom[/\\]node_modules[/\\]whatwg-mimetype[/\\][^"'`]*["'`]\)/
    );
  });
});
