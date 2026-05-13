import { readFileSync } from "node:fs";
import path from "node:path";
import type { BuiltBundle } from "vite-plugin-precooked";
import { definePrecookedBundles } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/throwing-pkg/index.mjs");

interface SourceMapV3 {
  version: number;
  sources?: readonly string[];
  sourcesContent?: readonly (string | null)[];
  mappings?: string;
  names?: readonly string[];
}

/** Read the source map written next to the merged bundle. */
const readMap = (built: BuiltBundle): SourceMapV3 =>
  JSON.parse(readFileSync(`${built.file}.map`, "utf8")) as SourceMapV3;

describe("vite-plugin-precooked: source map", () => {
  test("merged bundle ships a v3 source map with original sources and non-empty mappings", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "sm",
        entries: { "@precooked-fixtures/throwing-pkg": fixtureEntry },
        cache: false,
      },
    ]);
    const built = await handle.resolve("sm");

    const map = readMap(built);
    expect(map.version).toBe(3);
    expect(typeof map.mappings).toBe("string");
    expect((map.mappings as string).length).toBeGreaterThan(0);

    // Source paths in the map should reference the *original* on-disk file,
    // not the merged virtual id. Otherwise stack frames produced by tools
    // that read the map (devtools, error overlays, source-map-support)
    // would point at "\0precooked-merged:sm" rather than the user's code.
    expect(Array.isArray(map.sources)).toBe(true);
    const sources = map.sources as readonly string[];
    const matchesEntry = sources.some((s) => s.includes("throwing-pkg") && s.endsWith("index.mjs"));
    expect(matchesEntry).toBe(true);
  });

  test("merged map embeds `sourcesContent` so vite's loader doesn't disk-resolve sources", async () => {
    // Vite's `injectSourcesContent` (in vite-node + the dev server) tries
    // to fill in `sourcesContent` from disk when it's missing — but its
    // package-root check refuses to read files outside the
    // `node_modules/.precooked/` parent of our `.precook.mjs`. That floods
    // stderr with "points to a source file outside its package" /
    // "points to missing source files" warnings on every test run. Embedding
    // `sourcesContent` short-circuits that path entirely.
    await using handle = definePrecookedBundles([
      {
        name: "sm-content",
        entries: { "@precooked-fixtures/throwing-pkg": fixtureEntry },
        cache: false,
      },
    ]);
    const built = await handle.resolve("sm-content");
    const map = readMap(built);

    expect(Array.isArray(map.sourcesContent)).toBe(true);
    expect((map.sourcesContent as readonly (string | null)[]).length).toBeGreaterThan(0);
    expect(typeof map.mappings).toBe("string");
    expect((map.mappings as string).length).toBeGreaterThan(0);
  });
});
