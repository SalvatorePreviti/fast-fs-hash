/**
 * Benchmark: SourceMap — native vs `@jridgewell/trace-mapping`, the reference
 * JS reader (what vite, vitest and rollup all end up using).
 *
 * The number that matters is the COLD one. A source map is read on the error
 * path: the first stack trace through a bundle pays `JSON.parse` on a multi-MB
 * document plus a full VLQ decode that allocates one array per segment, and
 * every test worker pays it separately.
 *
 * `new TraceMap()` is lazy — it only runs `JSON.parse`, and decodes on the first
 * lookup — so a constructor-vs-parse row would compare different work. Every
 * cold row below therefore forces the decode on both sides.
 *
 * The fixture mirrors a real prebundled-dependency map measured from a rolldown
 * bundle: ~4.5MB of mappings over ~220 very long generated lines (~3900 segments
 * each), with the small deltas real generators emit.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encode } from "@jridgewell/sourcemap-codec";
import { decodedMappings, originalPositionFor, TraceMap, traceSegment } from "@jridgewell/trace-mapping";
import { SourceMap } from "fast-fs-hash";
import { bench, describe } from "vitest";
import { getBenchOptions } from "./_bench-options";

const ROOT = join(tmpdir(), `fast-fs-hash-source-map-bench-${process.pid}`);
const MAP_PATH = join(ROOT, "big.js.map");

function buildFixture(): string {
  let state = 0x2f6e2b1;
  const rnd = (n: number): number => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state % n;
  };
  const sources = Array.from({ length: 1131 }, (_, i) => `../../node_modules/pkg${i % 90}/dist/chunk-${i}.js`);
  const names = Array.from({ length: 1077 }, (_, i) => `ident${i}`);
  const lines: number[][][] = [];
  let sourceIndex = 0;
  let sourceLine = 0;
  let sourceColumn = 0;
  for (let l = 0; l < 222; l++) {
    const segs: number[][] = [];
    let column = 0;
    for (let s = 0; s < 3900; s++) {
      column += 1 + rnd(14);
      // A bundle walks one source at a time, mostly forward a line or two.
      if (rnd(400) === 0) {
        sourceIndex = rnd(sources.length);
        sourceLine = rnd(3000);
      } else if (rnd(6) === 0) {
        sourceLine += rnd(3);
      }
      sourceColumn = rnd(90);
      segs.push(
        rnd(8) === 0
          ? [column, sourceIndex, sourceLine, sourceColumn, rnd(names.length)]
          : [column, sourceIndex, sourceLine, sourceColumn]
      );
    }
    lines.push(segs);
  }
  const doc = JSON.stringify({ version: 3, file: "big.js", sources, names, mappings: encode(lines as never) });
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(MAP_PATH, doc);
  return doc;
}

const JSON_DOC = buildFixture();
const JSON_BYTES = readFileSync(MAP_PATH);

/** The ~10 distinct positions one stack trace resolves. */
const FRAMES = Array.from({ length: 10 }, (_, i) => [1 + i * 21, 1000 + i * 4099] as const);

const OUT = new Int32Array(4);
const POSITIONS = Int32Array.from(FRAMES.flat());
const MANY = new Int32Array(FRAMES.length * 4);

describe("source map — cold (parse + one stack trace)", () => {
  bench(
    "native (SourceMap.parse)",
    () => {
      const map = SourceMap.parse(JSON_DOC);
      for (const [line, column] of FRAMES) {
        map.originalPositionFor(line, column);
      }
      map.dispose();
    },
    getBenchOptions({ warmupIterations: 2, time: 1500 })
  );
  bench(
    "@jridgewell/trace-mapping (new TraceMap)",
    () => {
      const map = new TraceMap(JSON_DOC);
      for (const [line, column] of FRAMES) {
        originalPositionFor(map, { line, column });
      }
    },
    getBenchOptions({ warmupIterations: 2, time: 1500 })
  );
});

describe("source map — cold from disk (read + parse + one stack trace)", () => {
  bench(
    "native (SourceMap.openSync)",
    () => {
      const map = SourceMap.openSync(MAP_PATH);
      for (const [line, column] of FRAMES) {
        map?.originalPositionFor(line, column);
      }
      map?.dispose();
    },
    getBenchOptions({ warmupIterations: 2, time: 1500 })
  );
  bench(
    "Node.js (readFileSync + TraceMap)",
    () => {
      const map = new TraceMap(readFileSync(MAP_PATH, "utf8"));
      for (const [line, column] of FRAMES) {
        originalPositionFor(map, { line, column });
      }
    },
    getBenchOptions({ warmupIterations: 2, time: 1500 })
  );
});

describe("source map — decode only (no lookups)", () => {
  bench(
    "native (from bytes, no JS string)",
    () => {
      SourceMap.parse(JSON_BYTES).dispose();
    },
    getBenchOptions({ warmupIterations: 2, time: 1500 })
  );
  bench(
    "native (from string)",
    () => {
      SourceMap.parse(JSON_DOC).dispose();
    },
    getBenchOptions({ warmupIterations: 2, time: 1500 })
  );
  bench(
    "@jridgewell/trace-mapping (JSON.parse + decodedMappings)",
    () => {
      decodedMappings(new TraceMap(JSON_DOC));
    },
    getBenchOptions({ warmupIterations: 2, time: 1500 })
  );
});

describe("source map — warm lookup (10 frames)", () => {
  const nativeMap = SourceMap.parse(JSON_DOC);
  const traceMap = new TraceMap(JSON_DOC);
  decodedMappings(traceMap); // force the lazy decode out of the timed region

  bench(
    "native (originalPositionsFor, one call for the stack)",
    () => {
      nativeMap.originalPositionsFor(POSITIONS, MANY, FRAMES.length);
    },
    getBenchOptions()
  );
  bench(
    "native (originalPositionForTo, no allocation)",
    () => {
      for (const [line, column] of FRAMES) {
        nativeMap.originalPositionForTo(line, column, OUT);
      }
    },
    getBenchOptions()
  );
  bench(
    "@jridgewell/trace-mapping (traceSegment, no allocation)",
    () => {
      for (const [line, column] of FRAMES) {
        traceSegment(traceMap, line - 1, column);
      }
    },
    getBenchOptions()
  );
  bench(
    "native (originalPositionFor)",
    () => {
      for (const [line, column] of FRAMES) {
        nativeMap.originalPositionFor(line, column);
      }
    },
    getBenchOptions()
  );
  bench(
    "@jridgewell/trace-mapping (originalPositionFor)",
    () => {
      for (const [line, column] of FRAMES) {
        originalPositionFor(traceMap, { line, column });
      }
    },
    getBenchOptions()
  );
});
