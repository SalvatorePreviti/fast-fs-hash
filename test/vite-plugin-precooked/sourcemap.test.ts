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

  test("merged map drops `sourcesContent` to keep the IPC payload small", async () => {
    // Vitest base64-inlines the load-hook map into the code that
    // travels through the parent→worker IPC pipe to every isolated
    // worker. For a jsdom-class bundle, sourcesContent is ~70% of the
    // map's bytes — stripping it cuts roughly that fraction off the
    // per-worker payload. Position remap (file:line:col in stack
    // frames) only needs `mappings`, not `sourcesContent`. The cost
    // is that error code-frame snippets won't be inlined; the
    // original source files remain on disk in `node_modules`.
    await using handle = definePrecookedBundles([
      {
        name: "sm-content",
        entries: { "@precooked-fixtures/throwing-pkg": fixtureEntry },
        cache: false,
      },
    ]);
    const built = await handle.resolve("sm-content");
    const map = readMap(built);

    expect(map.sourcesContent).toBeUndefined();
    // Sanity: mappings is the field that drives the position remap;
    // it's still present and non-empty.
    expect(typeof map.mappings).toBe("string");
    expect((map.mappings as string).length).toBeGreaterThan(0);
  });
});
