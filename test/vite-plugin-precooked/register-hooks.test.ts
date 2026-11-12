/**
 * The `registerHooks` option, end to end: node's loader hands out the artifact's text from one
 * process-wide buffer instead of each worker reading and holding its own copy.
 *
 * Worth a test of its own because nothing else notices it working — the module evaluates identically
 * either way, and the only observable is the heap it did not allocate. The negative control is the
 * point: without the hook the same artifact costs about two bytes per character, in every worker.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { afterAll, beforeAll, expect, test } from "vite-plus/test";

import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const ROOT = path.join(testCacheDir(), "register-hooks");
const ARTIFACT = path.join(ROOT, "big.precook.mjs");
const RUNTIME = path.resolve(import.meta.dirname, "../../packages/vite-plugin-precooked/src/precooked-runtime.mjs");

/** Non-ASCII, like a real artifact: it forces V8's two-byte representation, the expensive case. */
const MARKS = "✅🖍️⏳❌";
const SOURCE = `export const marks = ${JSON.stringify(MARKS)};\n${Array.from(
  { length: 20000 },
  (_, i) => `const pad${i} = 'x'.repeat(1);\n`,
).join("")}`;

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(ARTIFACT, SOURCE);
});
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const v8 = require('node:v8');
(async () => {
  if (workerData.hook) {
    // Called, not just imported: the runtime auto-installs only when the plugin published a manifest,
    // and this test is the loader in isolation.
    (await import(workerData.hook)).installPrecookedHooks();
  }
  // Retained heap, both sides after a full collection: a GC landing mid-import would otherwise shrink one
  // side's figure and decide the comparison by timing. A worker cannot take --expose-gc as an execArgv.
  v8.setFlagsFromString('--expose-gc');
  const gc = require('node:vm').runInNewContext('gc');
  gc();
  const before = v8.getHeapStatistics().used_heap_size;
  const mod = await import(workerData.artifact);
  gc();
  parentPort.postMessage({ heap: v8.getHeapStatistics().used_heap_size - before, marks: mod.marks });
})().catch((e) => parentPort.postMessage({ error: String(e && e.stack) }));
`;

function run(hook: string | undefined): Promise<{ heap: number; marks: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, {
      eval: true,
      // With vitest's cache-busting query on it, the shape the hook actually sees under vitest.
      workerData: { artifact: `${pathToFileURL(ARTIFACT).href}?vitest=1`, hook: hook && pathToFileURL(hook).href },
    });
    w.once("message", (m) => {
      void w.terminate();
      resolve(m);
    });
    w.once("error", reject);
  });
}

test("the hook serves the artifact's text without a per-worker copy", async () => {
  const hooked = await run(RUNTIME);
  const plain = await run(undefined);

  expect(hooked.error).toBeUndefined();
  // Same module, same values: an external string is the identical text, not an approximation of it.
  expect(hooked.marks).toBe(MARKS);
  expect(plain.marks).toBe(MARKS);

  // The DIFFERENCE, not the totals: the hooked worker also loads the addon, and compiling 20k
  // declarations costs the same either way. A copy is two bytes per character (the text is
  // non-ASCII), so anything above one is unambiguously the copy that did not happen.
  expect(plain.heap - hooked.heap).toBeGreaterThan(SOURCE.length);
});

test("registerHooks defaults on, in every runtime rather than a guessed one", () => {
  const cacheDir = path.join(ROOT, "default");
  const bundles = [{ name: "b", entries: { "#e": ARTIFACT }, watch: false }];
  expect(definePrecookedBundles(bundles, { cacheDir }).registerHooks).toBe(true);
  expect(definePrecookedBundles(bundles, { cacheDir, registerHooks: false }).registerHooks).toBe(false);
});
