/// <reference types="node" />
import path from "node:path";
import { pathToFileURL } from "node:url";
import { digestString, hashToHex, pruneFiles, WRITE_FILE_FAILED, writeFileAtomicIfChanged } from "fast-fs-hash";
import type { BuiltBundle, PrecookedBundlesHandle, PrecookedTarget } from "./define-bundles-types.ts";
import { generateProxyCode } from "./merge-plugin.ts";

/** Shared by the writer and the sweep, so one cannot drift from the other. */
const PREFIX = "node-entry.";

/**
 * In-flight writes, keyed by TARGET FILE and dropped on settle — so it holds concurrent writers, never
 * history. Two plugin instances on one handle (two targets, or two vitest projects) ask for the same
 * entry at once; without this both write the same temp path and the loser's rename fails ENOENT.
 * Sharing the promise also means the second caller does no work at all.
 */
const inFlight = new Map<string, Promise<string>>();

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
export function writeNodeEntry(cacheDir: string, built: BuiltBundle, specifier: string): Promise<string> {
  const file = nodeEntryPath(cacheDir, built.file, specifier);
  const existing = inFlight.get(file);
  if (existing) {
    return existing;
  }
  const task = writeNodeEntryNow(cacheDir, built, specifier, file);
  inFlight.set(file, task);
  const clear = (): void => {
    if (inFlight.get(file) === task) {
      inFlight.delete(file);
    }
  };
  task.then(clear, clear);
  return task;
}

async function writeNodeEntryNow(
  cacheDir: string,
  built: BuiltBundle,
  specifier: string,
  file: string
): Promise<string> {
  const sub = built.subpaths.get(specifier);
  if (!sub) {
    throw new Error(`precooked: bundle ${JSON.stringify(built.name)} exposes no ${JSON.stringify(specifier)}`);
  }
  // Relative: the proxy sits beside the artifact it fronts, so naming it this way keeps the whole
  // cache directory relocatable. Resolves the same for a node `import`, a `require`, and a browser
  // fetching it through vite's `/@fs/` — all three resolve `./x` against the proxy's own location.
  const code = generateProxyCode(JSON.stringify("./" + path.basename(built.file)), sub);
  const keep = trackLiveEntry(cacheDir, built.name + "\0" + specifier, file);
  // Unconditional: an unchanged file — and its mtime — is left alone by the write itself. A failure
  // has to be loud, because a proxy that silently did not appear is a module resolution error later,
  // far from here.
  if ((await writeFileAtomicIfChanged(file, code)) === WRITE_FILE_FAILED) {
    throw new Error(`precooked: could not write ${JSON.stringify(file)}`);
  }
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

/**
 * Where THIS process publishes the manifest — see `__PRECOOKED_MANIFEST`, which is how its workers
 * find it. Scoped by pid because a cache dir is shared by every run that points at it: one fixed name
 * and two concurrent runs would overwrite each other's, silently redirecting one run's workers to the
 * other's artifacts, which are a different configuration by definition (same config, same filename).
 *
 * Under the node-entry prefix because that is what it is — a run-scoped file the node side reads beside
 * the artifacts — so one glob and one retention policy cover both.
 *
 * Handles within one process still share it, which is deliberate: their entries merge, so a worker
 * reads one file whatever declared the specifier.
 */
export function workerManifestFile(cacheDir: string): string {
  return path.join(cacheDir, `${PREFIX}manifest.${process.pid.toString(36)}.json`);
}

/** What one handle tells the workers, beyond the entries — see `publishWorkerManifest`. */
export interface WorkerManifestClaims {
  /** `[packageRootHref, specifier]`, for the two-instances warning. */
  roots: ReadonlyArray<readonly [string, string]>;
  /** Whether `node_modules` text is shared, and the extra `file://` prefixes that are. */
  share: { nodeModules: boolean; paths: readonly string[] };
}

/**
 * Per-handle claims per cache dir, from `publishWorkerManifest` — static, unlike the entries.
 *
 * Keyed by handle inside each cache dir, not by cache dir alone: two handles sharing one (the default
 * is derived from the project root, so they usually do) would otherwise overwrite each other's claims
 * instead of merging, and whichever published first would silently stop reporting. Keyed rather than
 * accumulated so a handle that republishes — every `configResolved`, so every watch reload — replaces
 * its own contribution instead of growing claims it no longer makes.
 *
 * By the handle's `id` SYMBOL rather than the handle: a watch session re-evaluates the config, and a
 * strong key here would pin every handle it ever built — watchers, caches and all — for the life of the
 * process. {@link clearWorkerManifestClaims} drops the rest when a handle is disposed.
 */
const manifestClaims = new Map<string, Map<symbol, WorkerManifestClaims>>();

/** Record `publisher`'s claims. Takes effect on the next {@link refreshWorkerManifest}. */
export function setWorkerManifestClaims(cacheDir: string, publisher: symbol, claims: WorkerManifestClaims): void {
  let byPublisher = manifestClaims.get(cacheDir);
  if (!byPublisher) {
    byPublisher = new Map();
    manifestClaims.set(cacheDir, byPublisher);
  }
  byPublisher.set(publisher, claims);
}

/** Forget a disposed handle's claims. The manifest keeps them until something publishes again. */
export function clearWorkerManifestClaims(cacheDir: string, publisher: symbol): void {
  const byPublisher = manifestClaims.get(cacheDir);
  if (byPublisher?.delete(publisher) && byPublisher.size === 0) {
    manifestClaims.delete(cacheDir);
  }
}

/**
 * Refresh everything a worker cannot be told any other way: the package roots the bundles claim, and
 * the specifier -> node-entry map that points node's own resolution at an artifact.
 *
 * A file rather than the environment: a worker's environment is a snapshot from spawn, so it could
 * never learn about a bundle built lazily, mid-run. Entries are `file://` URLs, like the roots beside
 * them, so the runtime needs neither `node:path` nor `node:url` to use one — a builtin import it would
 * otherwise pay for in every worker. Run-scoped anyway (the name carries this pid), so there is no
 * relocatability left to keep.
 */
export function refreshWorkerManifest(cacheDir: string): Promise<void> {
  // Chained rather than shared like `inFlight` above: this recomputes from `liveEntries` when it runs,
  // so a queued call picks up whatever finished meanwhile — coalescing would drop that bundle's entry.
  // One key per cache dir, dropped on settle, so this holds at most the handles building right now.
  const prev = manifestTail.get(cacheDir);
  const run = (): Promise<void> => refreshWorkerManifestNow(cacheDir);
  const task = prev ? prev.then(run, run) : run();
  manifestTail.set(cacheDir, task);
  const clear = (): void => {
    if (manifestTail.get(cacheDir) === task) {
      manifestTail.delete(cacheDir);
    }
  };
  task.then(clear, clear);
  return task;
}

const manifestTail = new Map<string, Promise<void>>();

async function refreshWorkerManifestNow(cacheDir: string): Promise<void> {
  const entries: Record<string, string> = {};
  for (const [key, entryFile] of liveEntries.get(cacheDir) ?? []) {
    entries[key.slice(key.indexOf("\0") + 1)] = pathToFileURL(entryFile).href;
  }
  // Deduped by directory: two handles claiming the same package name it twice, and the runtime walks
  // this list on resolutions it did not redirect.
  const roots = new Map<string, string>();
  // Merged permissively, because a worker gets one answer for the whole process: any handle that shares
  // a path makes it shared for everyone. Sharing text is not a behaviour a sibling handle can be harmed
  // by — it changes who owns the bytes, not what they are.
  const sharePaths = new Set<string>();
  let shareNodeModules = false;
  for (const claimed of manifestClaims.get(cacheDir)?.values() ?? []) {
    for (const [dir, specifier] of claimed.roots) {
      roots.set(dir, specifier);
    }
    shareNodeModules ||= claimed.share.nodeModules;
    for (const p of claimed.share.paths) {
      sharePaths.add(p);
    }
  }
  const code = JSON.stringify({ roots: [...roots], entries, share: { nm: shareNodeModules, paths: [...sharePaths] } });
  const file = workerManifestFile(cacheDir);
  // Unchanged leaves the file untouched, which is what keeps the runtime's reload gate shut. A failure
  // is ignored, unlike the proxy write above: everything this file carries is an optimization the
  // worker falls back from on its own — the redirect degrades to node's own resolution plus a warning.
  await writeFileAtomicIfChanged(file, code);
  // Swept here too, not only after a proxy write: a run that publishes roots but builds no node bundle
  // leaves a manifest and nothing else, and one per pid would accumulate with nothing to collect it.
  void sweepOldEntries(cacheDir, [...(liveEntries.get(cacheDir)?.values() ?? []), file]);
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
      // The whole prefix, not just `*.mjs`: it covers the manifests and, as a bonus, temp files an
      // interrupted write left behind — nothing here is younger than `minAgeMs`, so nothing in flight.
      match: [`${PREFIX}*`],
      keep: [...live, workerManifestFile(cacheDir)],
      maxAgeMs: ENTRY_MAX_AGE_MS,
      minAgeMs: ENTRY_MIN_AGE_MS,
      minIntervalMs: ENTRY_SWEEP_INTERVAL_MS,
      leaseMs: ENTRY_SWEEP_INTERVAL_MS,
    });
  } catch {
    // Housekeeping must never break a build.
  }
}
