/**
 * `redirectNodeResolution` points node's own resolution of a precooked specifier at that bundle's
 * artifact, so a `require` from a module vite externalised gets the instance vite serves everything
 * else — one instance, guaranteed by node's module cache rather than by keeping two resolvers in
 * agreement.
 *
 * Asserted on WHICH FILE node picked, because that is the whole mechanism: once both sides name the
 * same file, node's cache does the rest. (That the sharing then holds end to end is
 * `two-instances-warning.test.ts`' negative, and the `act` warnings it was built for.)
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { expect, test } from "vitest";
import { definePrecookedBundles, precooked, testCacheDir } from "./_precooked.ts";

// An installed-shaped package, so node resolves it unaided — which is what the negative case needs:
// without the redirect it must find its OWN copy rather than fail outright.
const GRAPH = path.resolve(import.meta.dirname, "fixtures/cjs-graph");
const PKG = path.join(GRAPH, "node_modules/dual-conditions/req.js");
const HOOK = path.resolve(import.meta.dirname, "../../packages/vite-plugin-precooked/src/setup-source-hook.mjs");

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
// Node's own printer is a 'warning' listener; dropping it keeps a passing run silent, and collecting
// them here is what proves the fall-through still reports.
process.removeAllListeners('warning');
const warnings = [];
process.on('warning', (w) => warnings.push(w.name));
(async () => {
  await import(workerData.hook);
  // From inside the fixture, so node's own walk finds its node_modules — the shape of an externalised
  // CJS module requiring its dependency.
  const req = require('node:module').createRequire(workerData.from);
  const resolved = req.resolve('dual-conditions');
  // Either position: a CJS package reached through an ESM entry exposes its exports on the default,
  // which is interop shape rather than anything this test is about.
  const ns = req('dual-conditions');
  const half = ns.half ?? (ns.default && ns.default.half);
  setImmediate(() => parentPort.postMessage({ resolved, half, warnings }));
})().catch((e) => parentPort.postMessage({ error: String(e && e.stack) }));
`;

interface Result {
  resolved?: string;
  half?: string;
  warnings?: string[];
  error?: string;
}

async function run(redirectNodeResolution: boolean): Promise<Result & { cacheDir: string }> {
  const cacheDir = path.join(testCacheDir(), String(redirectNodeResolution));
  const handle = definePrecookedBundles([{ name: "dual", entries: { "dual-conditions": PKG }, watch: false }], {
    cacheDir,
    registerHooks: true,
    redirectNodeResolution,
  });
  const plugin = precooked({ handle });
  // What a real run does: `configResolved` publishes where the manifest lives, and resolving the
  // specifier — which is what a test file importing it triggers — is what puts an entry in it.
  await plugin.configResolved?.();
  await plugin.resolveId?.handler.call({}, "dual-conditions", undefined);
  const result = await new Promise<Result>((resolve, reject) => {
    const w = new Worker(WORKER, {
      eval: true,
      workerData: { hook: pathToFileURL(HOOK).href, from: path.join(GRAPH, "index.js") },
    });
    w.once("message", (m) => {
      void w.terminate();
      resolve(m);
    });
    w.once("error", reject);
  });
  return { ...result, cacheDir };
}

test("a bare require of a precooked specifier lands on the artifact", async () => {
  const { resolved, half, warnings, error, cacheDir } = await run(true);
  expect(error).toBeUndefined();
  expect(resolved?.startsWith(cacheDir)).toBe(true);
  // Redirected to a real module, not merely pointed somewhere: it still has the package's exports.
  expect(half).toBe("require");
  // Nothing was split, so nothing to report.
  expect(warnings).not.toContain("PrecookedTwoInstances");
});

test("without it the same require finds its own copy, and says so", async () => {
  const { resolved, half, warnings, error } = await run(false);
  expect(error).toBeUndefined();
  expect(resolved).toBe(PKG);
  expect(half).toBe("require");
  expect(warnings).toContain("PrecookedTwoInstances");
});
