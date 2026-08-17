/**
 * An alias that rewrites a module inside a precooked package has to reach the rolldown build too, or
 * the artifact is built from source the project would never run — silently, with no error, because
 * vite's alias plugin only ever sees the consumer's graph.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";
import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const dir = path.resolve(import.meta.dirname, "fixtures/dual-pkg");

/** `consumer.mjs` bare-imports `dual-pkg`, whose declared entry exports `build = "esm"`. */
function host(slot: string, aliases: { find: string | RegExp; replacement: string }[]) {
  return definePrecookedBundles(
    [
      {
        name: "alias-host",
        entries: {
          "@precooked-fixtures/dual-pkg": path.join(dir, "esm.mjs"),
          "@precooked-fixtures/dual-consumer": path.join(dir, "consumer.mjs"),
        },
        aliases,
        watch: false,
      },
    ],
    { cacheDir: path.join(testCacheDir(), slot) }
  );
}

async function consumedBuild(slot: string, aliases: { find: string | RegExp; replacement: string }[]) {
  const file = await precookedNodeEntry(host(slot, aliases), "@precooked-fixtures/dual-consumer");
  return ((await import(pathToFileURL(file).href)) as { consumedBuild?: string }).consumedBuild;
}

describe("vite-plugin-precooked: aliases", () => {
  test("a string alias retargets a bare import inside the bundle", async () => {
    const build = await consumedBuild("string", [
      { find: "@precooked-fixtures/dual-pkg", replacement: path.join(dir, "cjs.js") },
    ]);
    // Without the alias this is "esm" — the declared entry. See declared-entry-resolution.test.ts.
    expect(build).toBe("cjs");
  });

  test("a RegExp alias replaces only what it matched", async () => {
    // Whole-specifier, because the replacement substitutes the match: a `/dual-pkg$/` would leave the
    // `@precooked-fixtures/` prefix glued to an absolute path.
    const build = await consumedBuild("regexp", [
      { find: /^@precooked-fixtures\/dual-pkg$/, replacement: path.join(dir, "cjs.js") },
    ]);
    expect(build).toBe("cjs");
  });

  test("an alias that matches nothing leaves resolution alone", async () => {
    expect(await consumedBuild("miss", [{ find: "not-a-real-package", replacement: path.join(dir, "cjs.js") }])).toBe(
      "esm"
    );
  });

  test("an aliased dependency can still be externalized", async () => {
    // The alias decides WHICH file; `transitivePackages` still decides inline-vs-external. Before, an
    // alias rewrote the specifier to a path before externalization could see it, so an aliased
    // dependency could only ever be inlined — and a package pinned this way (a suite pinning `react`
    // past a copy its own dependency keeps) ended up as a second instance beside the one vite serves.
    const handle = definePrecookedBundles(
      [
        {
          name: "alias-external",
          entries: { "@precooked-fixtures/dual-consumer": path.join(dir, "consumer.mjs") },
          aliases: [{ find: "@precooked-fixtures/dual-pkg", replacement: path.join(dir, "cjs.js") }],
          transitivePackages: "external",
          watch: false,
        },
      ],
      { cacheDir: path.join(testCacheDir(), "alias-external") }
    );
    const file = await precookedNodeEntry(handle, "@precooked-fixtures/dual-consumer");
    // Externalized to the aliased file, so the value is the aliased one and the artifact imports it
    // rather than containing it.
    expect(((await import(pathToFileURL(file).href)) as { consumedBuild?: string }).consumedBuild).toBe("cjs");
    expect(readFileSync((await handle.resolve("alias-external")).file, "utf8")).toContain("cjs.js");
  });

  test("a different alias is a different cache entry", async () => {
    const a = await host("fp-a", [{ find: "x", replacement: "/a" }]).resolve("alias-host");
    const b = await host("fp-b", [{ find: "x", replacement: "/b" }]).resolve("alias-host");
    // Same inputs otherwise: only the alias differs, and it must not be served from the other's cache.
    expect(path.basename(a.file)).not.toBe(path.basename(b.file));
  });
});
