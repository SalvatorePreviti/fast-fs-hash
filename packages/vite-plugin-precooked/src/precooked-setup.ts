/// <reference types="node" />
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { digestString, hashToHex, sharedResolutions, WRITE_FILE_FAILED, writeFileAtomicIfChanged } from "fast-fs-hash";
import type { PrecookedBundlesHandle } from "./define-bundles-types.ts";
import { refreshWorkerManifest, setWorkerManifestClaims, workerManifestFile } from "./node-entry.ts";
import { createPackageJsonReader } from "./package-json.ts";

/** Only the handle fields a stub needs, so a caller can pass a minimal object. */
export type StubHost = Pick<PrecookedBundlesHandle, "cacheDir" | "_setupStubs"> &
  Partial<Pick<PrecookedBundlesHandle, "registerHooks">>;

/** The variable naming every manifest a worker should read, as a JSON array of absolute paths. */
const ENV_KEY = "__PRECOOKED_MANIFEST";

/**
 * Manifests this process published — see {@link publishWorkerManifest}.
 *
 * On a global rather than in this module: a workspace can end up with two copies of this package loaded
 * (a linked checkout beside an installed one), and each would otherwise know only its own. A global is
 * per PROCESS, which is exactly the scope wanted — unlike the environment, which a child inherits.
 */
const PUBLISHED = Symbol.for("vite-plugin-precooked.published-manifests");
const published: Set<string> = ((globalThis as Record<symbol, unknown>)[PUBLISHED] ??=
  new Set<string>()) as Set<string>;

/**
 * @internal What a vitest project must put in its workers' environment to reach this handle's manifest.
 *
 * Given to vitest as `test.env` rather than set on `process.env`, so that a process running several
 * vitest instances at once gives each project's workers only the manifests of the handles configured
 * for it. Outside vitest there are no workers and no `test.env`, so the plugin sets the variable on the
 * process instead — see {@link publishWorkerManifest}.
 */
export function workerManifestEnv(
  handle: Pick<RootsHost, "cacheDir" | "registerHooks">,
  siblings: Set<string>
): Record<string, string> {
  if (!handle.registerHooks) {
    return {};
  }
  // `siblings` accumulates the handles configured for THIS project, so two plugin instances in one
  // project compose instead of overwriting: vite calls their `config` hooks in order and merges
  // last-wins, and the last one returns the union of everything before it.
  siblings.add(workerManifestFile(handle.cacheDir));
  return { [ENV_KEY]: JSON.stringify([...siblings]) };
}

/**
 * The namespace the worker runtime memoizes node's resolutions in — the literal has to match
 * `RESOLUTIONS_NAME` in `precooked-runtime.mjs`, and `share-resolutions.test.ts` fails if it drifts.
 */
const RESOLUTIONS_NAME = "vite-plugin-precooked:node-resolve:1";

/**
 * Hold that namespace open for this process.
 *
 * Its entries are owned by the isolates that opened it, and under vitest those are the workers — so
 * without a holder here they are freed the moment the last one exits, and every worker refills a cache
 * nobody reads. Measured: five sequential workers stay at ~6.2ms of resolves each without this, and drop
 * to ~2.2ms from the second one on with it.
 *
 * The parent is the right holder because it is the thing that outlives them all. Nothing is kept in JS:
 * opening the namespace is what registers this env as a holder, and the addon releases it when the env
 * goes — so the flag here only stops a watch reload from re-asking, and is process-wide because the hold is.
 *
 * Any handle wanting it is enough to hold, unlike the manifest flag the workers read, which every handle has
 * to agree on: holding an unused namespace costs nothing, and not holding one that is used costs the cache.
 */
let resolutionsPinned = false;

/** Only the handle fields {@link publishWorkerManifest} reads. */
export type RootsHost = Pick<PrecookedBundlesHandle, "token" | "bundles" | "projectRoot" | "cacheDir"> &
  Partial<Pick<PrecookedBundlesHandle, "registerHooks" | "shareSourceText" | "shareResolutions">>;

/**
 * @internal Tell the workers where the manifest lives, and seed it with the package roots the bundles
 * claim — which is how the runtime warns when node resolves a module *inside* one, a second instance
 * that nothing else reports because both copies work and only their module state diverges.
 *
 * The path travels in the environment because a worker inherits that before it can read anything, and
 * because code that imports the runtime directly (a custom DOM environment does) has no other channel.
 * Its *contents* are a file, so a bundle built lazily mid-run can still join them. Workers inherit the
 * variable either way, threads and forks alike, since this runs while the config is resolving.
 *
 * Claims a root only where the entry *is* the package its specifier names. A local-file entry —
 * a setup file, a wrapper around a dependency — has the project's own `package.json` as its nearest,
 * and claiming that would flag every module under the project.
 */
export function publishWorkerManifest(handle: RootsHost, toProcessEnv = true): Promise<void> {
  if (!handle.registerHooks) {
    return Promise.resolve();
  }
  if (!resolutionsPinned && (handle.shareResolutions ?? true)) {
    resolutionsPinned = true;
    sharedResolutions(RESOLUTIONS_NAME);
  }
  published.add(workerManifestFile(handle.cacheDir));
  if (toProcessEnv) {
    // Rebuilt from what THIS process published, never appended to what it inherited: a nested run (a
    // child vitest, a spawned tool) starts with its parent's value, and that names another run's
    // manifests — a different configuration by definition, and files this run may even sweep.
    process.env[ENV_KEY] = JSON.stringify([...published]);
  }
  const read = createPackageJsonReader();
  const roots = new Map<string, string>();
  for (const bundle of handle.bundles) {
    for (const [specifier, entry] of Object.entries(bundle.entries)) {
      const pkg = read(path.resolve(handle.projectRoot, entry));
      const name = pkg !== undefined && typeof pkg.json.name === "string" ? pkg.json.name : undefined;
      if (pkg === undefined || name === undefined || (specifier !== name && !specifier.startsWith(`${name}/`))) {
        continue;
      }
      const href = pathToFileURL(pkg.dir).href;
      roots.set(href.endsWith("/") ? href : `${href}/`, name);
    }
  }
  // The handle's id is the publisher key, so two handles on one cache dir merge instead of overwriting.
  // Share paths travel as `file://` prefixes, like the roots: the worker compares them against the URL
  // node hands its load hook, and converting there would cost a call per module it loads.
  setWorkerManifestClaims(handle.cacheDir, handle.token, {
    roots: [...roots],
    share: {
      // Absent only for a partial host in a test; the handle always resolves it.
      nodeModules: handle.shareSourceText?.nodeModules ?? true,
      paths: (handle.shareSourceText?.paths ?? []).map((p) => pathToFileURL(p).href),
      resolutions: handle.shareResolutions ?? true,
    },
  });
  return refreshWorkerManifest(handle.cacheDir);
}

/**
 * Registers the loader hooks ahead of the stub's real import.
 *
 * A `file://` URL: vitest force-inlines the stub, and vite externalizes a `file://` import, so node
 * loads this module itself — which is what makes its "already installed" flag survive vitest resetting
 * the module registry between test files. Being external also makes the two imports sequential under
 * vite's SSR transform, so the hooks are in place before the artifact is fetched.
 */
const RUNTIME_URL = pathToFileURL(fileURLToPath(new URL("./precooked-runtime.mjs", import.meta.url))).href;
const RUNTIME_IMPORT = `import ${JSON.stringify(RUNTIME_URL)};\n`;

/**
 * @internal What a vitest project must add to `test.execArgv` so the hooks are installed before its
 * workers boot, rather than most of the way through.
 *
 * A worker DOES run an `--import` preload — it inherits `execArgv`, and vitest appends this to what it
 * passes each one. (`NODE_OPTIONS` is the thing that does not travel, which is easy to confuse for it.)
 *
 * This is the difference between hooking a worker's boot and watching it: measured over a vitest run,
 * the runtime otherwise arrives at module load 110 of 113, after 22.3ms of resolution and 5.2ms of
 * reads it can no longer do anything about. Preloading is not eager — the runtime has no static
 * imports and opens the addon only on the first hook that needs it — so this buys the position without
 * the graph.
 */
export function workerExecArgv(handle: Pick<RootsHost, "registerHooks">): string[] {
  return handle.registerHooks === false ? [] : ["--import", RUNTIME_URL];
}

/**
 * Path to a one-line stub for vitest's `test.setupFiles`, forwarding to a precooked `specifier`.
 *
 * Vitest force-inlines whatever it is given as a setup file — it builds `inlineFiles` from
 * `setupFiles` and checks that BEFORE `server.deps.external` — so naming a real setup file makes vite
 * fetch and transform it, and its whole import graph, once per *test file*. Only the named file is
 * forced, not what it imports, so a stub keeps the forced part at one line and lets the real graph
 * resolve through the plugin to an artifact node loads.
 *
 * Pure: it computes a path and registers the file to be written. **The plugin writes it**, in an async
 * hook that runs long before vitest can read a setup file — so a vitest config stays synchronous
 * without any blocking fs on the config thread. Including the plugin is therefore not optional here.
 *
 * Declare the setup file as a bundle entry under the same `specifier`, so its graph is tracked and a
 * change to it rebuilds the bundle:
 *
 * ```ts
 * const handle = definePrecookedBundles([
 *   { name: "setup", entries: { "#setup-a": "./a.setup.ts", "#setup-b": "./b.setup.ts" }, watch: true },
 * ]);
 * // vitest config: setupFiles: precookedSetup(handle, ["#setup-a", "#setup-b"])
 * ```
 *
 * Several setup files belong in ONE bundle with an entry each, not a bundle each: separate bundles
 * would inline their own copy of anything they share, and two copies of a module that installs a
 * global is the silent-failure case. The returned array keeps the given order, which is the order
 * vitest runs them in.
 *
 * Under `registerHooks` the stub gains one more line, importing the worker runtime ahead of the
 * specifier — its hooks have to be in place before anything pulls in an artifact, and this is the first
 * thing a worker evaluates.
 *
 * Side effects run on evaluation exactly as before, so `expect.extend`, polyfills and `beforeEach`
 * registrations still happen before the test file — the stub is imported at the same point the real
 * file would have been.
 *
 * **Nothing the setup graph reaches may also be reachable by a test as source.** A module reached both
 * ways exists twice — once via vite, once inside the artifact node loads — and any module-level state
 * silently diverges: the setup's copy is not the one the test observes. Everything shared has to sit
 * inside the bundle, reached only through a precooked specifier.
 */
export function precookedSetup(handle: StubHost, specifier: string): string;
export function precookedSetup(handle: StubHost, specifiers: readonly string[]): string[];
export function precookedSetup(handle: StubHost, specifier: string | readonly string[]): string | string[] {
  if (typeof specifier !== "string") {
    return specifier.map((s) => registerStub(handle, s));
  }
  return registerStub(handle, specifier);
}

function registerStub(handle: StubHost, specifier: string): string {
  // Named for the specifier, not its content: the path goes in the vitest config, so it has to be the
  // same on every run. Not a `.precook.mjs`, so cache retention never reaps it.
  // The digest disambiguates — the readable part is lossy, and `#a/b` and `#a_b` both flatten to `_a_b`,
  // which would silently give two setup files one stub.
  const safe = specifier.replace(/[^\w.-]+/g, "_");
  const file = path.join(handle.cacheDir, `setup-stub.${safe}.${hashToHex(digestString(specifier)).slice(0, 8)}.mjs`);
  const hook = handle.registerHooks ? RUNTIME_IMPORT : "";
  handle._setupStubs.set(file, `${hook}import ${JSON.stringify(specifier)};\n`);
  return file;
}

/**
 * @internal Write the registered stubs. The plugin calls this from `configResolved`, which resolves
 * long before vitest loads a setup file, so the sync `precookedSetup` can stay free of fs calls.
 *
 * No `mkdir` first: the write creates the cache directory on its way to the temp file.
 */
export async function writeSetupStubs(handle: StubHost): Promise<void> {
  const stubs = handle._setupStubs;
  if (stubs.size === 0) {
    return;
  }
  await Promise.all(
    [...stubs].map(async ([file, code]) => {
      // Rewrites only on change — vitest watch mode treats a touched setup file as a reason to rerun
      // everything, and `configResolved` runs on every reload — and via a rename, because this runs
      // outside the handle's build lock: a concurrent vitest sharing the cacheDir must never see a
      // half-written stub.
      if ((await writeFileAtomicIfChanged(file, code)) === WRITE_FILE_FAILED) {
        throw new Error(`precooked: could not write the setup stub ${JSON.stringify(file)}`);
      }
    })
  );
}
