/// <reference types="node" />
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { digestString, hashToHex } from "fast-fs-hash";
import type { PrecookedBundlesHandle } from "./define-bundles-types.ts";
import { REDIRECT_MANIFEST } from "./node-entry.ts";
import { createPackageJsonReader } from "./package-json.ts";

/** Only the handle fields a stub needs, so a caller can pass a minimal object. */
export type StubHost = Pick<PrecookedBundlesHandle, "cacheDir" | "_setupStubs"> &
  Partial<Pick<PrecookedBundlesHandle, "registerHooks">>;

/** Only the handle fields {@link publishPackageRoots} reads. */
export type RootsHost = Pick<PrecookedBundlesHandle, "bundles" | "projectRoot" | "cacheDir"> &
  Partial<Pick<PrecookedBundlesHandle, "registerHooks" | "redirectNodeResolution">>;

/**
 * @internal Publish the package roots the bundles claim, so the source hook can warn when node
 * resolves a module *inside* one — a second instance of a precooked package, which nothing else
 * reports because both copies work and only their module state diverges.
 *
 * Environment rather than a generated module: it has to reach a worker that imports the hook directly
 * (a custom DOM environment does), and be readable before the first resolution. Workers inherit it
 * either way, threads and forks alike, because this runs while the config is resolving.
 *
 * Claims a root only where the entry *is* the package its specifier names. A local-file entry —
 * a setup file, a wrapper around a dependency — has the project's own `package.json` as its nearest,
 * and claiming that would flag every module under the project.
 */
export function publishPackageRoots(handle: RootsHost): void {
  if (!handle.registerHooks) {
    return;
  }
  // The manifest itself is written as bundles build; only its location has to be known up front.
  process.env.PRECOOKED_REDIRECTS = handle.redirectNodeResolution ? path.join(handle.cacheDir, REDIRECT_MANIFEST) : "";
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
  process.env.PRECOOKED_PACKAGE_ROOTS = roots.size === 0 ? "" : JSON.stringify([...roots]);
}

/**
 * Registers the shared-source loader ahead of the stub's real import.
 *
 * A `file://` URL: vitest force-inlines the stub, and vite externalizes a `file://` import, so node
 * loads this module itself — which is what makes its "already installed" flag survive vitest resetting
 * the module registry between test files. Being external also makes the two imports sequential under
 * vite's SSR transform, so the hook is in place before the artifact is fetched.
 */
const SOURCE_HOOK_IMPORT = `import ${JSON.stringify(
  pathToFileURL(fileURLToPath(new URL("./setup-source-hook.mjs", import.meta.url))).href
)};\n`;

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
 * Under `registerHooks` the stub gains one more line, importing the shared-source loader ahead of the
 * specifier — it has to be installed before anything pulls in an artifact, and this is the first thing
 * a worker evaluates.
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
  const hook = handle.registerHooks ? SOURCE_HOOK_IMPORT : "";
  handle._setupStubs.set(file, `${hook}import ${JSON.stringify(specifier)};\n`);
  return file;
}

/**
 * @internal Write the registered stubs. The plugin calls this from `configResolved`, which resolves
 * long before vitest loads a setup file, so the sync `precookedSetup` can stay free of fs calls.
 */
export async function writeSetupStubs(handle: StubHost): Promise<void> {
  const stubs = handle._setupStubs;
  if (stubs.size === 0) {
    return;
  }
  await mkdir(handle.cacheDir, { recursive: true });
  await Promise.all(
    [...stubs].map(async ([file, code]) => {
      // Rewrite only on change: vitest watch mode treats a touched setup file as a reason to rerun
      // everything, and `configResolved` runs on every reload.
      if ((await readFile(file, "utf8").catch(() => undefined)) === code) {
        return;
      }
      // Via rename, because this runs outside the handle's build lock: a concurrent vitest sharing the
      // cacheDir must never see a half-written stub. Same directory, so the rename is atomic.
      const tmp = `${file}.${process.pid.toString(36)}.tmp`;
      await writeFile(tmp, code);
      await rename(tmp, file);
    })
  );
}
