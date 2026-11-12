/**
 * A throw inside an artifact must name the ORIGINAL files, one frame at a time. Two modules, because
 * one proves nothing: `f` lives in `a.mjs` and `f1` in `b.mjs`, and after bundling both are lines in
 * the same artifact — so a remap that resolved the file once per stack instead of once per frame
 * would blame `b.mjs` for `a.mjs`'s throw and look entirely plausible.
 *
 * Run with the shared-source loader as well as without it: that loader answers node's `load` with text
 * of its own, which is exactly the kind of thing that quietly detaches a file from its map.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { precookedNodeEntry } from "vite-plugin-precooked";
import { beforeAll, expect, test } from "vite-plus/test";

import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const FIXTURES = path.resolve(import.meta.dirname, "fixtures/stack-graph");
const HOOK = path.resolve(import.meta.dirname, "../../packages/vite-plugin-precooked/src/precooked-runtime.mjs");

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  if (workerData.hook) {
    // Called, not just imported: the runtime auto-installs only when the plugin published a manifest.
    (await import(workerData.hook)).installPrecookedHooks();
  }
  const mod = await import(workerData.artifact);
  try {
    mod.f1();
    parentPort.postMessage({ stack: null });
  } catch (e) {
    parentPort.postMessage({ stack: e.stack });
  }
})().catch((e) => parentPort.postMessage({ error: String(e && e.stack) }));
`;

let artifact = "";

beforeAll(async () => {
  const handle = definePrecookedBundles(
    [{ name: "stack", entries: { "@precooked-fixtures/stack": path.join(FIXTURES, "b.mjs") }, watch: false }],
    { cacheDir: path.join(testCacheDir(), "stack-remap") },
  );
  artifact = await precookedNodeEntry(handle, "@precooked-fixtures/stack");
});

function run(opts: { hook?: boolean; query?: boolean }): Promise<{ stack?: string | null; error?: string }> {
  return new Promise((resolve, reject) => {
    const href = pathToFileURL(artifact).href;
    const w = new Worker(WORKER, {
      eval: true,
      workerData: {
        artifact: opts.query ? `${href}?vitest=1` : href,
        hook: opts.hook ? pathToFileURL(HOOK).href : undefined,
      },
    });
    w.once("message", (m) => {
      void w.terminate();
      resolve(m);
    });
    w.once("error", reject);
  });
}

/** The throw and the call site, each in its own file — the whole point of asserting two frames. */
function expectBothFrames(stack: string | null | undefined): void {
  expect(stack).toContain(`${path.join(FIXTURES, "a.mjs")}:2:`);
  expect(stack).toContain(`${path.join(FIXTURES, "b.mjs")}:4:`);
  // The artifact's own coordinates are what the remap exists to replace.
  expect(stack).not.toContain(".precook.mjs");
}

test("frames remap to the file each one came from", async () => {
  const { stack, error } = await run({});
  expect(error).toBeUndefined();
  expectBothFrames(stack);
});

test("the shared-source loader does not detach the artifact from its map", async () => {
  const { stack, error } = await run({ hook: true });
  expect(error).toBeUndefined();
  expectBothFrames(stack);
});

// The query lands on the node entry, which is what vitest externalizes and re-imports; the artifact
// behind it is reached by a plain relative import and never carries one.
test("nor does vitest's cache-busting query on the entry URL", async () => {
  const { stack, error } = await run({ hook: true, query: true });
  expect(error).toBeUndefined();
  expectBothFrames(stack);
});
