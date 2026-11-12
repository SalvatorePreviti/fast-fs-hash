/**
 * `shareSourceText`: a worker's `node_modules` text comes from the process-wide buffer the artifacts
 * already come from, instead of every worker reading and holding its own copy.
 *
 * Sharing is deliberately invisible — same text, same module, same everything — so the only way to
 * observe it from outside is to make the two sources disagree. The buffer is filled from the file, then
 * the file is rewritten with the SAME length and its mtime restored, so the size+mtime stamp the cache
 * keys on is unchanged and the store still holds the old text. A worker that read the file itself sees
 * the new text; one served from the store sees the old.
 *
 * That divergence is also the documented limit of the stamp — see `minAgeMs` in `sharedSourceTextSync`,
 * which is why a file this fresh is normally skipped. Here it is forced, with mtimes set well in the
 * past, precisely to catch which side answered.
 */
import { mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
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

/** Padded past the 4 KB floor below which nothing is shared at all. The two markers are the same
 *  length on purpose: the rewrite has to leave the file's SIZE untouched, or the stamp changes. */
const pad = "// ".padEnd(5000, "x");
const body = (which: string): string => `export const which = ${JSON.stringify(which)};\n${pad}\n`;

/** Two minutes back, so the freshness guard cannot be what skips the file. */
const PAST = new Date(Date.now() - 120_000);

/** Where the store's answer and the disk's answer are made to differ. See the file docblock. */
let pkgFile: string;
/** Held for the whole file: the cache entry is weak, so dropping this frees the buffer under test. */
let held: string | undefined;

beforeAll(() => {
  // Under a `node_modules` segment, which is what the default policy keys on.
  const dir = path.join(testCacheDir(), "node_modules/shared-text-pkg");
  mkdirSync(dir, { recursive: true });
  pkgFile = path.join(dir, "index.mjs");

  writeFileSync(pkgFile, body("shared"));
  utimesSync(pkgFile, PAST, PAST);
  held = sharedSourceTextSync(pkgFile);

  const before = statSync(pkgFile).size;
  writeFileSync(pkgFile, body("ondisk"));
  // Same length and same mtime: the stamp is unchanged, so the entry above stays the cache's answer.
  expect(statSync(pkgFile).size).toBe(before);
  utimesSync(pkgFile, PAST, PAST);
});

afterAll(() => {
  held = undefined;
  forgetPublishedManifests();
});

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  await import(workerData.runtime);
  const mod = await import(workerData.file);
  parentPort.postMessage({ which: mod.which });
})().catch((e) => parentPort.postMessage({ error: String(e && e.stack) }));
`;

/** One run of a worker that imports the package, under a handle configured with `shareSourceText`. */
async function whichTextDidTheWorkerSee(slot: string, shareSourceText?: boolean | string[]): Promise<string> {
  const cacheDir = path.join(testCacheDir(), slot);
  const handle = definePrecookedBundles(
    [{ name: slot, entries: { "@precooked-fixtures/hello-pkg": HELLO }, watch: false }],
    { cacheDir, registerHooks: true, ...(shareSourceText === undefined ? {} : { shareSourceText }) },
  );
  // Publishes the manifest the worker reads — which is how the option reaches it.
  await precooked({ handle }).configResolved?.();

  const { which, error } = await new Promise<{ which?: string; error?: string }>((resolve, reject) => {
    const w = new Worker(WORKER, {
      eval: true,
      env: workerEnvFor(cacheDir),
      workerData: { runtime: pathToFileURL(RUNTIME).href, file: pathToFileURL(pkgFile).href },
    });
    w.once("message", (m) => {
      void w.terminate();
      resolve(m);
    });
    w.once("error", reject);
  });
  expect(error).toBeUndefined();
  return which as string;
}

test("a node_modules file is served from the shared buffer by default", async () => {
  expect(held).toBeDefined();
  expect(await whichTextDidTheWorkerSee("share-on")).toBe("shared");
});

test("shareSourceText: false leaves node reading the file itself", async () => {
  expect(await whichTextDidTheWorkerSee("share-off", false)).toBe("ondisk");
});

test("a listed path is shared even though nothing about it is a node_modules", async () => {
  // The same file reached by a path with no `node_modules` segment in it, so only the list can match.
  const linked = path.join(testCacheDir(), "linked");
  mkdirSync(linked, { recursive: true });
  const file = path.join(linked, "pkg.mjs");
  writeFileSync(file, body("shared"));
  utimesSync(file, PAST, PAST);
  const alsoHeld = sharedSourceTextSync(file);
  expect(alsoHeld).toBeDefined();
  writeFileSync(file, body("ondisk"));
  utimesSync(file, PAST, PAST);

  const previous = pkgFile;
  pkgFile = file;
  try {
    expect(await whichTextDidTheWorkerSee("share-listed", [linked])).toBe("shared");
  } finally {
    pkgFile = previous;
  }
});
