/**
 * One decode per FILE, not per isolate.
 *
 * A vitest `threads` run gives every worker its own isolate, and each used to decode the same artifact
 * map the first time a test threw — megabytes of native memory apiece, times the worker count. The
 * decoded form is immutable, so the addon shares one copy process-wide between concurrently-live
 * holders.
 *
 * Asserted on the SECOND isolate's open time rather than on RSS: a cache hit skips the read and a
 * million VLQ digits, so it is orders faster, where RSS is dominated by the isolate itself and settles
 * too slowly to separate the two.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { encode } from "@jridgewell/sourcemap-codec";
import { afterAll, expect, test } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const ROOT = tmpRoot(join(__dirname, ".."), "source-map-sharing");
mkdirSync(ROOT, { recursive: true });
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** Big enough that a per-isolate copy would dwarf the isolate itself. */
function writeBigMap(): string {
  const lines: [number, number, number, number][][] = [];
  for (let line = 0; line < 12000; ++line) {
    const segs: [number, number, number, number][] = [];
    for (let i = 0; i < 60; ++i) {
      segs.push([i * 7, 0, line % 900, i]);
    }
    lines.push(segs);
  }
  const file = join(ROOT, "big.js.map");
  writeFileSync(
    file,
    JSON.stringify({ version: 3, file: "big.js", sources: ["a.ts", "b.ts"], names: [], mappings: encode(lines) }),
  );
  return file;
}

/** Opens the map, times it, and HOLDS it — a released map is allowed to be decoded again. */
const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { SourceMap } = require(workerData.entry);
const t = process.hrtime.bigint();
const map = SourceMap.openSync(workerData.file);
const ms = Number(process.hrtime.bigint() - t) / 1e6;
if (!map) { throw new Error('worker: map did not open'); }
parentPort.postMessage({ ms, at: JSON.stringify(map.originalPositionFor(1, 7)) });
parentPort.on('message', () => process.exit(0));
`;

interface Opened {
  ms: number;
  at: string;
}

/** Sequential on purpose: worker N+1 must find what worker N put in the cache. */
async function openInFreshIsolate(workerData: Record<string, unknown>, held: Worker[]): Promise<Opened> {
  return new Promise<Opened>((resolve, reject) => {
    const w = new Worker(WORKER, { eval: true, workerData });
    held.push(w);
    w.once("message", resolve);
    w.once("error", reject);
  });
}

test("a second isolate reuses the first isolate's decoded map", async () => {
  const file = writeBigMap();
  const entry = createRequire(__filename).resolve("fast-fs-hash");
  const held: Worker[] = [];

  try {
    const opens: Opened[] = [];
    for (let i = 0; i < 4; ++i) {
      opens.push(await openInFreshIsolate({ file, entry }, held));
    }

    // Same answer everywhere — sharing must not change what a lookup returns.
    for (const o of opens) {
      expect(o.at).toBe(opens[0]?.at);
      expect(JSON.parse(o.at)).toMatchObject({ line: expect.any(Number) });
    }

    // The first isolate reads and decodes; the rest take the shared copy. Measured 3.0ms vs 0.05ms, so
    // an eighth of the first is a wide margin against a slow or loaded machine, and still nowhere near
    // reachable if each isolate were decoding its own.
    const first = opens[0] as Opened;
    for (const later of opens.slice(1)) {
      expect(later.ms).toBeLessThan(first.ms / 8);
    }
  } finally {
    for (const w of held) {
      w.postMessage("exit");
      await new Promise((r) => w.once("exit", r));
    }
  }
});
