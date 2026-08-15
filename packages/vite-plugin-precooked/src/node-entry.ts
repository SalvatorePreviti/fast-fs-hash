/// <reference types="node" />
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { digestString, hashToHex, pruneFiles } from "fast-fs-hash";
import type { PrecookedBundlesHandle, PrecookedTarget } from "./define-bundles-types.ts";
import { generateProxyCode } from "./merge-plugin.ts";

/** Shared by the writer and the sweep, so one cannot drift from the other. */
const PREFIX = "node-entry.";

/** A week: long enough that a stale entry is unambiguously from a build nothing is still running. */
const ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Never touch anything recent, whatever else says so — a concurrent run may have just written it. */
const ENTRY_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * Writes a real file re-exporting `specifier` from its artifact, and returns its path — for a loader
 * that resolves outside vite's graph: a vitest environment, a worker bootstrap, a `node --import` hook.
 *
 * In-graph the plugin serves this as a virtual module, which node cannot load. Pointing node straight
 * at the artifact instead is not equivalent: a merged bundle exposes its entries as internal
 * `__precooked_*` slots, so the declared names are simply absent.
 *
 * Builds the bundle if needed, so call it where awaiting is free — a config hook, not a hot path.
 */
export async function precookedNodeEntry(
  handle: PrecookedBundlesHandle,
  specifier: string,
  target?: PrecookedTarget
): Promise<string> {
  const bundle = handle.bundles.find((b) => specifier in b.entries);
  if (!bundle) {
    throw new Error(`precookedNodeEntry: no bundle declares ${JSON.stringify(specifier)}`);
  }
  const built = await handle.resolve(bundle.name, target);
  const sub = built.subpaths.get(specifier);
  if (!sub) {
    throw new Error(
      `precookedNodeEntry: bundle ${JSON.stringify(bundle.name)} exposes no ${JSON.stringify(specifier)}`
    );
  }
  const code = generateProxyCode(JSON.stringify(built.file), sub);

  // Content-addressed: the artifact path is in the code, so a rebuild yields a new file rather than
  // rewriting one a running worker may be importing.
  const safe = specifier.replace(/[^\w.-]+/g, "_");
  const file = path.join(handle.cacheDir, `${PREFIX}${safe}.${hashToHex(digestString(code)).slice(0, 8)}.mjs`);
  if ((await readFile(file, "utf8").catch(() => undefined)) === code) {
    // Unchanged, but still the moment we know which entry is live — and the sweep is gated anyway.
    void sweepOldEntries(handle.cacheDir, file);
    return file;
  }
  await mkdir(handle.cacheDir, { recursive: true });
  // Via rename: this runs outside the handle's build lock, and a concurrent run sharing the cacheDir
  // must never import a half-written file. Same directory, so the rename is atomic.
  const tmp = `${file}.${process.pid.toString(36)}.tmp`;
  await writeFile(tmp, code);
  await rename(tmp, file);
  void sweepOldEntries(handle.cacheDir, file);
  return file;
}

/**
 * Age out node entries left by earlier builds. They are content-addressed on the artifact path, so a
 * rebuild leaves the previous one behind, and their names match no artifact glob — bundle retention
 * never sees them.
 *
 * Ungated, unlike the artifact sweep: `leaseMs` and `minIntervalMs` are both keyed on the directory,
 * so a second policy over the same cacheDir is suppressed by the first one's marker and would
 * effectively never run. The cost is a readdir of a small directory once per config resolution — not
 * per test file — so the gates buy nothing here anyway.
 *
 * Age, not liveness: the path is computed fresh each run, so nothing holds a reference to yesterday's.
 * `keep` pins the live one and `pruneFiles` never evicts a unit newer than `minAgeMs`, so staying a
 * year on one node and package version keeps its entry however old it gets.
 */
async function sweepOldEntries(cacheDir: string, live: string): Promise<void> {
  try {
    await pruneFiles(cacheDir, {
      match: [`${PREFIX}*.mjs`],
      keep: [live],
      maxAgeMs: ENTRY_MAX_AGE_MS,
      minAgeMs: ENTRY_MIN_AGE_MS,
    });
  } catch {
    // Housekeeping must never break a build.
  }
}
