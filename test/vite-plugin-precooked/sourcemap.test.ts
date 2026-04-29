import path from "node:path";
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

    expect(built.mergedMap).not.toBeNull();
    const map = JSON.parse(built.mergedMap as string) as SourceMapV3;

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

  test("source map preserves the source content for offline stack-trace mapping", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "sm-content",
        entries: { "@precooked-fixtures/throwing-pkg": fixtureEntry },
        cache: false,
      },
    ]);
    const built = await handle.resolve("sm-content");
    const map = JSON.parse(built.mergedMap as string) as SourceMapV3;

    expect(Array.isArray(map.sourcesContent)).toBe(true);
    const sources = map.sources as readonly string[];
    const sourcesContent = map.sourcesContent as readonly (string | null)[];
    const idx = sources.findIndex((s) => s.endsWith("index.mjs"));
    expect(idx).toBeGreaterThanOrEqual(0);
    const content = sourcesContent[idx];
    expect(typeof content).toBe("string");
    // The throw is the discriminating fragment of the original source.
    expect((content as string).includes('throw new Error("boom from throwing-pkg")')).toBe(true);
  });
});
