/// <reference types="node" />
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { digestString, hashToHex } from "fast-fs-hash";
import type { PrecookedBundlesHandle } from "./define-bundles-types.ts";

/** Only the handle fields a stub needs, so a caller can pass a minimal object. */
export type StubHost = Pick<PrecookedBundlesHandle, "cacheDir" | "_setupStubs">;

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
  handle._setupStubs.set(file, `import ${JSON.stringify(specifier)};\n`);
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
