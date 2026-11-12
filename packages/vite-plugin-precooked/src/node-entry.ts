/// <reference types="node" />
import type { Dirent } from "node:fs";
import { readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  digestString,
  escapeGlob,
  hashToHex,
  removeFiles,
  WRITE_FILE_FAILED,
  writeFileAtomicIfChanged,
} from "fast-fs-hash";

import { trackBackground } from "./async-utils.ts";
import type { BuiltBundle, PrecookedBundlesHandle, PrecookedTarget } from "./define-bundles-types.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { generateProxyCode } from "./merge-plugin.ts";
import { safeRealpath, toComparablePath } from "./path-utils.ts";

/** Shared by the writer and the sweep, so one cannot drift from the other. */
const MANIFEST_PREFIX = "node-entry.manifest.";

/**
 * In-flight writes, keyed by TARGET FILE and dropped on settle — so it holds concurrent writers, never
 * history. Two plugin instances on one handle (two targets, or two vitest projects) ask for the same
 * entry at once; without this both write the same temp path and the loser's rename fails ENOENT.
 * Sharing the promise also means the second caller does no work at all.
 */
const inFlight = new Map<string, Promise<string>>();

/**
 * Every entry this process still serves, per cache dir, then per HANDLE, keyed by
 * `<bundle>\0<specifier>` so a rebuild replaces its predecessor instead of accumulating.
 *
 * By handle like {@link manifestClaims}, and for the same reason: a cache dir is shared by every run
 * pointing at it — the default is derived from the project root — so two handles declaring a bundle of
 * the same name would otherwise overwrite each other's entry. Their configurations differ, so their
 * artifacts and proxies do too, and the loser would lose its sweep pin and vanish from the manifest.
 */
const liveEntries = new Map<string, Map<symbol, Map<string, string>>>();

/** Record `file` as `publisher`'s live entry for `key` — the manifest is rebuilt from these. */
function trackLiveEntry(cacheDir: string, publisher: symbol, key: string, file: string): void {
  let byPublisher = liveEntries.get(cacheDir);
  if (!byPublisher) {
    byPublisher = new Map();
    liveEntries.set(cacheDir, byPublisher);
  }
  let byKey = byPublisher.get(publisher);
  if (!byKey) {
    byKey = new Map();
    byPublisher.set(publisher, byKey);
  }
  byKey.set(key, file);
}

/** Forget a disposed handle's entries, so they stop being published and stop being pinned. */
export function clearLiveEntries(cacheDir: string, publisher: symbol): void {
  const byPublisher = liveEntries.get(cacheDir);
  if (byPublisher?.delete(publisher) && byPublisher.size === 0) {
    liveEntries.delete(cacheDir);
  }
  const declared = declaredBundles.get(cacheDir);
  if (declared?.delete(publisher) && declared.size === 0) {
    declaredBundles.delete(cacheDir);
  }
}

/**
 * What each handle on a cache dir DECLARES, which is not what {@link liveEntries} holds: a bundle
 * nothing has resolved yet has no entry, and the sweep below must not read that as abandoned.
 */
const declaredBundles = new Map<string, Map<symbol, readonly string[]>>();

/** @internal Register a handle's bundle names, so the sweep can tell abandoned from merely unbuilt. */
export function registerDeclaredBundles(cacheDir: string, publisher: symbol, names: readonly string[]): void {
  let byPublisher = declaredBundles.get(cacheDir);
  if (!byPublisher) {
    byPublisher = new Map();
    declaredBundles.set(cacheDir, byPublisher);
  }
  byPublisher.set(publisher, names);
}

/**
 * Where the proxy for `specifier` of the artifact `artifactFile` lives: beside it, in the bundle's
 * own directory.
 *
 * Named after the specifier rather than hashed over its own code, because a dependent bundle bakes
 * this path into its own artifact: it has to survive every content and export change of the bundle it
 * fronts, or the dependent would need rebuilding for an import that is external anyway. The directory
 * separates bundles and targets, so no two can stomp each other in a shared `cacheDir`.
 *
 * Pure, and that is what it is for: everything that has already been written can be named again
 * without touching the disk. The specifier contributes a readable form for debugging plus a hash,
 * since sanitizing `@scope/pkg` into a filename is not injective.
 */
export function nodeEntryPath(artifactFile: string, specifier: string): string {
  const safe = specifier.replace(/[^\w.-]+/g, "_");
  const digest = hashToHex(digestString(specifier)).slice(0, 8);
  return path.join(path.dirname(artifactFile), `entry.${safe}.${digest}.mjs`);
}

/**
 * Write the proxy for one already-built bundle's `specifier` and return its path.
 *
 * Called on every resolve of a bundle that has dependents, cache hit included — not only on a cold
 * build. A dependent's artifact outlives its own build, so the file it imports has to be re-materialized
 * whenever anything asks for the bundle, or a fully cached run inherits whatever the sweep left behind.
 *
 * `moduleFile` names a module the bundle merely REACHES rather than declares — a deep import of a
 * package it owns, which only a cherry-pick build can address. Absent means the specifier must be a
 * declared one, and not finding it is an error.
 */
export function writeNodeEntry(
  cacheDir: string,
  publisher: symbol,
  built: BuiltBundle,
  specifier: string,
  moduleFile?: string,
): Promise<string> {
  const file = nodeEntryPath(built.file, specifier);
  // Before the dedup, not inside the write: two handles with the same configuration produce the same
  // proxy path, and the one that joins an in-flight write must still record that it needs the file.
  trackLiveEntry(cacheDir, publisher, built.name + "\0" + specifier, file);
  const existing = inFlight.get(file);
  if (existing) {
    return existing;
  }
  const task = writeNodeEntryNow(built, specifier, file, moduleFile);
  inFlight.set(file, task);
  const clear = (): void => {
    if (inFlight.get(file) === task) {
      inFlight.delete(file);
    }
  };
  task.then(clear, clear);
  return task;
}

/**
 * The export shape for a module the bundle reaches but does not declare, or `undefined` when its walk
 * never got there. Both spellings are tried, as the serve-side cherry-pick does: the walk keys on the
 * module's realpath, and a caller resolving through a symlinked package has the link path in hand.
 */
function reachedModule(built: BuiltBundle, moduleFile: string): SubpathInfo | undefined {
  const direct = built.moduleSubpaths.get(toComparablePath(moduleFile));
  if (direct !== undefined) {
    return direct;
  }
  const real = safeRealpath(moduleFile);
  return real === moduleFile ? undefined : built.moduleSubpaths.get(toComparablePath(real));
}

async function writeNodeEntryNow(
  built: BuiltBundle,
  specifier: string,
  file: string,
  moduleFile: string | undefined,
): Promise<string> {
  const sub =
    built.subpaths.get(specifier) ?? (moduleFile === undefined ? undefined : reachedModule(built, moduleFile));
  if (!sub) {
    throw new Error(`precooked: bundle ${JSON.stringify(built.name)} exposes no ${JSON.stringify(specifier)}`);
  }
  // Relative: the proxy sits beside the artifact it fronts, so naming it this way keeps the whole
  // cache directory relocatable. Resolves the same for a node `import`, a `require`, and a browser
  // fetching it through vite's `/@fs/` — all three resolve `./x` against the proxy's own location.
  const code = generateProxyCode(JSON.stringify("./" + path.basename(built.file)), sub);
  // Unconditional: an unchanged file — and its mtime — is left alone by the write itself. A failure
  // has to be loud, because a proxy that silently did not appear is a module resolution error later,
  // far from here.
  if ((await writeFileAtomicIfChanged(file, code)) === WRITE_FILE_FAILED) {
    throw new Error(`precooked: could not write ${JSON.stringify(file)}`);
  }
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
  target?: PrecookedTarget,
): Promise<string> {
  // `hasOwn`, not `in`: `entries` is user config, so `in` would answer for `toString` too.
  const bundle = handle.bundles.find((b) => Object.hasOwn(b.entries, specifier));
  if (!bundle) {
    throw new Error(`precookedNodeEntry: no bundle declares ${JSON.stringify(specifier)}`);
  }
  return writeNodeEntry(handle.cacheDir, handle.token, await handle.resolve(bundle.name, target), specifier);
}

/**
 * Where THIS process publishes the manifest — see `__PRECOOKED_MANIFEST`, which is how its workers
 * find it.
 *
 * Scoped by pid because an `id` folder may be shared by concurrent runs: one fixed name and the run
 * declaring fewer bundles would overwrite the other's entries, and its workers would silently lose a
 * redirect and load a second copy of the package. The pid is also what makes the file collectable —
 * see {@link reapDeadManifests}.
 *
 * Handles within one process still share it, which is deliberate: their entries merge, so a worker
 * reads one file whatever declared the specifier.
 */
export function workerManifestFile(cacheDir: string): string {
  return path.join(cacheDir, `${MANIFEST_PREFIX}${process.pid.toString(36)}.json`);
}

/** What one handle tells the workers, beyond the entries — see `publishWorkerManifest`. */
export interface WorkerManifestClaims {
  /** `[packageRootHref, specifier]`, for the two-instances warning. */
  roots: ReadonlyArray<readonly [string, string]>;
  /** Whether `node_modules` text is shared, the extra `file://` prefixes that are, and whether
   *  resolutions are memoized process-wide. */
  share: { nodeModules: boolean; paths: readonly string[]; resolutions: boolean };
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
  // Across handles, like the roots and the share flags below: a worker resolves one specifier against
  // one process-wide map, so whichever handle serves it, the entry has to be in here.
  for (const byKey of liveEntries.get(cacheDir)?.values() ?? []) {
    for (const [key, entryFile] of byKey) {
      entries[key.slice(key.indexOf("\0") + 1)] = pathToFileURL(entryFile).href;
    }
  }
  // Deduped by directory: two handles claiming the same package name it twice, and the runtime walks
  // this list on resolutions it did not redirect.
  const roots = new Map<string, string>();
  // Text sharing is merged permissively, because a worker gets one answer for the whole process: any handle
  // that shares a path makes it shared for everyone. Nothing a sibling can be harmed by — it changes who
  // owns the bytes, not what they are.
  const sharePaths = new Set<string>();
  let shareNodeModules = false;
  // Resolutions the other way, and for the same reason there is only one answer: `shareResolutions: false`
  // opts out of a stale resolution surviving an install, so any handle asking for it has to win.
  let shareResolutions: boolean | undefined;
  for (const claimed of manifestClaims.get(cacheDir)?.values() ?? []) {
    for (const [dir, specifier] of claimed.roots) {
      roots.set(dir, specifier);
    }
    shareNodeModules ||= claimed.share.nodeModules;
    shareResolutions = (shareResolutions ?? true) && claimed.share.resolutions;
    for (const p of claimed.share.paths) {
      sharePaths.add(p);
    }
  }
  const code = JSON.stringify({
    roots: [...roots],
    entries,
    share: { nm: shareNodeModules, rc: shareResolutions ?? false, paths: [...sharePaths] },
  });
  const file = workerManifestFile(cacheDir);
  // Unchanged leaves the file untouched, which is what keeps the runtime's reload gate shut. A failure
  // is ignored, unlike the proxy write above: everything this file carries is an optimization the
  // worker falls back from on its own — the redirect degrades to node's own resolution plus a warning.
  await writeFileAtomicIfChanged(file, code);
  // Once per cache dir per process: what it collects is one file per dead run, and every refresh
  // after the first would re-`readdir` the directory to find the same nothing. Marked before the
  // walk, so a concurrent refresh does not start a second one.
  sweepCacheDir(cacheDir);
}

/** Cache dirs already swept — see {@link sweepCacheDir}. */
const swept = new Set<string>();

/**
 * @internal Collect what no live run needs: the manifests of processes that have exited, then the
 * bundle directories nothing declares any more.
 *
 * Once per cache dir per process. Driven from a BUILD as well as from publishing a manifest, because
 * a handle used without the vite plugin publishes nothing and still leaves directories behind.
 *
 * Ordered, not raced: a dead run's manifest still names its bundles, so sweeping first would protect
 * exactly the directories the reaper is about to stop vouching for.
 */
export function sweepCacheDir(cacheDir: string): void {
  if (swept.has(cacheDir)) {
    return;
  }
  swept.add(cacheDir);
  // Snapshotted HERE, not read when the sweep runs: `dispose` drops a handle's declarations and only
  // then drains this, so a handle disposed while its own sweep was in flight would collect its own
  // directories. The live map is consulted too, for a handle created after this point.
  const declaredAtSchedule = declaredNames(cacheDir);
  trackBackground(reapDeadManifests(cacheDir).then(() => sweepOrphanBundles(cacheDir, declaredAtSchedule)));
}

/** Every bundle name the handles on `cacheDir` declare right now. */
function declaredNames(cacheDir: string): Set<string> {
  const out = new Set<string>();
  for (const names of declaredBundles.get(cacheDir)?.values() ?? []) {
    for (const name of names) {
      out.add(name);
    }
  }
  return out;
}

/**
 * Delete the manifests of processes that no longer exist.
 *
 * Liveness, not age: the owner's pid is right there in the name, so this is exact and needs no policy,
 * no interval and no configuration — the two things it can get wrong are both harmless. A pid reused
 * by an unrelated process leaves one stale file behind, and a file we cannot stat is left alone.
 *
 * Nothing else in the cache accumulates: a bundle owns one directory and rebuilds into it, so a
 * manifest per run is the only thing that would otherwise grow without bound.
 */
async function reapDeadManifests(cacheDir: string): Promise<void> {
  const mine = workerManifestFile(cacheDir);
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch {
    return; // Nothing published yet, or not ours to read.
  }
  await Promise.all(
    names.map(async (name) => {
      if (!name.startsWith(MANIFEST_PREFIX) || path.join(cacheDir, name) === mine) {
        return;
      }
      const pid = Number.parseInt(name.slice(MANIFEST_PREFIX.length), 36);
      if (!(pid > 0) || isRunning(pid)) {
        return;
      }
      try {
        await unlink(path.join(cacheDir, name));
      } catch {
        // Another run got there first, or it is not ours to delete.
      }
    }),
  );
}

/**
 * Delete the directory of a bundle nothing declares any more — one renamed or removed from the config.
 *
 * The reaper above says nothing else in the cache accumulates because a bundle rebuilds into its own
 * directory. That holds while the bundle exists: rename it and the old directory is left with a
 * megabyte-scale artifact and nothing that will ever rewrite it.
 *
 * Liveness again rather than age, from the same two sources the manifest already gives: what the
 * handles in THIS process declare, and what the surviving manifests — every other live run's — name.
 * A bundle no one has resolved yet is declared but has no entry, which is why both are consulted.
 *
 * The race it can lose is benign and the only one: another run declares a bundle it has not built, so
 * neither source names it and its directory goes. Nothing is importing it — that is what unbuilt
 * means — and the run rebuilds it. Losing it the other way would delete an artifact a worker is
 * loading, which is why nothing here is age-based or best-effort about the two sources.
 */
async function sweepOrphanBundles(cacheDir: string, declaredAtSchedule: ReadonlySet<string>): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(cacheDir, { withFileTypes: true });
  } catch {
    return;
  }
  const keep = declaredNames(cacheDir);
  for (const name of declaredAtSchedule) {
    keep.add(name);
  }
  const manifests = entries.filter((e) => e.isFile() && e.name.startsWith(MANIFEST_PREFIX));
  await Promise.all(
    manifests.map(async (m) => {
      try {
        const json = JSON.parse(await readFile(path.join(cacheDir, m.name), "utf8"));
        for (const url of Object.values(json.entries as Record<string, string>)) {
          // `<cacheDir>/<bundle>/<target>/entry.*.mjs` — the segment after the cache dir is the bundle.
          const rest = path.relative(cacheDir, fileURLToPath(url));
          const cut = rest.indexOf(path.sep);
          keep.add(cut === -1 ? rest : rest.slice(0, cut));
        }
      } catch {
        // Half-written or not ours to read: leaving it out can only make the sweep keep more.
      }
    }),
  );
  const orphans = entries.filter((e) => e.isDirectory() && !keep.has(e.name));
  if (orphans.length === 0) {
    return;
  }
  // Only a directory that IS one of ours: a cache dir can be pointed anywhere, and a name we do not
  // recognize is not ours to interpret, let alone delete.
  const confirmed = (
    await Promise.all(orphans.map(async (o) => ((await isBundleDir(path.join(cacheDir, o.name))) ? o.name : undefined)))
  ).filter((name) => name !== undefined);
  if (confirmed.length > 0) {
    await removeFiles(cacheDir, { unit: "dir", match: confirmed.map(escapeGlob) });
  }
}

/** A bundle directory holds one directory per target, each with the artifact and its manifest. */
async function isBundleDir(dir: string): Promise<boolean> {
  try {
    for (const target of await readdir(dir, { withFileTypes: true })) {
      if (target.isDirectory()) {
        const files = await readdir(path.join(dir, target.name));
        if (files.includes("bundle.fsh") || files.includes("bundle.precook.mjs")) {
          return true;
        }
      }
    }
  } catch {
    // Unreadable is not ours.
  }
  return false;
}

/** `EPERM` means alive and owned by someone else — the one error that is not "gone". */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
