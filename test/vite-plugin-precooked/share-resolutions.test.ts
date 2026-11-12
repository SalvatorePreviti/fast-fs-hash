/**
 * `shareResolutions`: node's own resolution of a bare specifier is memoized process-wide, so a worker
 * skips the `node_modules` walk every other worker already did.
 *
 * Like the text sharing, a hit is invisible — same answer, faster — so the only way to observe it is to
 * make the two answers differ: resolve once, then repoint the package's `main` at a second file that
 * also exists. A worker that resolved afresh lands on the new one; a worker served from the shared cache
 * lands on the old.
 *
 * That is also exactly the documented limit of it — a package moving under a live process, which takes
 * an install — so the negative case doubles as the record of what `shareResolutions: false` buys.
 *
 * Nothing here opens the namespace itself, deliberately: its entries are owned by the isolates holding
 * it, so two SEQUENTIAL workers can only share what the parent kept alive. This file is that parent, and
 * `configResolved` is where it takes hold — a test that pinned the namespace by hand would pass with
 * that missing, which is exactly the bug this is here to catch.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { afterAll, beforeAll, expect, test } from "vite-plus/test";

import {
  definePrecookedBundles,
  forgetPublishedManifests,
  precooked,
  testCacheDir,
  workerEnvFor,
} from "./_precooked.ts";

const RUNTIME = path.resolve(import.meta.dirname, "../../packages/vite-plugin-precooked/src/precooked-runtime.mjs");
const HELLO = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

let importer: string;
/** An artifact, so the worker can be made to run the LOAD hook before it resolves anything. */
let artifact: string;

/** A package of its own per case, so neither test has to clear what the other cached. */
function fixture(pkg: string): (main: string) => void {
  const dir = path.join(testCacheDir(), "node_modules", pkg);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "a.js"), "module.exports = 'a';\n");
  writeFileSync(path.join(dir, "b.js"), "module.exports = 'b';\n");
  return (main: string) =>
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: pkg, version: "1.0.0", main }));
}

beforeAll(() => {
  // Beside the `node_modules`, so node's walk finds the packages from here.
  mkdirSync(testCacheDir(), { recursive: true });
  importer = path.join(testCacheDir(), "importer.js");
  writeFileSync(importer, "module.exports = null;\n");
  // `.precook.mjs` is the one name the load hook shares unguarded, so loading it opens the addon.
  artifact = path.join(testCacheDir(), "poison.precook.mjs");
  writeFileSync(artifact, "export default 1;\n");
});

afterAll(forgetPublishedManifests);

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  await import(workerData.runtime);
  // Opens the addon from the LOAD hook when asked, so the first resolve happens underneath that
  // require rather than on its own — the ordering a preloaded runtime always has.
  if (workerData.loadFirst) { await import(workerData.loadFirst); }
  const req = require('node:module').createRequire(workerData.from);
  parentPort.postMessage({ resolved: require('node:path').basename(req.resolve(workerData.specifier)) });
})().catch((e) => parentPort.postMessage({ error: String(e && e.stack) }));
`;

/** Which file a worker resolves the package to, under a handle configured with `shareResolutions`. */
async function whichFileDidTheWorkerResolve(
  slot: string,
  pkg: string,
  shareResolutions?: boolean,
  loadFirst?: string,
  /** A second handle on the same cache dir, so the two claims have to be merged into one manifest. */
  sibling?: boolean,
): Promise<string> {
  const cacheDir = path.join(testCacheDir(), slot);
  const handle = definePrecookedBundles(
    [{ name: slot, entries: { "@precooked-fixtures/hello-pkg": HELLO }, watch: false }],
    { cacheDir, registerHooks: true, ...(shareResolutions === undefined ? {} : { shareResolutions }) },
  );
  await precooked({ handle }).configResolved?.();
  if (sibling) {
    const other = definePrecookedBundles(
      [{ name: slot + "-sibling", entries: { "@precooked-fixtures/hello-pkg": HELLO }, watch: false }],
      { cacheDir, registerHooks: true },
    );
    await precooked({ handle: other }).configResolved?.();
  }

  const { resolved, error } = await new Promise<{ resolved?: string; error?: string }>((resolve, reject) => {
    const w = new Worker(WORKER, {
      eval: true,
      env: workerEnvFor(cacheDir),
      workerData: {
        runtime: pathToFileURL(RUNTIME).href,
        from: importer,
        specifier: pkg,
        loadFirst: loadFirst === undefined ? undefined : pathToFileURL(loadFirst).href,
      },
    });
    w.once("message", (m) => {
      void w.terminate();
      resolve(m);
    });
    w.once("error", reject);
  });
  expect(error).toBeUndefined();
  return resolved as string;
}

test("a second worker is served the resolution the first one computed", async () => {
  const setMain = fixture("resolve-probe-on");
  setMain("a.js");
  expect(await whichFileDidTheWorkerResolve("resolutions-on-1", "resolve-probe-on")).toBe("a.js");
  // Only an install can do this to a live process — which is the one case the stat cannot catch, since
  // the file the cache names is still perfectly there.
  setMain("b.js");
  expect(await whichFileDidTheWorkerResolve("resolutions-on-2", "resolve-probe-on")).toBe("a.js");
});

test("still shares when the load hook is what opened the addon", async () => {
  // The ordering a preloaded runtime always has, and the one that used to break it: the load hook
  // opens the addon, and the resolve underneath that require saw "not yet" and memoized it as "never"
  // — leaving the namespace permanently unreachable for the rest of the thread's life.
  const setMain = fixture("resolve-probe-load-first");
  setMain("a.js");
  expect(await whichFileDidTheWorkerResolve("load-first-1", "resolve-probe-load-first", undefined, artifact)).toBe(
    "a.js",
  );
  setMain("b.js");
  expect(await whichFileDidTheWorkerResolve("load-first-2", "resolve-probe-load-first", undefined, artifact)).toBe(
    "a.js",
  );
});

test("shareResolutions: false leaves every worker resolving for itself", async () => {
  const setMain = fixture("resolve-probe-off");
  setMain("a.js");
  expect(await whichFileDidTheWorkerResolve("resolutions-off-1", "resolve-probe-off", false)).toBe("a.js");
  setMain("b.js");
  expect(await whichFileDidTheWorkerResolve("resolutions-off-2", "resolve-probe-off", false)).toBe("b.js");
});

test("a sibling handle on the same cache dir cannot turn it back on", async () => {
  // The manifest carries one answer for the whole worker, so the two claims are merged — and the merge has
  // to keep the opt-out, or a handle declaring nothing about it decides for the one that did.
  const setMain = fixture("resolve-probe-sibling");
  setMain("a.js");
  expect(await whichFileDidTheWorkerResolve("sibling-1", "resolve-probe-sibling", false, undefined, true)).toBe("a.js");
  setMain("b.js");
  expect(await whichFileDidTheWorkerResolve("sibling-2", "resolve-probe-sibling", false, undefined, true)).toBe("b.js");
});
