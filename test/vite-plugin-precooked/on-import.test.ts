import { readFileSync } from "node:fs";
import path from "node:path";

import type { BuiltBundle, PrecookedImport } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/cross-bundle");
const vendorEntry = path.join(fixturesDir, "node_modules/vendor-lib/index.mjs");
const pkgBEntry = path.join(fixturesDir, "pkg-b/entry.mjs");
const deepDir = path.resolve(import.meta.dirname, "fixtures/cross-bundle-deep");
const deepAppEntry = path.join(deepDir, "app/entry.mjs");

const readCode = (built: BuiltBundle): string => readFileSync(built.file, "utf8");

/**
 * `onImport` answers "where is this import going", which is the question a split bundle is an answer
 * to — and the one nothing else reports, because every wrong answer still builds and still runs.
 */
describe("vite-plugin-precooked: onImport", () => {
  test("reports the specifier as written, the importer, and the bundle", async () => {
    const seen: PrecookedImport[] = [];
    await using handle = definePrecookedBundles([
      {
        name: "b",
        entries: { "pkg-b": pkgBEntry },
        onImport: (info) => void seen.push(info),
        cache: false,
        watch: false,
      },
    ]);

    await handle.resolve("b");
    const hit = seen.find((i) => i.specifier === "vendor-lib");
    // The specifier as WRITTEN, which is the only spelling a config author can predict — and the
    // importer, without which "something imported this" is not actionable.
    expect(hit?.importer).toBe(pkgBEntry);
    expect(hit?.bundle).toBe("b");
  });

  test("names the bundle that will own a shared dependency", async () => {
    const seen: PrecookedImport[] = [];
    await using handle = definePrecookedBundles([
      { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
      {
        name: "b",
        entries: { "pkg-b": pkgBEntry },
        onImport: (info) => void seen.push(info),
        cache: false,
        watch: false,
      },
    ]);

    await handle.resolve("b");
    // The whole point of declaring `vendor-lib` elsewhere: one instance, and a name for who holds it.
    expect(seen.find((i) => i.specifier === "vendor-lib")).toMatchObject({
      placement: "sibling",
      owner: "vendor",
    });
  });

  test("an unowned dependency reports the placement transitivePackages chose", async () => {
    const bySpecifier = new Map<string, PrecookedImport>();
    await using handle = definePrecookedBundles([
      {
        name: "b",
        entries: { "pkg-b": pkgBEntry },
        transitivePackages: "external",
        onImport: (info) => void bySpecifier.set(info.specifier, info),
        cache: false,
        watch: false,
      },
    ]);

    await handle.resolve("b");
    // Nobody declared it, and `transitivePackages` said to leave it on disk.
    expect(bySpecifier.get("vendor-lib")?.placement).toBe("external");
    expect(bySpecifier.get("vendor-lib")?.owner).toBeUndefined();
  });

  test("a deep import into a sibling's package reports that sibling, spelled as written", async () => {
    const seen: PrecookedImport[] = [];
    await using handle = definePrecookedBundles([
      {
        name: "owner",
        entries: { "deep-lib": path.join(deepDir, "node_modules/deep-lib/index.mjs") },
        subpaths: true,
        cache: false,
        watch: false,
      },
      {
        name: "app",
        entries: { app: deepAppEntry },
        onImport: (info) => void seen.push(info),
        cache: false,
        watch: false,
      },
    ]);

    await handle.resolve("app");
    // `deep-lib/state`, not `deep-lib`: precooked does not collapse it, so a rule that means the
    // package writes that itself rather than inheriting one it cannot see.
    expect(seen.find((i) => i.specifier === "deep-lib/state")).toMatchObject({
      placement: "sibling",
      owner: "owner",
    });
  });

  test("throwing fails the build, and the thrown message is what gets reported", async () => {
    const why = "enterprise must not reach the community chunk — every consumer would evaluate it";
    await using handle = definePrecookedBundles([
      {
        name: "b",
        entries: { "pkg-b": pkgBEntry },
        onImport({ specifier, importer }) {
          if (specifier === "vendor-lib") {
            throw new Error(`${importer}: ${why}`);
          }
        },
        cache: false,
        watch: false,
      },
    ]);

    const error = await handle.resolve("b").then(
      () => undefined,
      (err: unknown) => err as Error,
    );
    expect(error?.message).toContain(why);
    // The consumer's own detail survives — here, which file did it.
    expect(error?.message).toContain("entry.mjs");
  });

  test("returning nothing leaves the build exactly as it was", async () => {
    await using handle = definePrecookedBundles([
      { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
      { name: "b", entries: { "pkg-b": pkgBEntry }, onImport: () => {}, cache: false, watch: false },
    ]);

    // Still externalized to the sibling — an observer that only looks changes nothing.
    expect(readCode(await handle.resolve("b"))).toMatch(/vendor\/node\/entry\./);
  });

  test('"inline" takes one import back off a sibling that would otherwise own it', async () => {
    await using handle = definePrecookedBundles([
      { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
      {
        name: "b",
        entries: { "pkg-b": pkgBEntry },
        // Deliberately a second copy of `vendor-lib`: the override exists for the case where you know
        // the sharing is what you do not want, not to make it easy to lose an instance by accident.
        onImport: ({ specifier }) => (specifier === "vendor-lib" ? "inline" : undefined),
        cache: false,
        watch: false,
      },
    ]);

    const code = readCode(await handle.resolve("b"));
    expect(code).not.toMatch(/vendor\/node\/entry\./);
    // Copied in, not merely re-pointed: the sibling's proxy is gone and the code is here.
    expect(code).toContain("vendor-lib-inlined-source");
  });

  test('"external" declines a sibling link and leaves the import on disk', async () => {
    await using handle = definePrecookedBundles([
      { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
      {
        name: "b",
        entries: { "pkg-b": pkgBEntry },
        onImport: ({ specifier }) => (specifier === "vendor-lib" ? "external" : undefined),
        cache: false,
        watch: false,
      },
    ]);

    const code = readCode(await handle.resolve("b"));
    expect(code).not.toMatch(/vendor\/node\/entry\./);
    expect(code).not.toContain("vendor-lib-inlined-source");
  });

  test("tightening the rule rebuilds rather than serving the artifact the old one allowed", async () => {
    const cacheDir = testCacheDir();
    const bundle = { name: "b", entries: { "pkg-b": pkgBEntry }, watch: false } as const;

    // A real (cacheable) build first, so the second handle would hit the cache if `onImport` were
    // invisible to the fingerprint — and would never run the check that should now fail.
    await using permissive = definePrecookedBundles([bundle], { cacheDir });
    await permissive.resolve("b");

    await using strict = definePrecookedBundles(
      [
        {
          ...bundle,
          onImport: ({ specifier }) => {
            if (specifier === "vendor-lib") {
              throw new Error("vendor-lib is not allowed here");
            }
          },
        },
      ],
      { cacheDir },
    );
    await expect(strict.resolve("b")).rejects.toThrow("vendor-lib is not allowed here");
  });
});
