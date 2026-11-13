/**
 * One copy of a file's text per PROCESS, not per isolate.
 *
 * A vitest `threads` run loads the same precooked artifact in every worker, and V8 keeps each module's
 * source string for as long as the module lives — 5.76 MB of isolate heap for a 2.9 MB artifact, in
 * every worker. `sharedSourceTextSync` hands out an external string over one process-wide buffer
 * instead.
 *
 * The teardown case has its own test because it is what a naive implementation gets wrong: node's
 * external-string finalizer fires against an env that no longer exists, so a worker still holding the
 * string when it exits used to segfault the whole process rather than fail a test.
 */

import { mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { afterAll, beforeAll, expect, test } from "vite-plus/test";

import { sharedSourceTextSync } from "../../../packages/fast-fs-hash/src/loader-cache";
import { tmpRoot } from "../_tmp-root";

const ROOT = tmpRoot(join(__dirname, ".."), "source-text-sharing");
const ENTRY = createRequire(__filename).resolve("fast-fs-hash");

/** Non-ASCII on purpose: it forces the two-byte representation, the path an artifact really takes. */
const TEXT = `export const marks = "✅🖍️⏳❌";\n${"export const pad = 'x'.repeat(1);\n".repeat(20000)}`;
const FILE = join(ROOT, "big.mjs");
const ASCII_FILE = join(ROOT, "ascii.mjs");

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(FILE, TEXT);
  writeFileSync(ASCII_FILE, "export const a = 1;\n".repeat(20000));
});
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

test("returns the file's exact text, both representations", () => {
  expect(sharedSourceTextSync(FILE)).toBe(TEXT);
  expect(sharedSourceTextSync(ASCII_FILE)).toBe("export const a = 1;\n".repeat(20000));
});

test("returns undefined rather than throwing when there is nothing to read", () => {
  expect(sharedSourceTextSync(join(ROOT, "absent.mjs"))).toBeUndefined();
  expect(sharedSourceTextSync(ROOT)).toBeUndefined(); // a directory is not a file to read
});

test("skips a file below minBytes, where V8 would copy the string and leave nothing shared", () => {
  const small = join(ROOT, "small.mjs");
  writeFileSync(small, "export const a = 1;\n");
  expect(sharedSourceTextSync(small, 4096)).toBeUndefined();
  // The floor is the caller's policy, not a property of the file: unasked, it still reads.
  expect(sharedSourceTextSync(small)).toBe("export const a = 1;\n");
  expect(sharedSourceTextSync(ASCII_FILE, 4096)).toBeDefined();
});

test("skips a file written inside minAgeMs, where a rounded mtime could still repeat the key", () => {
  const fresh = join(ROOT, "fresh.mjs");
  const text = "export const v = 1;\n".repeat(500);
  writeFileSync(fresh, text);
  expect(sharedSourceTextSync(fresh, 0, 60_000)).toBeUndefined();
  // Nothing has touched it for two minutes, so it cannot be racing its own stamp any more.
  const past = new Date(Date.now() - 120_000);
  utimesSync(fresh, past, past);
  expect(sharedSourceTextSync(fresh, 0, 60_000)).toBe(text);
});

test("a guard of Infinity, or past the clock's range, never shares; a negative one is off", () => {
  const old = join(ROOT, "old.mjs");
  writeFileSync(old, "export const o = 1;\n".repeat(500));
  utimesSync(old, 1_000_000, 1_000_000);
  const inf = Number.POSITIVE_INFINITY;
  const shared = (minBytes: number, minAgeMs: number): boolean =>
    sharedSourceTextSync(old, minBytes, minAgeMs) !== undefined;
  expect([shared(inf, 0), shared(0, inf), shared(0, 1e300), shared(-1, 0), shared(0, -1)]).toEqual([
    false,
    false,
    false,
    true,
    true,
  ]);
});

test.skipIf(process.platform === "win32")(
  "re-reads a file replaced by one of the same size and mtime (as npm, tar -x or cp -p write them)",
  () => {
    const file = join(ROOT, "pinned-mtime.mjs");
    const staged = join(ROOT, "pinned-mtime.next");
    const packed = new Date("1985-10-26T08:15:00Z");
    writeFileSync(file, "export const V='1.2.3'\n".repeat(400));
    utimesSync(file, packed, packed);
    const before = sharedSourceTextSync(file);
    writeFileSync(staged, "export const V='1.2.4'\n".repeat(400));
    utimesSync(staged, packed, packed);
    renameSync(staged, file);
    expect([before?.slice(0, 22), sharedSourceTextSync(file)?.slice(0, 22)]).toEqual([
      "export const V='1.2.3'",
      "export const V='1.2.4'",
    ]);
  },
);

test("re-reads once the file changes", () => {
  const churn = join(ROOT, "churn.mjs");
  writeFileSync(churn, "export const v = 1;\n");
  expect(sharedSourceTextSync(churn)).toBe("export const v = 1;\n");
  writeFileSync(churn, "export const v = 2;\n");
  // Same length, so only the mtime tells them apart: its own, as NTFS can stamp both writes in one clock tick.
  const later = new Date(Date.now() + 60_000);
  utimesSync(churn, later, later);
  expect(sharedSourceTextSync(churn)).toBe("export const v = 2;\n");
});

/**
 * Holds the text and STAYS alive, so the string is still live when the worker is told to exit. The heap is measured
 * after a full collection each side, so only what the text keeps counts, whatever the load. A worker cannot take
 * --expose-gc as an execArgv.
 */
const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { sharedSourceTextSync } = require(workerData.entry);
const v8 = require('node:v8');
v8.setFlagsFromString('--expose-gc');
const collect = require('node:vm').runInNewContext('gc');
(async () => {
  await collect({ type: 'major', execution: 'async' });
  const before = v8.getHeapStatistics().used_heap_size;
  globalThis.__hold = sharedSourceTextSync(workerData.file);
  await collect({ type: 'major', execution: 'async' });
  const after = v8.getHeapStatistics().used_heap_size;
  parentPort.postMessage({ heap: after - before, len: globalThis.__hold.length });
})();
parentPort.on('message', () => process.exit(0));
`;

test("several isolates share one buffer, and exiting while holding it is safe", async () => {
  const live: Worker[] = [];
  const opened: { heap: number; len: number }[] = [];
  try {
    for (let i = 0; i < 4; ++i) {
      opened.push(
        await new Promise((resolve, reject) => {
          const w = new Worker(WORKER, { eval: true, workerData: { file: FILE, entry: ENTRY } });
          live.push(w);
          w.once("message", resolve);
          w.once("error", reject);
        }),
      );
    }

    for (const o of opened) {
      expect(o.len).toBe(TEXT.length);
      // A per-isolate copy would be ~2 bytes per character; an external string costs a header.
      expect(o.heap).toBeLessThan(TEXT.length);
    }
  } finally {
    // Exit order matters: each worker still holds its string, which is the case that used to crash.
    for (const w of live) {
      w.postMessage("exit");
      await new Promise((r) => w.once("exit", r));
    }
  }
});
