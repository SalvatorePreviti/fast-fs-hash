/**
 * Several precooked instances at once — a workspace whose projects each define their own handle, or one
 * process driving a vite server and a vitest run side by side.
 *
 * Everything a worker is told is published process-wide, so the failure mode is one instance silently
 * overwriting another's: its specifiers then resolve to the other's artifacts, which are a different
 * configuration by definition, or stop redirecting with nothing to say so.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { afterAll, expect, test } from "vite-plus/test";

import {
  definePrecookedBundles,
  forgetPublishedManifests,
  precooked,
  publishedManifests,
  testCacheDir,
} from "./_precooked.ts";

const GRAPH = path.resolve(import.meta.dirname, "fixtures/cjs-graph");
const DUAL = path.join(GRAPH, "node_modules/dual-conditions/req.js");
const HELLO = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");
const RUNTIME = path.resolve(import.meta.dirname, "../../packages/vite-plugin-precooked/src/precooked-runtime.mjs");

afterAll(forgetPublishedManifests);

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  await import(workerData.runtime);
  const req = require('node:module').createRequire(workerData.from);
  const resolved = {};
  for (const specifier of workerData.specifiers) {
    try {
      resolved[specifier] = req.resolve(specifier);
    } catch (e) {
      resolved[specifier] = String(e.code || e.message);
    }
  }
  parentPort.postMessage({ resolved });
})().catch((e) => parentPort.postMessage({ error: String(e && e.stack) }));
`;

/** One instance: its own cache dir, built and published the way a real run does. */
async function instance(slot: string, specifier: string, entry: string): Promise<string> {
  const cacheDir = path.join(testCacheDir(), slot);
  const handle = definePrecookedBundles([{ name: slot, entries: { [specifier]: entry }, watch: false }], {
    cacheDir,
    registerHooks: true,
  });
  const plugin = precooked({ handle });
  await plugin.configResolved?.();
  await plugin.resolveId?.handler.call({}, specifier, undefined);
  return cacheDir;
}

test("two handles on different cache dirs both reach the worker", async () => {
  const dual = await instance("parallel-a", "dual-conditions", DUAL);
  const hello = await instance("parallel-b", "@precooked-fixtures/hello-pkg", HELLO);
  expect(dual).not.toBe(hello);

  const { resolved, error } = await new Promise<{ resolved?: Record<string, string>; error?: string }>(
    (resolve, reject) => {
      const w = new Worker(WORKER, {
        eval: true,
        workerData: {
          runtime: pathToFileURL(RUNTIME).href,
          from: path.join(GRAPH, "index.js"),
          specifiers: ["dual-conditions", "@precooked-fixtures/hello-pkg"],
        },
      });
      w.once("message", (m) => {
        void w.terminate();
        resolve(m);
      });
      w.once("error", reject);
    },
  );

  expect(error).toBeUndefined();
  // Each to ITS OWN cache dir: one publisher overwriting the other is the whole failure mode, and it
  // would show up as the second specifier falling back to node — which cannot find it at all.
  expect(resolved?.["dual-conditions"] as string).toContain(dual + path.sep);
  expect(resolved?.["@precooked-fixtures/hello-pkg"] as string).toContain(hello + path.sep);
});

test("a manifest is named per process, so a parallel run cannot overwrite it", async () => {
  const cacheDir = await instance("parallel-c", "dual-conditions", DUAL);
  const mine = publishedManifests().find((file) => path.dirname(file).startsWith(cacheDir));
  expect(mine).toBeDefined();
  expect(existsSync(mine as string)).toBe(true);
  // Another run of the same configuration writes the same artifacts — deliberately, they are content
  // addressed — but never the same manifest, which is the one file whose contents are run-scoped.
  expect(path.basename(mine as string)).toContain(process.pid.toString(36));
});
