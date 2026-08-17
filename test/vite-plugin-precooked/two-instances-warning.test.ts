/**
 * Precooking a package splits it in two whenever something reaches it from outside vite's graph — and
 * a `require` inside an externalised CJS module never enters vite's resolution at all, so no plugin
 * can redirect it. Both copies work; only their module-level state diverges, silently. The plugin
 * cannot fix that (which build to load is the consumer's call) so it says so, once.
 *
 * A worker, because the check lives in a `module.registerHooks` hook and that is per thread.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterAll, expect, test } from "vitest";
import { definePrecookedBundles, precooked, testCacheDir } from "./_precooked.ts";

// Publishing the roots writes `process.env`, which outlives this file inside the worker thread that
// ran it — every later test file would then start with roots claimed by this one's fixtures.
const ENV_BEFORE = process.env.PRECOOKED_PACKAGE_ROOTS;
afterAll(() => {
  if (ENV_BEFORE === undefined) {
    delete process.env.PRECOOKED_PACKAGE_ROOTS;
  } else {
    process.env.PRECOOKED_PACKAGE_ROOTS = ENV_BEFORE;
  }
});

const CLAIMED = path.resolve(import.meta.dirname, "fixtures/claimed-pkg");
const LOCAL = path.resolve(import.meta.dirname, "fixtures/stack-graph");
const HOOK = path.resolve(import.meta.dirname, "../../packages/vite-plugin-precooked/src/setup-source-hook.mjs");

/**
 * Reports every process warning it sees, then a terminator — a warning is emitted on a later tick, so
 * "none arrived" is only meaningful once something known-later has.
 */
const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const seen = [];
// Node's own printer is a 'warning' listener; dropping it is what keeps a passing run silent, and
// collecting them here is what proves the warning still fired.
process.removeAllListeners('warning');
process.on('warning', (w) => seen.push({ name: w.name, message: w.message }));
(async () => {
  await import(workerData.hook);
  for (const target of workerData.targets) {
    await import(target);
  }
  setImmediate(() => setImmediate(() => parentPort.postMessage({ seen })));
})().catch((e) => parentPort.postMessage({ error: String(e && e.stack) }));
`;

interface Seen {
  seen?: { name: string; message: string }[];
  error?: string;
}

/**
 * Publishes the roots the way a real run does — through the plugin's `configResolved`, which is what
 * sets them before any worker exists. `registerHooks` is explicit because these tests run UNDER
 * vitest, where it already defaults on, and the point is the option rather than the default.
 */
async function loadInWorker(slot: string, targets: string[]): Promise<Seen> {
  const handle = definePrecookedBundles(
    [
      { name: "claimed", entries: { "@precooked-fixtures/claimed": path.join(CLAIMED, "index.mjs") }, watch: false },
      // A local file, not a package: its nearest `package.json` is this repo's own, which must not be
      // claimed — every module under the project would look like a second instance.
      { name: "local", entries: { "#local-entry": path.join(LOCAL, "b.mjs") }, watch: false },
    ],
    { cacheDir: path.join(testCacheDir(), slot), registerHooks: true }
  );
  await precooked({ handle }).configResolved?.();
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, {
      eval: true,
      workerData: { hook: pathToFileURL(HOOK).href, targets: targets.map((t) => pathToFileURL(t).href) },
    });
    w.once("message", (m) => {
      void w.terminate();
      resolve(m);
    });
    w.once("error", reject);
  });
}

test("loading a precooked package from node warns, naming the specifier and the file", async () => {
  const { seen, error } = await loadInWorker("claimed", [path.join(CLAIMED, "deep.mjs")]);
  expect(error).toBeUndefined();
  const warning = seen?.find((w) => w.name === "PrecookedTwoInstances");
  expect(warning?.message).toContain("@precooked-fixtures/claimed");
  expect(warning?.message).toContain("deep.mjs");
});

test("once per package, not once per file", async () => {
  const { seen } = await loadInWorker("twice", [path.join(CLAIMED, "deep.mjs"), path.join(CLAIMED, "index.mjs")]);
  expect(seen?.filter((w) => w.name === "PrecookedTwoInstances")).toHaveLength(1);
});

test("a local-file entry claims nothing, so its project is not flagged", async () => {
  const { seen, error } = await loadInWorker("local", [path.join(LOCAL, "a.mjs")]);
  expect(error).toBeUndefined();
  expect(seen?.filter((w) => w.name === "PrecookedTwoInstances")).toEqual([]);
});
