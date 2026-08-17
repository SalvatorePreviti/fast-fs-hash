import { utimes } from "node:fs/promises";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { escapeGlob, FileHashCache, findCommonRootPath, pruneFiles } from "fast-fs-hash";
import { buildBundle } from "./build-bundle.ts";
import type {
  BuiltBundle,
  PrecookedAlias,
  PrecookedBundleConfig,
  PrecookedLogger,
  PrecookedPruneOption,
  PrecookedPruneOptions,
  PrecookedTarget,
  ResolvedConditions,
  ResolvedSourceMaps,
  RolldownConfigure,
  TransitivePackagesOption,
} from "./define-bundles-types.ts";
import { computeBundleFingerprint } from "./fingerprint.ts";
import type { SubpathExport, SubpathInfo, SubpathMap } from "./merge-plugin.ts";
import { buildSubpathExports } from "./merge-plugin.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import { safeRealpath } from "./path-utils.ts";
import type { ProjectMarkers } from "./project-markers.ts";

/** Bumped when any on-disk cache shape changes. */
export const CACHE_VERSION = 5;

/** Bytes of fingerprint embedded in the generation directory name. */
const FP_BYTES_IN_FILENAME = 5;

/** Hex chars in the generation directory's fingerprint portion. */
export const FP_HEX_LENGTH = FP_BYTES_IN_FILENAME * 2;

/** Filename infix: `bundle.precook.mjs`. Every artifact ends in `.precook.mjs`, which is what the
 *  plugin's externalizing regex and the worker runtime both recognize an artifact by. */
export const PRECOOK_INFIX = "precook";

/**
 * One generation's files, inside its {@link generationDirName}. The fingerprint names the directory,
 * so repeating it here would say the same thing twice; the artifact keeps its `.precook.mjs` suffix
 * because that suffix — not its path — is what marks a file as an artifact everywhere else.
 */
export const ARTIFACT_BASENAME = `bundle.${PRECOOK_INFIX}.mjs`;
export const INPUTS_BASENAME = "bundle.fsh";

/**
 * The directory a bundle's configuration produces, holding its artifact, source map, input record and
 * node-entry proxies. Shared with `define-bundles` so a dependent can name its dependency's artifact
 * without building it — the two must agree exactly, or the proxy path baked into the dependent points
 * at a file that never appears.
 *
 * A directory rather than a filename prefix so retention has one unit: a generation is evicted whole,
 * and a proxy cannot outlive — or be reaped before — the artifact it re-exports.
 */
export function generationDirName(name: string, fingerprint: Uint8Array): string {
  const fpHex = Buffer.from(fingerprint.buffer, fingerprint.byteOffset, FP_BYTES_IN_FILENAME).toString("hex");
  return `${name}.${fpHex}`;
}

/**
 * Packed positional entry: `[key, entryIndex, flags, names[]]` — key is a
 * specifier (subpaths) or a module path (moduleSubpaths). `flags` bit 0 =
 * hasDefault, bit 1 = wildcards. Slot names are not stored: `buildSubpathExports`
 * recomputes them from the names, so the build and the cache cannot drift.
 */
type PackedEntry = [key: string, entryIndex: number, flags: number, names: string[]];
/** compressedPayloads[0] JSON: `[packedSubpaths, packedModuleSubpaths]`. */
type CachePayload = [PackedEntry[], PackedEntry[]];

const FLAG_DEFAULT = 1;
const FLAG_WILDCARDS = 2;
const FLAG_NATIVE_DEFAULT = 4;

function packMap(map: SubpathMap): PackedEntry[] {
  const out: PackedEntry[] = new Array(map.size);
  let i = 0;
  for (const key of map.keys()) {
    const info = map.get(key) as SubpathInfo;
    const exports = info.exports;
    const eLen = exports.length;
    const names = new Array<string>(eLen);
    for (let k = 0; k < eLen; ++k) {
      names[k] = (exports[k] as SubpathExport).name;
    }
    const flags =
      (info.hasDefault ? FLAG_DEFAULT : 0) |
      (info.wildcards ? FLAG_WILDCARDS : 0) |
      (info.nativeDefault ? FLAG_NATIVE_DEFAULT : 0);
    out[i++] = [key, info.entryIndex, flags, names];
  }
  return out;
}

/**
 * A cache-hit {@link SubpathMap} that decodes an entry only when something asks for it. Under
 * `subpaths` a big package exposes thousands of modules and a run imports a handful, so eagerly
 * building every one's export objects and slot strings was work every process start paid and then
 * threw away. Membership and keys are answered from the packed form and cost nothing.
 */
class PackedSubpathMap implements SubpathMap {
  readonly #packed = new Map<string, PackedEntry>();
  readonly #decoded = new Map<string, SubpathInfo>();

  public constructor(packed: PackedEntry[] | undefined) {
    if (packed) {
      for (let i = 0, len = packed.length; i < len; ++i) {
        const entry = packed[i] as PackedEntry;
        this.#packed.set(entry[0], entry);
      }
    }
  }

  public get size(): number {
    return this.#packed.size;
  }

  public has(key: string): boolean {
    return this.#packed.has(key);
  }

  public keys(): IterableIterator<string> {
    return this.#packed.keys();
  }

  public get(key: string): SubpathInfo | undefined {
    let info = this.#decoded.get(key);
    if (info === undefined) {
      const entry = this.#packed.get(key);
      if (entry === undefined) {
        return undefined;
      }
      const entryIndex = entry[1];
      const flags = entry[2];
      info = {
        exports: buildSubpathExports(entry[3], entryIndex),
        entryIndex,
        hasDefault: (flags & FLAG_DEFAULT) !== 0,
        wildcards: (flags & FLAG_WILDCARDS) !== 0,
        nativeDefault: (flags & FLAG_NATIVE_DEFAULT) !== 0,
      };
      this.#decoded.set(key, info);
    }
    return info;
  }
}

function payloadFromBuilt(built: BuiltBundle): { compressedPayloads: Buffer[] } {
  // [subpaths, moduleSubpaths] — inputFiles is the .fsh's own tracked list.
  const payload: CachePayload = [packMap(built.subpaths), packMap(built.moduleSubpaths)];
  return { compressedPayloads: [Buffer.from(JSON.stringify(payload), "utf8")] };
}

/**
 * Reconstruct a BuiltBundle from the cache-hit payload. `sessionFiles` is the
 * .fsh's tracked list — which IS the input set, since only inputs are tracked.
 * Returns `undefined` on corrupt JSON (version mismatches filtered upstream).
 */
function builtFromPayload(
  name: string,
  file: string,
  compressedPayloads: readonly Buffer[],
  sessionFiles: readonly string[]
): BuiltBundle | undefined {
  const metaBuf = compressedPayloads[0];
  if (!metaBuf) {
    return undefined;
  }
  let payload: CachePayload;
  try {
    payload = JSON.parse(metaBuf.toString("utf8")) as CachePayload;
  } catch {
    return undefined;
  }
  // Only the watch hook reads `inputFiles`, so build it on first access: a run with no watcher —
  // every CI run, every one-shot `vitest run` — otherwise paid a `path.resolve` per tracked file
  // for a set nothing ever queries.
  let inputFiles: Set<string> | undefined;
  return {
    name,
    file,
    // The build tracked it iff it existed, so the tracked list is the record of whether there is one.
    sourceMapFile: trackedSourceMap(file, sessionFiles),
    subpaths: new PackedSubpathMap(payload[0]),
    moduleSubpaths: new PackedSubpathMap(payload[1]),
    get inputFiles(): ReadonlySet<string> {
      if (inputFiles === undefined) {
        inputFiles = collectInputFiles(file, sessionFiles);
      }
      return inputFiles;
    },
    fromCache: true,
  };
}

/**
 * Everything whose content decides whether the next run can skip this build: the outputs, the sources,
 * and the proxies any auto-wired cross-bundle import resolved to.
 *
 * Asking `built` for the `.map` rather than the `sourceMaps` setting: rolldown writes none for a chunk
 * with no mapped content — an entry that only re-exports externals is the reachable case — and tracking
 * a file that was never written makes every later `open()` report it missing, so the bundle could never
 * be served from cache again.
 */
function trackedFilesFor(bundleFile: string, built: BuiltBundle, autoProxies: ReadonlySet<string> | undefined) {
  const inFiles = built.inputFiles;
  const mapFile = built.sourceMapFile;
  const tracked = new Array<string>((mapFile ? 2 : 1) + inFiles.size + (autoProxies?.size ?? 0));
  let t = 0;
  tracked[t++] = bundleFile;
  if (mapFile) {
    tracked[t++] = mapFile;
  }
  for (const f of inFiles) {
    tracked[t++] = f;
  }
  if (autoProxies) {
    for (const f of autoProxies) {
      tracked[t++] = f;
    }
  }
  return tracked;
}

/** The `.map` if the build tracked one, `undefined` if it emitted none. Same normalization as
 *  {@link collectInputFiles}, which decides membership of the same list. */
function trackedSourceMap(file: string, sessionFiles: readonly string[]): string | undefined {
  const artifactMap = resolvePath(file + ".map");
  for (let i = 0, len = sessionFiles.length; i < len; ++i) {
    if (resolvePath(sessionFiles[i] as string) === artifactMap) {
      return file + ".map";
    }
  }
  return undefined;
}

/**
 * Tracked files minus the two output artifacts. Compared via `path.resolve` so a Windows separator
 * / `.`-segment difference can't leave an artifact in the watch set, which would loop the watcher
 * on its own output.
 */
function collectInputFiles(file: string, sessionFiles: readonly string[]): Set<string> {
  const artifact = resolvePath(file);
  const artifactMap = resolvePath(file + ".map");
  const inputFiles = new Set<string>();
  for (let i = 0, len = sessionFiles.length; i < len; ++i) {
    const f = sessionFiles[i] as string;
    const r = resolvePath(f);
    if (r !== artifact && r !== artifactMap) {
      inputFiles.add(f);
    }
  }
  return inputFiles;
}

/**
 * Home for a bundle's retained {@link FileHashCache}. One per (bundle, target),
 * owned by the bundle's state and outliving every build of it.
 *
 * Reusing the instance is what lets the cache own the watcher: a change marks
 * just that file dirty, so the next `open()` re-stats only the dirty subset
 * instead of the whole input set. Cleared on invalidate, so the next build
 * starts from a full re-validation.
 */
export interface BundleCacheSlot {
  cache: FileHashCache | null;
}

/**
 * The bundle's retained cache, configured for this build.
 *
 * `files: null` reuses the list stored in the manifest; the real one is set once
 * the build knows it. `touchOnUse`: a cache hit stamps the .fsh, so the directory
 * sweep's `maxAgeMs` measures last USE — without it the artifacts that never
 * change (the expensive vendor bundles) look stalest and get evicted first.
 */
function bundleCache(
  slot: BundleCacheSlot,
  cachePath: string,
  rootPath: string,
  fingerprint: Uint8Array
): FileHashCache {
  const cache = slot.cache;
  if (!cache) {
    slot.cache = new FileHashCache({
      cachePath,
      rootPath,
      version: CACHE_VERSION,
      fingerprint,
      files: null,
      touchOnUse: true,
    });
    return slot.cache;
  }
  // Before cachePath — a relative one resolves against the root.
  cache.rootPath = rootPath;
  if (cache.cachePath !== cachePath) {
    // A different fingerprint is a different configuration, so the tracked list
    // we are carrying describes the old one: drop it and adopt the new file's.
    cache.cachePath = cachePath;
    cache.files = null;
  }
  cache.fingerprint = fingerprint;
  return cache;
}

export interface ResolveWithCacheCtx {
  cacheDir: string;
  /** The bundle state's retained cache. See {@link BundleCacheSlot}. */
  cacheSlot: BundleCacheSlot;
  /** Skip the hit-check and always rebuild (filename is still fingerprinted). */
  skipCacheCheck: boolean;
  globalConfigure: RolldownConfigure | undefined;
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /** Handle-level aliases; the bundle's own are appended after. */
  handleAliases: readonly PrecookedAlias[] | undefined;
  /** Normalized source-map config (mode + disk-emission knobs). */
  sourceMaps: ResolvedSourceMaps;
  /** Normalized extra export conditions. In the fingerprint. */
  conditions: ResolvedConditions;
  /** Target runtime — selects export conditions. In the fingerprint. */
  target: PrecookedTarget;
  /** Per-bundle extraInputFiles, already realpath-resolved. */
  extraInputs: readonly string[];
  /** Specifier -> owning bundle for every sibling NOT depended on; importing one throws. */
  siblingSpecifiers: ReadonlyMap<string, string> | undefined;
  /** Resolves an undeclared cross-bundle import to a proxy path. See the externals plugin. */
  siblingEntry: ((specifier: string, owner: string) => Promise<string>) | undefined;
  /**
   * Filled during the build with every proxy an *undeclared* cross-bundle import resolved to, and
   * tracked as an input below. That is what keeps an auto edge honest without a fingerprint entry:
   * the owner's configuration changing moves its artifact, and with it this path, so the tracked file
   * goes missing and the cache misses. A declared `dependsOn` stays out of this on purpose — it is in
   * the fingerprint already, and tracking its proxy would rebuild on every export it gains.
   */
  autoDependencyProxies: Set<string> | undefined;
  projectMarkers: ProjectMarkers;
  /** Precomputed handle-level fingerprint prefix (see fingerprint.ts). */
  contextDigest: string;
  /** Per-build memoizing package.json reader (lifetime = one build). */
  readNearestPackageJson: ReadNearestPackageJson;
  /** Normalized retention policy, or `null` when pruning is disabled. */
  prune: ResolvedPrune;
  /** Every bundle name this handle declares; anything else in the cache dir is an orphan. */
  bundleNames: readonly string[];
  /**
   * Start a background sweep, if the handle still wants one, and register it so its async dispose
   * can await it. Housekeeping outlives the resolve that started it, and a caller that disposes and
   * then deletes `cacheDir` would otherwise be unlinking the same files as a sweep still walking it.
   */
  track: (start: () => Promise<void>) => void;
  /** Handle logger, for reporting a degraded (uncacheable) build. */
  logger: PrecookedLogger | undefined;
}

/**
 * Default retention, tuned for a developer machine: a cache directory nobody ever
 * clears by hand, where some bundles stay valid for months and others rebuild on
 * every save. Overridable per handle via `prune`.
 */
const PRUNE_DEFAULTS = {
  /** A package whose config never changes holds exactly one; this is headroom for
   *  dev/prod × node/browser, plus a branch or two with a different lockfile. */
  keepPerBundle: 8,
  /** Time since last USE (the cache stamps entries it serves), not since build. */
  maxAgeMs: 14 * 24 * 60 * 60_000,
  /** Shorter, because nothing in this config will ever ask for these again — long
   *  enough only to survive a branch switch, or a sibling handle's weekend. */
  orphanMaxAgeMs: 3 * 24 * 60 * 60_000,
  /** Floor: another project or a parallel run may still be importing this. */
  minAgeMs: 24 * 60 * 60_000,
  maxTotalBytes: 1024 * 1024 * 1024,
  /** Generations, across every bundle sharing the directory; a healthy 20-bundle workspace is ~160. */
  maxEntries: 200,
  /** Persisted across processes, so repeated CLI runs sweep once. */
  intervalMs: 20 * 60_000,
} satisfies ResolvedPruneOptions;

/** Collapses a burst within ONE process (several bundles rebuilding on one save).
 *  Not configurable: it bounds redundant work, not retention. */
const PRUNE_LEASE_MS = 5_000;

/** {@link PrecookedPruneOptions} with every field settled. */
export interface ResolvedPruneOptions {
  keepPerBundle: number;
  maxAgeMs: number;
  orphanMaxAgeMs: number;
  minAgeMs: number;
  maxTotalBytes: number;
  maxEntries: number;
  intervalMs: number;
}

/** Normalized retention, or `null` when pruning is off. */
export type ResolvedPrune = ResolvedPruneOptions | null;

/** Resolve the handle-level `prune` option against {@link PRUNE_DEFAULTS}. */
export function resolvePrune(option: PrecookedPruneOption | undefined): ResolvedPrune {
  if (option === false) {
    return null;
  }
  if (option === undefined) {
    return { ...PRUNE_DEFAULTS };
  }
  // Field-by-field rather than a spread: an explicit `undefined` must fall back to
  // the default, not overwrite it with `undefined`.
  return {
    keepPerBundle: option.keepPerBundle ?? PRUNE_DEFAULTS.keepPerBundle,
    maxAgeMs: option.maxAgeMs ?? PRUNE_DEFAULTS.maxAgeMs,
    orphanMaxAgeMs: option.orphanMaxAgeMs ?? PRUNE_DEFAULTS.orphanMaxAgeMs,
    minAgeMs: option.minAgeMs ?? PRUNE_DEFAULTS.minAgeMs,
    maxTotalBytes: option.maxTotalBytes ?? PRUNE_DEFAULTS.maxTotalBytes,
    maxEntries: option.maxEntries ?? PRUNE_DEFAULTS.maxEntries,
    intervalMs: option.intervalMs ?? PRUNE_DEFAULTS.intervalMs,
  };
}

/** `?`-per-hex-digit so `<name>.<fp>` can't match a longer-named sibling
 *  bundle (`a` must not sweep `a.b`'s generations). */
const FP_GLOB = "?".repeat(FP_HEX_LENGTH);

/** Every generation directory, whatever bundle wrote it. */
export const ALL_GENERATIONS_GLOB = `*.${FP_GLOB}`;

/**
 * Globs matching every generation directory of `names`. Bundle names come from user config, so each
 * is `escapeGlob`'d: an unescaped `*` or `[` would silently widen the sweep.
 */
export function artifactGlobs(names: readonly string[]): string[] {
  const out: string[] = new Array(names.length);
  for (let i = 0, len = names.length; i < len; ++i) {
    out[i] = `${escapeGlob(names[i] as string)}.${FP_GLOB}`;
  }
  return out;
}

/**
 * Prune a bundle name's least-recently-used generations, keeping the newest
 * `keepPerBundle` (the one being served is pinned via `keep`, so always kept), then
 * cap the directory as a whole. Runs on every resolve, in the background; the
 * directory-wide pass is leased to once per {@link PRUNE_LEASE_MS}.
 *
 * Best-effort: POSIX unlink-while-open is safe (a worker importing an old
 * artifact keeps its fd); Windows leaves an in-use file in place.
 */
async function pruneOldArtifacts(
  cacheDir: string,
  name: string,
  live: readonly string[],
  prune: ResolvedPruneOptions
): Promise<void> {
  // Per-name retention: keep this bundle's newest N generations. Deliberately ungated even now
  // that `id` would give it a key of its own: a lease would let a watch-mode rebuild inside the
  // interval leave its surplus for the next one, and the sweep it skips is ~1ms of already
  // backgrounded work. An on-disk gate would additionally cost a marker file per bundle name.
  try {
    await pruneFiles(cacheDir, {
      unit: "dir",
      match: artifactGlobs([name]),
      maxCount: prune.keepPerBundle,
      keep: live,
      // Only bails on a near-empty dir: this counts the DIRECTORY's entries, not
      // this name's, and a shared cache dir is past the threshold immediately. Kept
      // because it makes a cold/empty dir free, not because it guards the hot case.
      minEntries: prune.keepPerBundle + 1,
    });
  } catch {
    // Housekeeping must never break a build.
  }

  // Directory-wide backstop: cap the pathological case, and reclaim leftovers no
  // name-based policy can see. Expensive — `maxTotalBytes` walks each generation to
  // size it — and it rarely finds anything, hence both gates.
  try {
    await pruneFiles(cacheDir, {
      unit: "dir",
      match: ALL_GENERATIONS_GLOB,
      maxAgeMs: prune.maxAgeMs,
      maxCount: prune.maxEntries,
      maxTotalBytes: prune.maxTotalBytes,
      minAgeMs: prune.minAgeMs,
      keep: live,
      leaseMs: PRUNE_LEASE_MS,
      minIntervalMs: prune.intervalMs,
    });
  } catch {
    // Housekeeping must never break a build.
  }
}

/**
 * Reclaim the generations of bundle names this handle no longer declares — renamed, deleted, or moved
 * to another config. The per-name policy cannot see them (it is driven by the names being resolved)
 * and the directory-wide one only reaches them at `maxAgeMs`, a fortnight of dead weight for names
 * nothing will ever ask for again.
 *
 * A name unknown *here* may still be another handle's live bundle in a shared cacheDir, so this is
 * an age policy, not a liveness one: `minAgeMs` keeps anything used recently, and being wrong costs
 * that handle one rebuild.
 */
async function sweepOrphanNames(
  cacheDir: string,
  bundleNames: readonly string[],
  prune: ResolvedPruneOptions
): Promise<void> {
  if (prune.orphanMaxAgeMs <= 0) {
    return;
  }
  try {
    await pruneFiles(cacheDir, {
      // Its own policy id: sharing the directory-wide one's marker would let either
      // suppress the other for a whole interval.
      id: "precooked-orphans",
      unit: "dir",
      match: ALL_GENERATIONS_GLOB,
      // Every generation except the ones this handle declares — the whole policy, expressed to
      // the native sweep so it never enumerates the directory into JS to find out.
      exclude: artifactGlobs(bundleNames),
      maxAgeMs: prune.orphanMaxAgeMs,
      minAgeMs: prune.minAgeMs,
      // These are dead, not merely surplus, so the usual "never empty the cache" floor
      // would just strand the newest of them forever.
      keepNewest: false,
      leaseMs: PRUNE_LEASE_MS,
      minIntervalMs: prune.intervalMs,
    });
  } catch {
    // Housekeeping must never break a build.
  }
}

/**
 * Persist the manifest for a freshly built bundle, unless doing so would create
 * a cache that can never go stale (see the `filesOutsideRoot` branch).
 * Best-effort throughout: a cache write must never break a build.
 */
async function writeManifest(
  cache: FileHashCache,
  session: Awaited<ReturnType<FileHashCache["open"]>>,
  built: BuiltBundle,
  ctx: ResolveWithCacheCtx
): Promise<void> {
  // An input outside `rootPath` cannot be tracked, so a manifest written now
  // would report `upToDate` forever however that file changes — a stale bundle,
  // served silently. Rebuilding every run is the lesser evil. Reachable via
  // `npm link` / `file:` deps that resolve above the project root.
  const untracked = cache.filesOutsideRoot;
  if (untracked.length === 0) {
    await session.write(payloadFromBuilt(built));
  } else {
    ctx.logger?.warn?.(
      `bundle "${built.name}": ${untracked.length} input(s) resolve outside ${cache.rootPath} and cannot be ` +
        `change-tracked, so this bundle is not cached across runs. Widen \`projectRoot\` to cover them.`,
      { name: built.name, untracked: untracked.slice(0, 8) }
    );
  }
}

/**
 * Stamp the generation being served, so retention orders by USE and not by build.
 *
 * The cache's own `touchOnUse` stamps the `.fsh`, and a directory's mtime does not follow its
 * contents' — so without this a generation imported daily but never rewritten looks as old as the
 * day it was built, and the newest 8 would be the 8 most recently BUILT.
 */
async function touchGeneration(dir: string): Promise<void> {
  try {
    const now = new Date();
    await utimes(dir, now, now);
  } catch {
    // Housekeeping must never break a build.
  }
}

/**
 * Background best-effort housekeeping for one bundle name, on every resolve rather than only after
 * a build: pruning attached to writes means a project that stops rebuilding — CI, or any day nobody
 * edits a precooked source — keeps every generation it ever wrote, forever.
 *
 * The generation this resolve is being served from is live by definition; pin it by name so no budget
 * can evict the artifact under a worker that is about to import it.
 */
function schedulePrune(ctx: ResolveWithCacheCtx, name: string, generationDir: string): void {
  const prune = ctx.prune;
  if (!prune) {
    return;
  }
  const live = [basename(generationDir)];
  ctx.track(() => touchGeneration(generationDir));
  ctx.track(() => pruneOldArtifacts(ctx.cacheDir, name, live, prune));
  ctx.track(() => sweepOrphanNames(ctx.cacheDir, ctx.bundleNames, prune));
}

/**
 * Try to satisfy a bundle from disk; fall back to building. FileHashCache.open
 * decides a hit (version + fingerprint + every tracked input unchanged).
 */
export async function resolveWithCache(config: PrecookedBundleConfig, ctx: ResolveWithCacheCtx): Promise<BuiltBundle> {
  // Hoist ctx + config fields the body reads multiple times — keeps the
  // hot path off the property-lookup chain.
  const {
    cacheDir,
    skipCacheCheck,
    globalConfigure,
    handleTransitivePackages,
    handleAliases,
    sourceMaps,
    extraInputs,
    projectMarkers,
    readNearestPackageJson,
  } = ctx;
  const { name, entries } = config;

  const fingerprint = await computeBundleFingerprint(config, ctx);
  // One directory per configuration, so distinct ones coexist on disk and each is evicted whole.
  const generationDir = join(cacheDir, generationDirName(name, fingerprint));
  const cachePath = join(generationDir, INPUTS_BASENAME);
  const bundleFile = join(generationDir, ARTIFACT_BASENAME);
  // FileHashCache drops files outside `rootPath` — pick the narrowest enclosing
  // path: typically the project root, widened to the common ancestor if any input
  // lives outside (e.g. `/tmp` cacheDirs). Entries are realpath'd because the set
  // this root has to contain — `built.inputFiles` — is realpath'd by rolldown; a
  // seed straddling both spaces shares no common prefix and collapses the root.
  //
  // The markers are seeded too, because they are tracked like any other input: in a monorepo whose
  // `projectRoot` is one package, the root `package.json` / lockfile / `tsconfig.json` sit ABOVE it,
  // and a root that excluded them made every input untrackable — a bundle that rebuilt on every run
  // for the life of the project, with only a warning to say so.
  const projectRoot = projectMarkers.projectRoot;
  const entryPaths = Object.values(entries);
  const rootSeed = [cachePath, ...extraInputs, ...projectMarkers.files];
  for (let i = 0, len = entryPaths.length; i < len; ++i) {
    rootSeed.push(safeRealpath(entryPaths[i] as string));
  }
  const rootPath = findCommonRootPath(rootSeed, projectRoot || undefined) || dirname(cachePath);

  const cache = bundleCache(ctx.cacheSlot, cachePath, rootPath, fingerprint);

  // `cache: false` never reads the manifest, so `lock()` takes the mutex
  // without the read + parse + stat-loop that `open()` would waste.
  // Plain try/finally because Node's type-stripping loader can't transform `using`.
  const session = skipCacheCheck ? await cache.lock() : await cache.open();
  try {
    const status = session.status;
    // `statsDirty` is a HIT: every tracked input re-hashed identical and only stat
    // metadata moved — a no-op save, an atomic write-rename, a checkout of the same
    // bytes. Bundle output depends on content alone, so rebuilding would be pure waste.
    if (!skipCacheCheck && (status === "upToDate" || status === "statsDirty")) {
      const cached = builtFromPayload(name, bundleFile, session.compressedPayloads, session.files);
      if (cached) {
        if (status === "statsDirty") {
          try {
            // Re-stamp the manifest so the next open is `upToDate` and skips the
            // re-hash. Best-effort: failing only costs one extra hash next time.
            await session.write();
          } catch {
            // Cache write failures must not break the build.
          }
        }
        schedulePrune(ctx, name, generationDir);
        return cached;
      }
      // Fall through: corrupt payload, rebuild and overwrite.
    }

    // Fold per-bundle extras + project markers into one watchExtras
    // array; buildBundle merges them into `built.inputFiles` directly.
    const markerFiles = projectMarkers.files;
    const extrasLen = extraInputs.length;
    const markersLen = markerFiles.length;
    let watchExtras: readonly string[] | null = null;
    if (extrasLen + markersLen > 0) {
      const merged = new Array<string>(extrasLen + markersLen);
      let n = 0;
      for (let i = 0; i < extrasLen; ++i) {
        merged[n++] = extraInputs[i] as string;
      }
      for (let i = 0; i < markersLen; ++i) {
        merged[n++] = markerFiles[i] as string;
      }
      watchExtras = merged;
    }

    const built = await buildBundle(config, {
      file: bundleFile,
      projectRoot,
      globalConfigure,
      handleTransitivePackages,
      handleAliases,
      sourceMaps,
      conditions: ctx.conditions,
      target: ctx.target,
      siblingSpecifiers: ctx.siblingSpecifiers,
      siblingEntry: ctx.siblingEntry,
      readNearestPackageJson,
      watchExtras,
    });

    // Track the .mjs/.map artifacts (so external deletion/edit invalidates)
    // alongside the input set; builtFromPayload excludes them on read. Set even
    // when the manifest is not written: this is also the set the retained cache's
    // watcher watches, and `cache: false` still wants rebuilds.
    //
    // Asking `built` rather than `emitSourceMap`: rolldown writes no `.map` for a chunk with no
    // mapped content — an entry that only re-exports externals is the reachable case — and tracking
    // a file that was never written makes every later `open()` report it missing, so the bundle
    // could never be served from cache again.
    const tracked = trackedFilesFor(bundleFile, built, ctx.autoDependencyProxies);
    // Marks every entry dirty, which is required, not incidental: rolldown
    // rewrote the artifact after `open()` sampled it, and only a write that
    // re-stats everything records its new state.
    cache.files = tracked;

    // Write the .fsh manifest only when caching is enabled — `cache: false`
    // skips the read-side hit-check, so the fingerprint would never be read.
    if (!skipCacheCheck && session.status !== "lockFailed") {
      try {
        await writeManifest(cache, session, built, ctx);
      } catch {
        // Cache write failures must not break the build.
      }
      schedulePrune(ctx, name, generationDir);
    }
    return built;
  } finally {
    session[Symbol.dispose]();
  }
}
