/**
 * SourceMap — native Source Map v3 reader.
 *
 * The contract that matters is *agreement*: a stack trace remapped through this
 * must land on the same original position `@jridgewell/trace-mapping` picks, or
 * it is worse than useless. So the lookup cases are asserted against
 * trace-mapping as an oracle, on top of the explicit edge cases below.
 */

import { mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import { encode } from "@jridgewell/sourcemap-codec";
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { SourceMap } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const ROOT = tmpRoot(join(__dirname, ".."), "source-map");

let seq = 0;
/** Write `doc` as a `.map` file and return its path. */
function mapFile(doc: unknown): string {
  const p = join(ROOT, `m${seq++}.js.map`);
  writeFileSync(p, typeof doc === "string" ? doc : JSON.stringify(doc));
  return p;
}

type Segment = [number] | [number, number, number, number] | [number, number, number, number, number];

/** A v3 document from decoded segment lines. */
function makeMap(lines: Segment[][], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 3,
    file: "out.js",
    sources: ["src/a.ts", "src/b.ts"],
    names: ["alpha", "beta"],
    mappings: encode(lines as never),
    ...extra,
  };
}

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe("SourceMap.parse", () => {
  it("reads the header fields and counts", () => {
    const map = SourceMap.parse(
      JSON.stringify(
        makeMap([
          [
            [0, 0, 0, 0],
            [10, 0, 5, 2, 1],
          ],
          [],
          [[4, 1, 9, 0]],
        ]),
      ),
    );
    expect(map.file).toBe("out.js");
    expect(map.sourceRoot).toBe("");
    expect(map.sources).toEqual(["src/a.ts", "src/b.ts"]);
    expect(map.names).toEqual(["alpha", "beta"]);
    expect(map.sourceCount).toBe(2);
    expect(map.lineCount).toBe(3);
    expect(map.segmentCount).toBe(3);
    expect(map.hasSourcesContent).toBe(false);
    map.dispose();
  });

  it("accepts raw UTF-8 bytes as well as a string", () => {
    const doc = JSON.stringify(makeMap([[[0, 0, 0, 0]]]));
    const fromBytes = SourceMap.parse(Buffer.from(doc, "utf8"));
    expect(fromBytes.originalPositionFor(1, 0)).toEqual({ source: "src/a.ts", line: 1, column: 0, name: null });
    fromBytes.dispose();
  });

  it("decodes JSON escapes in sources and names", () => {
    const map = SourceMap.parse(
      JSON.stringify({
        version: 3,
        sources: ["src/café — 😀/a.ts", 'we"ird\\path.ts'],
        names: ["tab\there"],
        mappings: encode([[[0, 1, 0, 0, 0]]] as never),
      }),
    );
    expect(map.sources).toEqual(["src/café — 😀/a.ts", 'we"ird\\path.ts']);
    expect(map.names).toEqual(["tab\there"]);
    expect(map.originalPositionFor(1, 0)?.name).toBe("tab\there");
    map.dispose();
  });

  it("applies sourceRoot to every source it hands back", () => {
    const map = SourceMap.parse(JSON.stringify(makeMap([[[0, 1, 3, 4]]], { sourceRoot: "https://host/root" })));
    expect(map.sourceRoot).toBe("https://host/root");
    expect(map.sources).toEqual(["https://host/root/src/a.ts", "https://host/root/src/b.ts"]);
    expect(map.originalPositionFor(1, 0)?.source).toBe("https://host/root/src/b.ts");
    map.dispose();
  });

  it("tolerates a missing mappings field, an empty map, and unknown keys", () => {
    const empty = SourceMap.parse('{"version":3,"sources":[],"names":[],"x_custom":{"deep":[1,2,{"a":null}]}}');
    expect(empty.sources).toEqual([]);
    expect(empty.originalPositionFor(1, 0)).toBeNull();
    empty.dispose();
  });

  it("decodes a mappings field that carries JSON escapes", () => {
    // `,` is a comma: legal JSON, and nothing a generator emits — but the
    // decoder reads the raw span first and only unescapes when that fails.
    const map = SourceMap.parse('{"version":3,"sources":["a.js"],"names":[],"mappings":"AAAA\\u002CCAAA"}');
    expect(map.segmentCount).toBe(2);
    expect(map.originalPositionFor(1, 1)).toEqual({ source: "a.js", line: 1, column: 0, name: null });
    map.dispose();
  });

  it("grows the segment arrays when the size estimate falls short", () => {
    // One-field segments are 2 bytes each, well under the bytes-per-segment the
    // initial reserve assumes, so this map can only be decoded by regrowing.
    const count = 200000;
    const map = SourceMap.parse(
      JSON.stringify({
        version: 3,
        sources: ["a.js"],
        names: [],
        mappings: Array.from({ length: count }, () => "A").join(","),
      }),
    );
    expect(map.segmentCount).toBe(count);
    expect(map.lineCount).toBe(1);
    map.dispose();

    const rows = 400;
    const perRow = 500;
    const multi = SourceMap.parse(
      JSON.stringify({
        version: 3,
        sources: ["a.js"],
        names: [],
        mappings: Array.from({ length: rows }, () => Array.from({ length: perRow }, () => "A").join(",")).join(";"),
      }),
    );
    expect(multi.segmentCount).toBe(rows * perRow);
    expect(multi.lineCount).toBe(rows);
    multi.dispose();
  });

  it("tolerates a UTF-8 BOM", () => {
    const map = SourceMap.parse(`\uFEFF${JSON.stringify(makeMap([[[0, 0, 4, 0]]]))}`);
    expect(map.originalPositionFor(1, 0)?.line).toBe(5);
    map.dispose();
  });

  it("rejects documents that are not usable source maps", () => {
    expect(() => SourceMap.parse("not json")).toThrow(/not a JSON object/);
    expect(() => SourceMap.parse('{"version":3,"sources":[],"mappings":')).toThrow(/malformed JSON/);
    expect(() => SourceMap.parse('{"version":3,"mappings":"A!A"}')).toThrow(/malformed mappings/);
    expect(() => SourceMap.parse('{"version":2,"mappings":""}')).toThrow(/unsupported source map version/);
    // would wrap onto 3 in an int32 accumulator
    expect(() => SourceMap.parse('{"version":4294967299,"mappings":""}')).toThrow(/unsupported source map version/);
    // a delta that carries a field out of [0, INT32_MAX]
    expect(() => SourceMap.parse('{"version":3,"sources":["a"],"mappings":"AAAA,AAhgggggE"}')).toThrow(
      /malformed mappings/,
    );
    expect(() => SourceMap.parse('{"version":3,"sections":[]}')).toThrow(/sectioned .* not supported/);
  });
});

describe("SourceMap.originalPositionFor", () => {
  const lines: Segment[][] = [
    [
      [0, 0, 0, 0],
      [5, 0, 0, 5, 0],
      [12, 1, 7, 3],
    ],
    [],
    [[2]], // generated-only segment: maps to nothing
    [[8, 1, 20, 1, 1]],
  ];

  it("resolves an exact column hit, with the name when present", () => {
    const map = SourceMap.parse(JSON.stringify(makeMap(lines)));
    expect(map.originalPositionFor(1, 5)).toEqual({ source: "src/a.ts", line: 1, column: 5, name: "alpha" });
    expect(map.originalPositionFor(4, 8)).toEqual({ source: "src/b.ts", line: 21, column: 1, name: "beta" });
    map.dispose();
  });

  it("falls back to the segment before the column (greatest lower bound)", () => {
    const map = SourceMap.parse(JSON.stringify(makeMap(lines)));
    expect(map.originalPositionFor(1, 11)).toEqual({ source: "src/a.ts", line: 1, column: 5, name: "alpha" });
    expect(map.originalPositionFor(1, 9999)).toEqual({ source: "src/b.ts", line: 8, column: 3, name: null });
    map.dispose();
  });

  it("returns null before the first segment, on empty lines, past the end, and on unmapped segments", () => {
    const map = SourceMap.parse(JSON.stringify(makeMap([[[4, 0, 0, 0]], [], [[2]]])));
    expect(map.originalPositionFor(1, 3)).toBeNull(); // before the line's first segment
    expect(map.originalPositionFor(2, 0)).toBeNull(); // empty line
    expect(map.originalPositionFor(3, 5)).toBeNull(); // segment carries no source
    expect(map.originalPositionFor(99, 0)).toBeNull(); // past the last generated line
    map.dispose();
  });

  it("returns null for indices that would silently wrap to int32", () => {
    const map = SourceMap.parse(JSON.stringify(makeMap([[[0, 0, 0, 0]]])));
    for (const bad of [2 ** 32, 2 ** 32 + 1, -(2 ** 32), 0.5, NaN, -1, Infinity]) {
      expect(map.sourceAt(bad), `sourceAt(${bad})`).toBeNull();
      expect(map.nameAt(bad), `nameAt(${bad})`).toBeNull();
      expect(map.sourceContentFor(bad), `sourceContentFor(${bad})`).toBeNull();
    }
    expect(map.sourceAt(0)).toBe("src/a.ts");
    map.dispose();
  });

  it("rejects out-of-range coordinates instead of guessing", () => {
    const map = SourceMap.parse(JSON.stringify(makeMap([[[0, 0, 0, 0]]])));
    expect(() => map.originalPositionFor(0, 0)).toThrow(/line/);
    expect(() => map.originalPositionFor(1, -1)).toThrow(/column/);
    map.dispose();
  });

  it("picks the first of a run of segments sharing a column", () => {
    const map = SourceMap.parse(
      JSON.stringify(
        makeMap([
          [
            [4, 0, 1, 1],
            [4, 1, 2, 2],
            [4, 0, 3, 3],
          ],
        ]),
      ),
    );
    expect(map.originalPositionFor(1, 4)).toEqual({ source: "src/a.ts", line: 2, column: 1, name: null });
    map.dispose();
  });

  it("handles a line whose segments are not emitted in column order", () => {
    // `encode` writes the segments in the order given, so this map really is
    // out of order on the wire — the reader has to sort it to search it.
    const doc = makeMap([
      [
        [30, 0, 9, 0],
        [10, 0, 3, 0],
        [20, 0, 6, 0],
      ],
    ]);
    const map = SourceMap.parse(JSON.stringify(doc));
    expect(map.originalPositionFor(1, 10)?.line).toBe(4);
    expect(map.originalPositionFor(1, 25)?.line).toBe(7);
    expect(map.originalPositionFor(1, 31)?.line).toBe(10);
    expect(map.originalPositionFor(1, 9)).toBeNull();
    map.dispose();
  });
});

describe("SourceMap vs @jridgewell/trace-mapping", () => {
  /** Deterministic pseudo-random map, dense enough to exercise the search. */
  function randomMap(): Record<string, unknown> {
    let state = 0x2f6e2b1;
    const rnd = (n: number): number => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return state % n;
    };
    const sources = Array.from({ length: 12 }, (_, i) => `src/dir${i % 3}/file${i}.ts`);
    const names = Array.from({ length: 20 }, (_, i) => `ident${i}`);
    const lines: Segment[][] = [];
    for (let l = 0; l < 400; l++) {
      const segs: Segment[] = [];
      let column = rnd(4);
      for (let s = 0, n = rnd(14); s < n; s++) {
        column += 1 + rnd(20);
        if (rnd(20) === 0) {
          segs.push([column]);
        } else if (rnd(3) === 0) {
          segs.push([column, rnd(sources.length), rnd(900), rnd(120), rnd(names.length)]);
        } else {
          segs.push([column, rnd(sources.length), rnd(900), rnd(120)]);
        }
      }
      lines.push(segs);
    }
    return { version: 3, file: "big.js", sources, names, mappings: encode(lines as never) };
  }

  it("agrees on every probed position, one call at a time and batched", () => {
    const doc = randomMap();
    const json = JSON.stringify(doc);
    const map = SourceMap.parse(json);
    const oracle = new TraceMap(json);

    // Same probes through the batch API, which must not diverge from the
    // single-position one — it is the path a real stack trace takes.
    const probes: number[] = [];
    for (let line = 1; line <= 401; line += 1) {
      for (let column = 0; column < 260; column += 7) {
        probes.push(line, column);
      }
    }
    const positions = Int32Array.from(probes);
    const batched = new Int32Array((probes.length / 2) * 4);
    const batchHits = map.originalPositionsFor(positions, batched);

    const out = new Int32Array(6);
    let checked = 0;
    let hits = 0;
    for (let i = 0; i < positions.length; i += 2) {
      const line = positions[i];
      const column = positions[i + 1];
      const where = `line ${line} column ${column}`;
      const mine = map.originalPositionFor(line, column);
      const theirs = originalPositionFor(oracle, { line, column });
      checked++;

      // `originalPositionForTo` writes at an offset; the tail must stay untouched.
      out.fill(-7);
      const wrote = map.originalPositionForTo(line, column, out, 2);
      const slot = (i / 2) * 4;

      if (theirs.source === null) {
        expect(mine, where).toBeNull();
        expect(wrote, where).toBe(false);
        expect(batched[slot], where).toBe(-1);
      } else {
        hits++;
        expect(mine, where).toEqual({
          source: theirs.source,
          line: theirs.line,
          column: theirs.column,
          name: theirs.name,
        });
        expect(wrote, where).toBe(true);
        expect([out[0], out[1]], where).toEqual([-7, -7]);
        expect(map.sourceAt(out[2]), where).toBe(theirs.source);
        expect(out[3] + 1, where).toBe(theirs.line);
        expect(out[4], where).toBe(theirs.column);
        expect(out[5] < 0 ? null : map.nameAt(out[5]), where).toBe(theirs.name);
        expect([batched[slot], batched[slot + 1], batched[slot + 2], batched[slot + 3]], where).toEqual([
          out[2],
          out[3],
          out[4],
          out[5],
        ]);
      }
    }
    expect(checked).toBeGreaterThan(10_000);
    expect(hits).toBeGreaterThan(1_000); // guard against a vacuous all-null pass
    expect(batchHits).toBe(hits);
    map.dispose();
  });

  it("rejects batch buffers too small for the requested count", () => {
    const map = SourceMap.parse(JSON.stringify(makeMap([[[0, 0, 0, 0]]])));
    expect(() => map.originalPositionsFor(new Int32Array(2), new Int32Array(4), 2)).toThrow(/large enough/);
    expect(() => map.originalPositionsFor(new Int32Array(4), new Int32Array(4), 2)).toThrow(/large enough/);
    map.dispose();
  });
});

describe("SourceMap.openSync over a replaced file", () => {
  it.skipIf(process.platform === "win32")("re-reads a .map replaced by one of the same size and mtime", () => {
    const path = mapFile(makeMap([[[0, 0, 0, 0]]], { sources: ["src/a.ts"] }));
    const staged = `${path}.next`;
    const packed = new Date("1985-10-26T08:15:00Z");
    utimesSync(path, packed, packed);
    const first = SourceMap.openSync(path);
    writeFileSync(staged, JSON.stringify(makeMap([[[0, 0, 0, 0]]], { sources: ["src/b.ts"] })));
    utimesSync(staged, packed, packed);
    renameSync(staged, path);
    const second = SourceMap.openSync(path);
    expect([first?.sources[0], second?.sources[0]]).toEqual([join(ROOT, "src/a.ts"), join(ROOT, "src/b.ts")]);
    first?.dispose();
    second?.dispose();
  });
});

describe("SourceMap.open / openSync", () => {
  it("reads a file, and async matches sync", async () => {
    const path = mapFile(makeMap([[[0, 0, 4, 2]]]));
    const sync = SourceMap.openSync(path);
    const async = await SourceMap.open(path);
    // Opened from a path, so `sources` are resolved against the map's directory.
    expect(sync?.originalPositionFor(1, 0)).toEqual({
      source: join(ROOT, "src/a.ts"),
      line: 5,
      column: 2,
      name: null,
    });
    expect(async?.originalPositionFor(1, 0)).toEqual(sync?.originalPositionFor(1, 0));
    expect(sync?.sources).toEqual([join(ROOT, "src/a.ts"), join(ROOT, "src/b.ts")]);
    sync?.dispose();
    async?.dispose();
  });

  it("leaves URL-form sources and parsed-from-memory maps unresolved", () => {
    const path = mapFile({
      version: 3,
      sources: ["webpack://app/./src/a.ts", "../up.ts"],
      names: [],
      mappings: encode([[[0, 0, 0, 0]]] as never),
    });
    const map = SourceMap.openSync(path);
    expect(map?.sources).toEqual(["webpack://app/./src/a.ts", join(ROOT, "..", "up.ts")]);
    // No path, no directory to resolve against.
    const inMemory = SourceMap.parse(JSON.stringify(makeMap([[[0, 0, 0, 0]]])));
    expect(inMemory.sources).toEqual(["src/a.ts", "src/b.ts"]);
    map?.dispose();
    inMemory.dispose();
  });

  it("returns null for a missing file rather than throwing", async () => {
    const missing = join(ROOT, "nope.js.map");
    expect(SourceMap.openSync(missing)).toBeNull();
    await expect(SourceMap.open(missing)).resolves.toBeNull();
  });

  it("throws when the file exists but is not a source map", async () => {
    const path = mapFile("<html>not a map</html>");
    expect(() => SourceMap.openSync(path)).toThrow(/not a JSON object/);
    await expect(SourceMap.open(path)).rejects.toThrow(/not a JSON object/);
  });
});

describe("SourceMap.openFor / openForSync", () => {
  /** Write a generated file whose tail carries `directive` (omit for none). */
  function generated(name: string, directive?: string): string {
    const p = join(ROOT, name);
    writeFileSync(p, `console.log(1);\n${directive === undefined ? "" : `//# sourceMappingURL=${directive}\n`}`);
    return p;
  }

  const doc = makeMap([[[0, 0, 6, 1]]]);

  it("follows a relative sourceMappingURL", async () => {
    const mapPath = mapFile(doc);
    const js = generated("with-url.js", `./${basename(mapPath)}`);
    for (const map of [SourceMap.openForSync(js), await SourceMap.openFor(js)]) {
      expect(map?.originalPositionFor(1, 0)?.line).toBe(7);
      map?.dispose();
    }
  });

  it("falls back to the sibling .map when there is no directive", async () => {
    const js = join(ROOT, "no-url.js");
    writeFileSync(js, "console.log(1);\n");
    writeFileSync(`${js}.map`, JSON.stringify(doc));
    for (const map of [SourceMap.openForSync(js), await SourceMap.openFor(js)]) {
      expect(map?.originalPositionFor(1, 0)?.line).toBe(7);
      map?.dispose();
    }
  });

  it("decodes an inline base64 data: map", async () => {
    const js = generated(
      "inline.js",
      `data:application/json;charset=utf-8;base64,${Buffer.from(JSON.stringify(doc)).toString("base64")}`,
    );
    for (const map of [SourceMap.openForSync(js), await SourceMap.openFor(js)]) {
      expect(map?.originalPositionFor(1, 0)?.line).toBe(7);
      // Relative sources resolve against the generated file's own directory.
      expect(map?.sources[0]).toBe(join(ROOT, "src/a.ts"));
      map?.dispose();
    }
  });

  it("decodes an inline percent-encoded data: map", () => {
    const js = generated("inline-plain.js", `data:application/json,${encodeURIComponent(JSON.stringify(doc))}`);
    const map = SourceMap.openForSync(js);
    expect(map?.originalPositionFor(1, 0)?.line).toBe(7);
    map?.dispose();
  });

  it("accepts a file:// URL for the generated file, and a /* */ directive", () => {
    const mapPath = mapFile(doc);
    const js = join(ROOT, "block-comment.js");
    writeFileSync(js, `x\n/*# sourceMappingURL=${basename(mapPath)} */\n`);
    const map = SourceMap.openForSync(pathToFileURL(js).href);
    expect(map?.originalPositionFor(1, 0)?.line).toBe(7);
    map?.dispose();
  });

  it("finds an inline map larger than the tail window", () => {
    const big = makeMap([[[0, 0, 6, 1]]], {
      // pad past the 64KiB tail read so the directive itself falls outside it
      sourcesContent: ["x".repeat(200_000)],
    });
    const js = generated(
      "big-inline.js",
      `data:application/json;base64,${Buffer.from(JSON.stringify(big)).toString("base64")}`,
    );
    const map = SourceMap.openForSync(js);
    expect(map?.originalPositionFor(1, 0)?.line).toBe(7);
    map?.dispose();
  });

  it("does not mistake a media type merely containing `;base64` for base64", () => {
    const js = generated("not-b64.js", `data:application/json;base64x,${encodeURIComponent(JSON.stringify(doc))}`);
    const map = SourceMap.openForSync(js);
    expect(map?.originalPositionFor(1, 0)?.line).toBe(7);
    map?.dispose();
  });

  it("returns null instead of throwing when the directive points at a non-map", async () => {
    // The worst practical case: reading `err.stack` must not raise a second error.
    const notAMap = join(ROOT, "not-a-map.json");
    writeFileSync(notAMap, "<html>nope</html>");
    const js = generated("bad-target.js", "./not-a-map.json");
    expect(SourceMap.openForSync(js)).toBeNull();
    await expect(SourceMap.openFor(js)).resolves.toBeNull();
  });

  it("returns null instead of throwing when the sibling .map, found without a directive, is a non-map", async () => {
    const js = generated("bad-sibling.js");
    writeFileSync(`${js}.map`, "<html>nope</html>");
    expect([SourceMap.openForSync(js), await SourceMap.openFor(js)]).toEqual([null, null]);
  });

  it("returns null for a remote map, a dangling directive, and a missing file", async () => {
    expect(SourceMap.openForSync(generated("remote.js", "https://cdn.example/app.js.map"))).toBeNull();
    expect(SourceMap.openForSync(generated("dangling.js", "./nope.js.map"))).toBeNull();
    expect(SourceMap.openForSync(join(ROOT, "absent.js"))).toBeNull();
    await expect(SourceMap.openFor(join(ROOT, "absent.js"))).resolves.toBeNull();
  });
});

describe("SourceMap.sourceContentFor", () => {
  it("returns embedded content by index or by source path", () => {
    const map = SourceMap.parse(
      JSON.stringify(makeMap([[[0, 0, 0, 0]]], { sourcesContent: ["const a = 1;\n", 'const b = "é";\n'] })),
    );
    expect(map.hasSourcesContent).toBe(true);
    expect(map.sourceContentFor(0)).toBe("const a = 1;\n");
    expect(map.sourceContentFor("src/b.ts")).toBe('const b = "é";\n');
    expect(map.sourceContentFor("src/unknown.ts")).toBeNull();
    map.dispose();
  });

  it("returns null for a null entry and for a map without sourcesContent", () => {
    const withNull = SourceMap.parse(JSON.stringify(makeMap([[[0, 0, 0, 0]]], { sourcesContent: [null, "b\n"] })));
    expect(withNull.sourceContentFor(0)).toBeNull();
    expect(withNull.sourceContentFor(1)).toBe("b\n");
    withNull.dispose();

    const without = SourceMap.parse(JSON.stringify(makeMap([[[0, 0, 0, 0]]])));
    expect(without.hasSourcesContent).toBe(false);
    expect(without.sourceContentFor(0)).toBeNull();
    without.dispose();
  });
});

describe("SourceMap memory", () => {
  /** A map big enough that its native footprint is unambiguous. */
  function heavyMap(): string {
    const lines: Segment[][] = [];
    for (let l = 0; l < 200; l++) {
      const segs: Segment[] = [];
      for (let s = 0; s < 800; s++) {
        segs.push([s * 3, 0, s % 500, s % 40]);
      }
      lines.push(segs);
    }
    return JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings: encode(lines as never) });
  }

  it("reports the native bytes it holds", () => {
    const map = SourceMap.parse(heavyMap());
    expect(map.segmentCount).toBe(160_000);
    // 160k × (4-byte column + 16-byte origin), plus the reserve overshoot.
    expect(map.memoryBytes).toBeGreaterThan(160_000 * 20);
    map.dispose();
  });
});

describe("SourceMap.dispose", () => {
  it("is idempotent and fails loudly on use after dispose", () => {
    const map = SourceMap.parse(JSON.stringify(makeMap([[[0, 0, 0, 0]]])));
    expect(map.originalPositionFor(1, 0)).not.toBeNull();
    map.dispose();
    map.dispose();
    expect(() => map.originalPositionFor(1, 0)).toThrow(/disposed/);
    expect(() => map.sources).toThrow(/disposed/);
  });

  it("is wired to Symbol.dispose", () => {
    const map = SourceMap.parse(JSON.stringify(makeMap([[[0, 0, 0, 0]]])));
    map[Symbol.dispose]();
    expect(() => map.originalPositionFor(1, 0)).toThrow(/disposed/);
  });
});
