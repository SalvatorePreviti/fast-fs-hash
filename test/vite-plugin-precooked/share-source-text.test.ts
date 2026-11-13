/**
 * `shareSourceText`: a worker's `node_modules` text comes from the process-wide buffer the artifacts
 * already come from, instead of every worker reading and holding its own copy.
 *
 * Sharing is invisible in the text itself (same text, same module), so it is observed as the README states it: a
 * worker importing a shared file grows its heap by about nothing, one reading the file itself by about its size. The
 * file is 900 KB of comment, well past the import's own ~240 KB; its mtime is set well in the past so
 * the freshness guard (`minAgeMs`) is not what decides.
 */
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { afterAll, beforeAll, expect, test } from "vite-plus/test";

import { sharedSourceTextSync } from "../../packages/fast-fs-hash/src/loader-cache.ts";
import {
  definePrecookedBundles,
  forgetPublishedManifests,
  precooked,
  testCacheDir,
  workerEnvFor,
} from "./_precooked.ts";

const RUNTIME = path.resolve(import.meta.dirname, "../../packages/vite-plugin-precooked/src/precooked-runtime.mjs");
const HELLO = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

/** Under the ~1 MB past which node itself makes a file's text an external string, over sharing's 4 KB floor. */
const SIZE = 900 << 10;
const BODY = `export const which = 1;\n${"// ".padEnd(SIZE, "x")}\n`;

/** Two minutes back, so the freshness guard cannot be what skips the file. */
const PAST = new Date(Date.now() - 120_000);

/** A package file under a `node_modules` segment, which is what the default policy keys on. */
let pkgFile: string;
/** Held for the whole file: the cache entry is weak, so dropping this frees the buffer under test. */
let held: string | undefined;

function writeOld(file: string): void {
  writeFileSync(file, BODY);
  utimesSync(file, PAST, PAST);
}

beforeAll(() => {
  const dir = path.join(testCacheDir(), "node_modules/shared-text-pkg");
  mkdirSync(dir, { recursive: true });
  pkgFile = path.join(dir, "index.mjs");
  writeOld(pkgFile);
  held = sharedSourceTextSync(pkgFile);
});

afterAll(() => {
  held = undefined;
  forgetPublishedManifests();
});

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { getHeapStatistics, setFlagsFromString } = require('node:v8');
setFlagsFromString('--expose-gc');
const collect = require('node:vm').runInNewContext('gc');
(async () => {
  await import(workerData.runtime);
  collect();
  const before = getHeapStatistics().used_heap_size;
  globalThis.held = await import(workerData.file);
  collect();
  parentPort.postMessage({ growth: getHeapStatistics().used_heap_size - before });
})().catch((e) => parentPort.postMessage({ error: String(e && e.stack) }));
`;

/** Whether a worker importing `file`, under a handle configured with `shareSourceText`, held its text off its heap. */
async function workerSharedTheText(slot: string, file: string, shareSourceText?: boolean | string[]): Promise<boolean> {
  const cacheDir = path.join(testCacheDir(), slot);
  const handle = definePrecookedBundles(
    [{ name: slot, entries: { "@precooked-fixtures/hello-pkg": HELLO }, watch: false }],
    { cacheDir, registerHooks: true, ...(shareSourceText === undefined ? {} : { shareSourceText }) },
  );
  // Publishes the manifest the worker reads — which is how the option reaches it.
  await precooked({ handle }).configResolved?.();

  const { growth, error } = await new Promise<{ growth?: number; error?: string }>((resolve, reject) => {
    const w = new Worker(WORKER, {
      eval: true,
      env: workerEnvFor(cacheDir),
      workerData: { runtime: pathToFileURL(RUNTIME).href, file: pathToFileURL(file).href },
    });
    w.once("message", (m) => {
      void w.terminate();
      resolve(m);
    });
    w.once("error", reject);
  });
  expect(error).toBeUndefined();
  // Either about nothing or about the file's size: halfway tells them apart with room for the import's own bytes.
  return (growth as number) < SIZE / 2;
}

test("a node_modules file is served from the shared buffer by default", async () => {
  expect(held).toBeDefined();
  expect(await workerSharedTheText("share-on", pkgFile)).toBe(true);
});

test("shareSourceText: false leaves node reading the file itself", async () => {
  expect(await workerSharedTheText("share-off", pkgFile, false)).toBe(false);
});

test("a listed path is shared even though nothing about it is a node_modules", async () => {
  // A file reached by a path with no `node_modules` segment in it, so only the list can match.
  const linked = path.join(testCacheDir(), "linked");
  mkdirSync(linked, { recursive: true });
  const file = path.join(linked, "pkg.mjs");
  writeOld(file);
  const alsoHeld = sharedSourceTextSync(file);
  expect(alsoHeld).toBeDefined();
  expect(await workerSharedTheText("share-listed", file, [linked])).toBe(true);
});
