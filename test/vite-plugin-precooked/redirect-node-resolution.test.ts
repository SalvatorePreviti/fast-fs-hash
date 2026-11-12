/**
 * Under `registerHooks`, node's OWN resolution of a precooked specifier lands on that bundle's
 * artifact, so a `require` from a module vite externalised gets the instance vite serves everything
 * else — one instance, guaranteed by node's module cache rather than by keeping two resolvers in
 * agreement.
 *
 * Asserted on WHICH FILE node picked, because that is the whole mechanism: once both sides name the
 * same file, node's cache does the rest. (That the sharing then holds end to end is
 * `two-instances-warning.test.ts`' negative, and the `act` warnings it was built for.)
 *
 * The negative is the documented residual case: the manifest names an entry only once the bundle has
 * been built, so a require that arrives first falls through to node — and says so.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { afterAll, expect, test } from "vite-plus/test";

import {
  definePrecookedBundles,
  forgetPublishedManifests,
  precooked,
  testCacheDir,
  workerEnvFor,
} from "./_precooked.ts";

// An installed-shaped package, so node resolves it unaided — which is what the negative case needs:
// without the redirect it must find its OWN copy rather than fail outright.
const GRAPH = path.resolve(import.meta.dirname, "fixtures/cjs-graph");
const PKG = path.join(GRAPH, "node_modules/dual-conditions/req.js");
const HOOK = path.resolve(import.meta.dirname, "../../packages/vite-plugin-precooked/src/precooked-runtime.mjs");

afterAll(forgetPublishedManifests);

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

async function run(built: boolean): Promise<Result & { cacheDir: string }> {
  const cacheDir = path.join(testCacheDir(), String(built));
  const handle = definePrecookedBundles([{ name: "dual", entries: { "dual-conditions": PKG }, watch: false }], {
    cacheDir,
    registerHooks: true,
  });
  const plugin = precooked({ handle });
  // What a real run does: `configResolved` publishes where the manifest lives, and resolving the
  // specifier — which is what a test file importing it triggers — is what puts an entry in it.
  await plugin.configResolved?.();
  if (built) {
    await plugin.resolveId?.handler.call({}, "dual-conditions", undefined);
  }
  const env = workerEnvFor(cacheDir);
  const result = await new Promise<Result>((resolve, reject) => {
    const w = new Worker(WORKER, {
      eval: true,
      env,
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

const RESOLVE_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  await import(workerData.hook);
  parentPort.postMessage(require('node:module').createRequire(workerData.from).resolve(workerData.specifier));
})().catch((e) => parentPort.postMessage(String(e && e.stack)));
`;

function resolveInWorker(env: NodeJS.ProcessEnv, from: string, specifier: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const workerData = { hook: pathToFileURL(HOOK).href, from, specifier };
    const w = new Worker(RESOLVE_WORKER, { eval: true, env, workerData });
    w.once("message", (m: string) => {
      void w.terminate();
      resolve(m);
    });
    w.once("error", reject);
  });
}

test("in a dev server, an exports subpath a rebuild adds lands on the artifact too", async () => {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "precooked-redirect-watch-"));
  try {
    const pkg = path.join(root, "node_modules", "watched-pkg");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "index.js"), "module.exports = { half: 'index' };\n");
    writeFileSync(path.join(pkg, "extra.js"), "module.exports = { half: 'extra' };\n");
    const writeExports = (exports: Record<string, string>) =>
      writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "watched-pkg", exports }));
    writeExports({ ".": "./index.js" });
    const cacheDir = path.join(root, "cache");
    // Under node_modules, so `watch` has to be explicit.
    const bundle = { name: "watched", entries: { "watched-pkg": path.join(pkg, "index.js") }, subpaths: true };
    await using handle = definePrecookedBundles([{ ...bundle, cache: false, watch: true }], {
      cacheDir,
      registerHooks: true,
    });
    const plugin = precooked({ handle });
    await plugin.configResolved?.();
    plugin.configureServer?.({ moduleGraph: { getModuleById: () => undefined, invalidateModule: () => undefined } });
    await plugin.resolveId?.handler.call({}, "watched-pkg", undefined);
    const from = path.join(root, "index.js");
    expect(await resolveInWorker(workerEnvFor(cacheDir), from, "watched-pkg/extra")).toContain(
      "ERR_PACKAGE_PATH_NOT_EXPORTED",
    );

    writeExports({ ".": "./index.js", "./extra": "./extra.js" });
    let resolved = "";
    for (
      let round = 0, deadline = Date.now() + 4000;
      !resolved.startsWith(cacheDir) && Date.now() < deadline;
      ++round
    ) {
      // A source edit each round: the watcher attaches after the first build, with nothing to wait on.
      writeFileSync(path.join(pkg, "index.js"), `module.exports = { half: 'index', round: ${round} };\n`);
      resolved = await resolveInWorker(workerEnvFor(cacheDir), from, "watched-pkg/extra");
    }
    expect(resolved.startsWith(cacheDir + path.sep), resolved).toBe(true);
    plugin.closeBundle?.();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("before the bundle exists the same require finds its own copy, and says so", async () => {
  const { resolved, half, warnings, error } = await run(false);
  expect(error).toBeUndefined();
  expect(resolved).toBe(PKG);
  expect(half).toBe("require");
  expect(warnings).toContain("PrecookedTwoInstances");
});
