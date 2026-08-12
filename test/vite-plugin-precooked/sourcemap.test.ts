import { readFileSync } from "node:fs";
import path from "node:path";
import type { BuiltBundle, SourceMapsOption } from "vite-plugin-precooked";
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

/** Single-bundle handle for the throwing-pkg fixture. */
const makeHandle = (name: string, sourceMaps?: SourceMapsOption) =>
  definePrecookedBundles([
    { name, entries: { "@precooked-fixtures/throwing-pkg": fixtureEntry }, cache: false, sourceMaps },
  ]);

describe("vite-plugin-precooked: source map", () => {
  test("merged bundle ships a v3 source map with original sources and non-empty mappings", async () => {
    await using handle = makeHandle("sm");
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

  test("bundle has no `//# sourceMappingURL=` directive by default (hidden mode)", async () => {
    await using handle = makeHandle("sm-hidden");
    const built = await handle.resolve("sm-hidden");
    const bundleSource = readFileSync(built.file, "utf8");
    expect(bundleSource).not.toMatch(/\/\/# sourceMappingURL=/);
  });

  test("merged map omits `sourcesContent` by default — only external tools need it", async () => {
    await using handle = makeHandle("sm-content");
    const built = await handle.resolve("sm-content");
    const map = readMap(built);

    expect(typeof map.mappings).toBe("string");
    expect((map.mappings as string).length).toBeGreaterThan(0);
    if (map.sourcesContent !== undefined) {
      for (const c of map.sourcesContent) {
        expect(c).toBeNull();
      }
    }
  });

  test("opt-in: `sourceMaps.includeSourceMappingURL: true` emits the directive", async () => {
    await using handle = makeHandle("sm-url-on", { includeSourceMappingURL: true });
    const built = await handle.resolve("sm-url-on");
    const bundleSource = readFileSync(built.file, "utf8");
    expect(bundleSource).toMatch(/\/\/# sourceMappingURL=sm-url-on\.[0-9a-f]+\.precook\.mjs\.map/);
  });

  test("opt-in: `sourceMaps.includeSourcesContent: true` embeds original source text", async () => {
    await using handle = makeHandle("sm-content-on", { includeSourcesContent: true });
    const built = await handle.resolve("sm-content-on");
    const map = readMap(built);

    expect(Array.isArray(map.sourcesContent)).toBe(true);
    const contents = map.sourcesContent as readonly (string | null)[];
    expect(contents.length).toBeGreaterThan(0);
    expect(contents.some((c) => typeof c === "string" && c.length > 0)).toBe(true);
  });

  test("toggling sourceMaps shape invalidates the fingerprint (different cache files)", async () => {
    await using h1 = makeHandle("sm-fp", {});
    await using h2 = makeHandle("sm-fp", { includeSourceMappingURL: true });
    await using h3 = makeHandle("sm-fp", { includeSourcesContent: true });
    const [b1, b2, b3] = await Promise.all([h1.resolve("sm-fp"), h2.resolve("sm-fp"), h3.resolve("sm-fp")]);
    expect(b1.file).not.toBe(b2.file);
    expect(b1.file).not.toBe(b3.file);
    expect(b2.file).not.toBe(b3.file);
  });
});
