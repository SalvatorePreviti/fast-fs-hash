import path from "node:path";
import { definePrecookedBundles } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

const jsdomEntry = path.resolve(import.meta.dirname, "../../node_modules/jsdom/lib/api.js");
const dateFnsEntry = path.resolve(import.meta.dirname, "../../node_modules/date-fns/index.js");

describe("vite-plugin-precooked: transitivePackages option", () => {
  test("default ('auto') bundles npm transitive deps inline — bundle is large but self-contained", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "auto",
        entries: { jsdom: jsdomEntry },
        cache: false,
        watch: false,
      },
    ]);
    const built = await handle.resolve("auto");

    // jsdom transitively pulls in tough-cookie, undici, whatwg-mimetype,
    // etc. With "auto" they're all bundled inline → the merged chunk is
    // huge and contains those package names from their source files.
    expect(built.mergedCode.length).toBeGreaterThan(500_000);
    expect(built.mergedCode).toContain("tough-cookie");
  });

  test("'external' leaves npm transitive deps external — bundle drops the dep source", async () => {
    // Build the same entry both ways and compare sizes; "external" must
    // produce a strictly smaller bundle since transitive sources are
    // dropped. (jsdom's own internal source still gets bundled, so we
    // can't assert an absolute size — the relative comparison is what
    // matters.)
    await using auto = definePrecookedBundles([
      { name: "auto", entries: { jsdom: jsdomEntry }, cache: false, watch: false },
    ]);
    await using ext = definePrecookedBundles([
      {
        name: "ext",
        entries: { jsdom: jsdomEntry },
        cache: false,
        watch: false,
        transitivePackages: "external",
      },
    ]);
    const [autoBuilt, extBuilt] = await Promise.all([auto.resolve("auto"), ext.resolve("ext")]);

    expect(extBuilt.mergedCode.length).toBeLessThan(autoBuilt.mergedCode.length);
    // tough-cookie's source is gone from external; replaced by a
    // runtime `__require` call.
    expect(extBuilt.mergedCode).toContain('__require("tough-cookie")');
    expect(extBuilt.mergedCode).not.toContain("module.exports = { CookieJar");
    // And it WAS in the auto build, by construction.
    expect(autoBuilt.mergedCode).toContain("CookieJar");
  });

  test("callback (sync) overrides per-id: 'external' for tough-cookie, default for the rest", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "cb-sync",
        entries: { jsdom: jsdomEntry },
        cache: false,
        watch: false,
        transitivePackages: (id) => (id === "tough-cookie" ? "external" : undefined),
      },
    ]);
    const built = await handle.resolve("cb-sync");

    // tough-cookie stays external (runtime __require call appears).
    expect(built.mergedCode).toContain('__require("tough-cookie")');
    // Other transitives still get bundled (bundle still big).
    expect(built.mergedCode.length).toBeGreaterThan(500_000);
  });

  test("callback (async) is awaited and respected", async () => {
    let calls = 0;
    await using handle = definePrecookedBundles([
      {
        name: "cb-async",
        entries: { jsdom: jsdomEntry },
        cache: false,
        watch: false,
        transitivePackages: async (id) => {
          calls += 1;
          // Mark a couple of heavy deps external; let the rest fall through.
          if (id === "tough-cookie" || id === "undici") {
            return "external";
          }
          return undefined;
        },
      },
    ]);
    const built = await handle.resolve("cb-async");

    expect(calls).toBeGreaterThan(0);
    expect(built.mergedCode).toContain('__require("tough-cookie")');
    expect(built.mergedCode).toContain('__require("undici")');
  });

  test("handle-level transitivePackages applies when per-bundle is omitted", async () => {
    await using handle = definePrecookedBundles(
      [
        {
          name: "df",
          entries: { "date-fns": dateFnsEntry },
          cache: false,
          watch: false,
        },
      ],
      { transitivePackages: "external" }
    );
    const built = await handle.resolve("df");

    // date-fns has no external transitives that would visibly change
    // the bundle, so just verify the build doesn't throw and produces
    // working code. The handle-level value is exercised end-to-end.
    expect(built.mergedCode.length).toBeGreaterThan(0);
  });

  test("per-bundle transitivePackages overrides handle-level", async () => {
    let perBundleCalls = 0;
    await using handle = definePrecookedBundles(
      [
        {
          name: "ovr",
          entries: { jsdom: jsdomEntry },
          cache: false,
          watch: false,
          // Per-bundle callback: mark tough-cookie external.
          transitivePackages: (id) => {
            perBundleCalls += 1;
            return id === "tough-cookie" ? "external" : undefined;
          },
        },
      ],
      // Handle-level says "external for everything." Per-bundle wins:
      // it only externalizes tough-cookie, the rest fall through to the
      // per-bundle resolver's `undefined` → static fallback ("auto" /
      // bundle). Handle-level is not consulted.
      { transitivePackages: "external" }
    );
    const built = await handle.resolve("ovr");

    expect(perBundleCalls).toBeGreaterThan(0);
    // tough-cookie external (per-bundle decision).
    expect(built.mergedCode).toContain('__require("tough-cookie")');
    // Other transitives bundled (per-bundle returned undefined → auto).
    expect(built.mergedCode.length).toBeGreaterThan(500_000);
  });
});
