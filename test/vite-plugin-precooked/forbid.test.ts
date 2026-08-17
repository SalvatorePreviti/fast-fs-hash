import { readFileSync } from "node:fs";
import path from "node:path";
import type { BuiltBundle } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";
import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/cross-bundle");
const vendorEntry = path.join(fixturesDir, "node_modules/vendor-lib/index.mjs");
const pkgBEntry = path.join(fixturesDir, "pkg-b/entry.mjs");

const readCode = (built: BuiltBundle): string => readFileSync(built.file, "utf8");

/**
 * A bundle split away from a dependency has no way to notice it creeping back: the import works, the
 * chunk just grows, and every consumer pays for it again because a merged chunk evaluates whole.
 */
describe("vite-plugin-precooked: forbidden imports", () => {
  test("sees every bare specifier, with the importer that asked for it", async () => {
    const seen: [string, string | undefined][] = [];
    await using handle = definePrecookedBundles([
      {
        name: "b",
        entries: { "pkg-b": pkgBEntry },
        forbid: (specifier, importer) => void seen.push([specifier, importer]),
        cache: false,
        watch: false,
      },
    ]);

    await handle.resolve("b");
    // The specifier as WRITTEN, which is the only spelling a config author can predict — and the
    // importer, without which "something imported this" is not actionable.
    expect(seen).toContainEqual(["vendor-lib", pkgBEntry]);
  });

  test("throwing fails the build, and the thrown message is what gets reported", async () => {
    const why = "enterprise must not reach the community chunk — every consumer would evaluate it";
    await using handle = definePrecookedBundles([
      {
        name: "b",
        entries: { "pkg-b": pkgBEntry },
        forbid(specifier, importer) {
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
      (err: unknown) => err as Error
    );
    expect(error?.message).toContain(why);
    // The consumer's own detail survives — here, which file did it.
    expect(error?.message).toContain("entry.mjs");
  });

  test("a subpath is offered as written, so one check can cover a whole package", async () => {
    const seen: string[] = [];
    await using handle = definePrecookedBundles([
      {
        name: "app",
        entries: { app: path.resolve(import.meta.dirname, "fixtures/cross-bundle-deep/app/entry.mjs") },
        forbid: (specifier) => void seen.push(specifier),
        cache: false,
        watch: false,
      },
    ]);

    await handle.resolve("app");
    // `deep-lib/state`, not `deep-lib`: precooked does not collapse it, so a check that means the
    // package writes that rule itself rather than inheriting one it cannot see.
    expect(seen).toContain("deep-lib/state");
  });

  test("not throwing leaves the build exactly as it was", async () => {
    await using handle = definePrecookedBundles([
      { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
      { name: "b", entries: { "pkg-b": pkgBEntry }, forbid: () => {}, cache: false, watch: false },
    ]);

    // Still externalized to the sibling — the check is a boundary, never a resolution rule.
    expect(readCode(await handle.resolve("b"))).toMatch(/vendor\/node\/entry\./);
  });

  test("tightening the rule rebuilds rather than serving the artifact the old one allowed", async () => {
    const cacheDir = testCacheDir();
    const bundle = { name: "b", entries: { "pkg-b": pkgBEntry }, watch: false } as const;

    // A real (cacheable) build first, so the second handle would hit the cache if `forbid` were
    // invisible to the fingerprint — and would never run the check that should now fail.
    await using permissive = definePrecookedBundles([bundle], { cacheDir });
    await permissive.resolve("b");

    await using strict = definePrecookedBundles(
      [
        {
          ...bundle,
          forbid: (specifier) => {
            if (specifier === "vendor-lib") {
              throw new Error("vendor-lib is not allowed here");
            }
          },
        },
      ],
      { cacheDir }
    );
    await expect(strict.resolve("b")).rejects.toThrow("vendor-lib is not allowed here");
  });
});
