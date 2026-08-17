/// <reference types="node" />
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { digestString, hashToHex, pruneFiles } from "fast-fs-hash";
import type { BuiltBundle, PrecookedBundlesHandle, PrecookedTarget } from "./define-bundles-types.ts";
import { generateProxyCode } from "./merge-plugin.ts";

/** Shared by the writer and the sweep, so one cannot drift from the other. */
const PREFIX = "node-entry.";

/**
 * Per-call, not per-process: two plugin instances on one handle — two targets, or two vitest projects —
 * write the same entry concurrently, and a temp name keyed only on the pid means one rename lands and
 * the other fails ENOENT.
 */
let tmpSeq = 0;
const tmpSuffix = (): string => `${process.pid.toString(36)}.${(tmpSeq++).toString(36)}.tmp`;

/** A week: long enough that a stale entry is unambiguously from a build nothing is still running. */
const ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Never touch anything recent, whatever else says so — a concurrent run may have just written it. */
const ENTRY_MIN_AGE_MS = 60 * 60 * 1000;
/** Nothing here can age out faster than that floor, so sweeping more often only costs a readdir. */
const ENTRY_SWEEP_INTERVAL_MS = ENTRY_MIN_AGE_MS;

/**
 * Every entry this process still serves, per cache dir, keyed by `<bundle>\0<specifier>` so a rebuild
 * replaces its predecessor instead of accumulating. Cross-bundle dependencies make several entries live
 * at once, and a sweep pinning only the one it was called for would evict its siblings.
 */
const liveEntries = new Map<string, Map<string, string>>();

/** Record `file` as the live entry for `key` and return everything the sweep must pin. */
function trackLiveEntry(cacheDir: string, key: string, file: string): string[] {
  let byKey = liveEntries.get(cacheDir);
  if (!byKey) {
    byKey = new Map();
    liveEntries.set(cacheDir, byKey);
  }
  byKey.set(key, file);
  return [...byKey.values()];
}

/** What the artifact filename ends with; stripped to key a proxy to its bundle AND configuration. */
const ARTIFACT_SUFFIX = ".precook.mjs";

/**
 * Where the proxy for `specifier` of the artifact `artifactFile` lives.
 *
 * Named after the artifact rather than hashed over its own code, because a dependent bundle bakes this
 * path into its own artifact: it has to survive every content and export change of the bundle it fronts,
 * or the dependent would need rebuilding for an import that is external anyway. The artifact's name
 * already carries the configuration fingerprint, so two configurations — or two targets — never share
 * a proxy and cannot stomp each other in a shared `cacheDir`.
 *
 * Takes the filename, not a {@link BuiltBundle}: a dependent derives its dependency's artifact name
 * from configuration and must reach the same path without having built it.
 *
 * The specifier contributes a readable form for debugging plus a hash, since sanitizing `@scope/pkg`
 * into a filename is not injective.
 */
export function nodeEntryPath(cacheDir: string, artifactFile: string, specifier: string): string {
  const artifact = path.basename(artifactFile);
  const stem = artifact.endsWith(ARTIFACT_SUFFIX) ? artifact.slice(0, -ARTIFACT_SUFFIX.length) : artifact;
  const safe = specifier.replace(/[^\w.-]+/g, "_");
  return path.join(cacheDir, `${PREFIX}${stem}.${safe}.${hashToHex(digestString(specifier)).slice(0, 8)}.mjs`);
}

/**
 * Write the proxy for one already-built bundle's `specifier` and return its path.
 *
 * Called on every resolve of a bundle that has dependents, cache hit included — not only on a cold
 * build. A dependent's artifact outlives its own build, so the file it imports has to be re-materialized
 * whenever anything asks for the bundle, or a fully cached run inherits whatever the sweep left behind.
 */
export async function writeNodeEntry(cacheDir: string, built: BuiltBundle, specifier: string): Promise<string> {
  const sub = built.subpaths.get(specifier);
  if (!sub) {
    throw new Error(`precooked: bundle ${JSON.stringify(built.name)} exposes no ${JSON.stringify(specifier)}`);
  }
  // Relative: the proxy sits beside the artifact it fronts, so naming it this way keeps the whole
  // cache directory relocatable. Resolves the same for a node `import`, a `require`, and a browser
  // fetching it through vite's `/@fs/` — all three resolve `./x` against the proxy's own location.
  const code = generateProxyCode(JSON.stringify("./" + path.basename(built.file)), sub);
  const file = nodeEntryPath(cacheDir, built.file, specifier);
  const keep = trackLiveEntry(cacheDir, built.name + "\0" + specifier, file);
  if ((await readFile(file, "utf8").catch(() => undefined)) === code) {
    // Unchanged, but still the moment we know which entry is live — and the sweep is gated anyway.
    void sweepOldEntries(cacheDir, keep);
    return file;
  }
  await mkdir(cacheDir, { recursive: true });
  // Via rename: this runs outside the handle's build lock, and a concurrent run sharing the cacheDir
  // must never import a half-written file. Same directory, so the rename is atomic.
  const tmp = `${file}.${tmpSuffix()}`;
  await writeFile(tmp, code);
  await rename(tmp, file);
  void sweepOldEntries(cacheDir, keep);
  return file;
}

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
  // `hasOwn`, not `in`: `entries` is user config, so `in` would answer for `toString` too.
  const bundle = handle.bundles.find((b) => Object.hasOwn(b.entries, specifier));
  if (!bundle) {
    throw new Error(`precookedNodeEntry: no bundle declares ${JSON.stringify(specifier)}`);
  }
  return writeNodeEntry(handle.cacheDir, await handle.resolve(bundle.name, target), specifier);
}

/** The worker hook finds it by this name inside the cache dir — see `PRECOOKED_REDIRECTS`. */
export const REDIRECT_MANIFEST = "node-redirects.json";

/**
 * Refresh the specifier -> node-entry map the worker hook redirects with, so a `require` from a module
 * vite externalised lands on the file vite serves everything else.
 *
 * A file rather than the environment: a worker's environment is a snapshot from spawn, so it could
 * never learn about a bundle built lazily, mid-run. Filenames only, since the reader knows the
 * directory — which keeps the cache dir relocatable, like the proxies themselves.
 */
export async function refreshRedirectManifest(cacheDir: string): Promise<void> {
  const byKey = liveEntries.get(cacheDir);
  if (!byKey) {
    return;
  }
  const map: Record<string, string> = {};
  for (const [key, file] of byKey) {
    map[key.slice(key.indexOf("\0") + 1)] = path.basename(file);
  }
  const code = JSON.stringify(map);
  const file = path.join(cacheDir, REDIRECT_MANIFEST);
  // Unchanged means the hook's mtime gate stays shut, which is the point of comparing first.
  if ((await readFile(file, "utf8").catch(() => undefined)) === code) {
    return;
  }
  await mkdir(cacheDir, { recursive: true });
  const tmp = `${file}.${tmpSuffix()}`;
  await writeFile(tmp, code);
  await rename(tmp, file);
}

/**
 * Age out node entries left by earlier builds — a renamed bundle, a configuration nothing resolves any
 * more, a specifier that stopped being declared. Their names match no artifact glob, so bundle
 * retention never sees them.
 *
 * `id` is what makes this gateable at all: the lease and the on-disk marker are keyed on the
 * directory, so without one the artifact sweep's marker would suppress this policy for its whole
 * interval — they share a cacheDir.
 *
 * `live` pins every entry this process still serves, which is what makes an age policy safe here: a
 * live proxy whose content never changes is never rewritten, so its mtime alone would eventually make
 * it look abandoned while a dependent's artifact still imports it.
 */
async function sweepOldEntries(cacheDir: string, live: readonly string[]): Promise<void> {
  try {
    await pruneFiles(cacheDir, {
      id: "node-entry",
      match: [`${PREFIX}*.mjs`],
      keep: live,
      maxAgeMs: ENTRY_MAX_AGE_MS,
      minAgeMs: ENTRY_MIN_AGE_MS,
      minIntervalMs: ENTRY_SWEEP_INTERVAL_MS,
      leaseMs: ENTRY_SWEEP_INTERVAL_MS,
    });
  } catch {
    // Housekeeping must never break a build.
  }
}
