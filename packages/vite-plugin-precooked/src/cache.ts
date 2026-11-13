import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { FileHashCache, findCommonRootPath } from "fast-fs-hash";

import type { BuildBundleOptions } from "./build-bundle.ts";
import { buildBundle } from "./build-bundle.ts";
import type {
  BuiltBundle,
  PrecookedAlias,
  PrecookedBundleConfig,
  PrecookedLogger,
  PrecookedTarget,
  ResolvedConditions,
  ResolvedSourceMaps,
  RolldownConfigure,
  TransitivePackagesOption,
} from "./define-bundles-types.ts";
import type { SiblingPackage } from "./dependency-graph.ts";
import { computeBundleFingerprint } from "./fingerprint.ts";
import type { SubpathExport, SubpathInfo, SubpathMap } from "./merge-plugin.ts";
import { buildSubpathExports } from "./merge-plugin.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import { safeRealpath } from "./path-utils.ts";
import type { ProjectMarkers } from "./project-markers.ts";

/** Bumped when any on-disk cache shape changes. */
export const CACHE_VERSION = 5;

/** Filename infix: `bundle.precook.mjs`. Every artifact ends in `.precook.mjs`, which is what the
 *  plugin's externalizing regex and the worker runtime both recognize an artifact by. */
export const PRECOOK_INFIX = "precook";

/**
 * One bundle's files, inside its own directory. Fixed names, because the directory already says which
 * bundle and which target these are — and because a stable path is the whole point: a dependent bakes
 * the proxy path beside them into its own artifact, and nothing about this bundle's *content* may
 * ever move it.
 *
 * The configuration that produced them is recorded INSIDE `bundle.fsh` as its fingerprint, so a
 * config change opens as `stale` and rebuilds in place rather than naming a second copy on disk.
 */
const ARTIFACT_BASENAME = `bundle.${PRECOOK_INFIX}.mjs`;
const INPUTS_BASENAME = "bundle.fsh";
/** Beside the `node-entry.manifest.*` files, in the family of names the cache folder reserves for itself. */
const IDENTITY_BASENAME = "node-entry.identity";
/** Rewritten as a build starts: its ctime is the filesystem's clock then, the clock input ctimes come from. */
const FENCE_BASENAME = "build.fence";
/** A source changing while its bundle builds builds it again, at most this many times in all. */
const MAX_BUILD_ATTEMPTS = 3;
/** How many 1 ms waits the fence takes, at most, for the file clock to pass its first tick. */
const FENCE_TICK_TRIES = 50;

/**
 * Where a bundle's files live: `<cacheDir>/<bundle>/<target>/`, `cacheDir` already carrying the
 * handle's `id` and `profile`. `target` is not the user's to fold in: one handle serves node and
 * browser at once, so the two must not share a directory.
 */
function bundleDir(cacheDir: string, name: string, target: PrecookedTarget): string {
  return join(cacheDir, name, target);
}

/**
 * The cache folder's identity: a random id written once into it, so a module cached against this folder's artifacts
 * is never reused once the folder is removed and made again. Read, or written when absent; empty when unwritable.
 */
export function cacheDirIdentity(cacheDir: string): string {
  const file = join(cacheDir, IDENTITY_BASENAME);
  try {
    return readFileSync(file, "utf8");
  } catch {
    try {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(file, randomUUID(), { flag: "wx" });
    } catch {
      // Written by another process meanwhile (read below), or unwritable.
    }
    try {
      return readFileSync(file, "utf8");
    } catch {
      return "";
    }
  }
}

/** Whether `name` has an artifact on disk for `target`: one an earlier run built, which importers may name. */
export function hasBuiltArtifact(cacheDir: string, name: string, target: PrecookedTarget): boolean {
  return statSync(join(bundleDir(cacheDir, name, target), ARTIFACT_BASENAME), { throwIfNoEntry: false }) !== undefined;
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
  sessionFiles: readonly string[],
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
  // every CI run, every one-shot `vitest run` — otherwise paid a pass over every tracked file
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

/** The `.map` if the build tracked one, `undefined` if it emitted none. Same comparison as
 *  {@link collectInputFiles}, which decides membership of the same list. */
function trackedSourceMap(file: string, sessionFiles: readonly string[]): string | undefined {
  const artifactMap = resolvePath(file + ".map");
  for (let i = 0, len = sessionFiles.length; i < len; ++i) {
    if (sessionFiles[i] === artifactMap) {
      return file + ".map";
    }
  }
  return undefined;
}

/**
 * Tracked files minus the two output artifacts. The session's files are already in `path.resolve`'s form (the root
 * plus a normalized relative path, in the platform's spelling), so only the artifact's two paths are resolved: an
 * artifact left in the set would loop the watcher on its own output.
 */
function collectInputFiles(file: string, sessionFiles: readonly string[]): Set<string> {
  const artifact = resolvePath(file);
  const artifactMap = resolvePath(file + ".map");
  const inputFiles = new Set<string>();
  for (let i = 0, len = sessionFiles.length; i < len; ++i) {
    const f = sessionFiles[i] as string;
    if (f !== artifact && f !== artifactMap) {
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
  /**
   * What the manifest on disk says about the bundle last returned: `certified` (a hit, or written from that build),
   * `none` (not written: `cache: false`, inputs outside the root, a write that failed; one left on disk is an older
   * build's), `stale` (a source moved during every attempt: the bundle is older than its sources).
   */
  record: BundleRecord;
}

/** See {@link BundleCacheSlot.record}. */
export type BundleRecord = "certified" | "none" | "stale";

/**
 * The bundle's retained cache, configured for this build.
 *
 * `files: null` reuses the list stored in the manifest; the real one is set once the build knows it.
 * `cachePath` is set once and never revisited: a slot belongs to one (bundle, target) and the path is
 * a pure function of those plus the handle's `cacheDir`, so a build cannot move it. A configuration
 * change lands in the fingerprint instead, which opens as `stale` and rebuilds in place.
 */
function bundleCache(
  slot: BundleCacheSlot,
  cachePath: string,
  rootPath: string,
  fingerprint: Uint8Array,
): FileHashCache {
  const cache = slot.cache;
  if (!cache) {
    slot.cache = new FileHashCache({ cachePath, rootPath, version: CACHE_VERSION, fingerprint, files: null });
    return slot.cache;
  }
  cache.rootPath = rootPath;
  cache.fingerprint = fingerprint;
  return cache;
}

export interface ResolveWithCacheCtx {
  cacheDir: string;
  /** The bundle state's retained cache. See {@link BundleCacheSlot}. */
  cacheSlot: BundleCacheSlot;
  /** Skip the hit-check and always rebuild. */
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
  /** Package -> owning sibling, for a specifier reaching inside one. See the externals plugin. */
  siblingPackages: ReadonlyMap<string, SiblingPackage> | undefined;
  /** Resolves a module inside a sibling's package to that sibling's proxy. See the externals plugin. */
  siblingModule: ((specifier: string, owner: string, file: string) => Promise<string | undefined>) | undefined;
  /** Reports a deep sibling import that had to be inlined — a second copy of that package. */
  onUndeclaredSubpath: ((specifier: string, owner: string, reason: string) => void) | undefined;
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
  /** See `BuildBundleOptions.runtimeSources`. */
  runtimeSources: ReadonlySet<string>;
  /** Handle logger, for reporting a degraded (uncacheable) build. */
  logger: PrecookedLogger | undefined;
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
  ctx: ResolveWithCacheCtx,
): Promise<boolean> {
  // An input outside `rootPath` cannot be tracked, so a manifest written now
  // would report `upToDate` forever however that file changes — a stale bundle,
  // served silently. Rebuilding every run is the lesser evil. Reachable via
  // `npm link` / `file:` deps that resolve above the project root.
  const untracked = cache.filesOutsideRoot;
  if (untracked.length === 0) {
    return await session.write(payloadFromBuilt(built));
  } else {
    ctx.logger?.warn?.(
      `bundle "${built.name}": ${untracked.length} input(s) resolve outside ${cache.rootPath} and cannot be ` +
        `change-tracked, so this bundle is not cached across runs. Widen \`projectRoot\` to cover them.`,
      { name: built.name, untracked: untracked.slice(0, 8) },
    );
    return false;
  }
}

/**
 * A source changed after the build read it: the artifact is not built from what is on disk, and a manifest written
 * now would certify it until that file changes again. Built again, up to {@link MAX_BUILD_ATTEMPTS} times; `moved`
 * says the last build's sources moved too, and its manifest must not be written.
 */
async function buildUntilSettled(
  config: PrecookedBundleConfig,
  options: BuildBundleOptions,
  dir: string,
  logger: PrecookedLogger | undefined,
): Promise<{ built: BuiltBundle; moved: boolean }> {
  let last: BuiltBundle | undefined;
  for (let attempt = 1; ; ++attempt) {
    const fence = await writeBuildFence(dir);
    let built: BuiltBundle;
    try {
      built = await buildBundle(config, options);
    } catch (err) {
      if (last === undefined) {
        throw err;
      }
      // A retry failed (a source went): the last complete build is served, its artifact the one on disk.
      logger?.warn?.(
        `bundle "${config.name}": a source changed during the build and building it again failed; ` +
          "serving the previous build, not recorded as cached",
        { name: config.name, error: err },
      );
      return { built: last, moved: true };
    }
    const moved = fence !== null && inputMovedSince(built.inputFiles, options.watchExtras, fence);
    if (!moved || attempt === MAX_BUILD_ATTEMPTS) {
      return { built, moved };
    }
    last = built;
    logger?.debug?.("a source changed during the build: building again", { name: config.name });
  }
}

/** The fence's ctime (ns), null when unwritable. Rewritten until its time leaves the first tick (a kernel tick on
 *  Linux, ~16 ms on Windows), so a source written just before reads older; past {@link FENCE_TICK_TRIES} the first
 *  stands, and a source written in that tick counts as moved (up to MAX_BUILD_ATTEMPTS builds, no manifest). */
async function writeBuildFence(dir: string): Promise<bigint | null> {
  const fence = join(dir, FENCE_BASENAME);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(fence, "");
    const first = statSync(fence, { bigint: true }).ctimeNs;
    for (let i = 0; i < FENCE_TICK_TRIES; ++i) {
      await sleep(1);
      writeFileSync(fence, "");
      const now = statSync(fence, { bigint: true }).ctimeNs;
      if (now > first) {
        return now;
      }
    }
    return first;
  } catch {
    return null;
  }
}

/**
 * Whether an input changed at or after the fence (ctime: no tool sets it back, as `cp -p` sets mtimes), or a module
 * the build read went. An extra input file that does not exist moved nothing: it may never have existed.
 */
function inputMovedSince(inputs: ReadonlySet<string>, extras: readonly string[] | null, fence: bigint): boolean {
  for (const file of inputs) {
    const st = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (st === undefined ? extras === null || !extras.includes(file) : st.ctimeNs >= fence) {
      return true;
    }
  }
  return false;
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
  // Fixed, and not a function of the fingerprint: the configuration that produced these files is
  // recorded inside `bundle.fsh`, so a change to it opens as `stale` and rebuilds in place. Naming
  // the path after it instead would move every artifact — and every proxy a dependent baked in.
  const dir = bundleDir(cacheDir, name, ctx.target);
  const cachePath = join(dir, INPUTS_BASENAME);
  const bundleFile = join(dir, ARTIFACT_BASENAME);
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
        ctx.cacheSlot.record = "certified";
        if (status === "statsDirty") {
          try {
            // Re-stamp the manifest so the next open is `upToDate` and skips the
            // re-hash. Best-effort: failing only costs one extra hash next time.
            await session.write();
          } catch {
            // Cache write failures must not break the build.
          }
        }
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

    const buildOptions: BuildBundleOptions = {
      file: bundleFile,
      cacheDir,
      projectRoot,
      globalConfigure,
      handleTransitivePackages,
      handleAliases,
      sourceMaps,
      conditions: ctx.conditions,
      target: ctx.target,
      siblingSpecifiers: ctx.siblingSpecifiers,
      siblingEntry: ctx.siblingEntry,
      siblingPackages: ctx.siblingPackages,
      siblingModule: ctx.siblingModule,
      onUndeclaredSubpath: ctx.onUndeclaredSubpath,
      readNearestPackageJson,
      runtimeSources: ctx.runtimeSources,
      watchExtras,
    };
    const { built, moved } = await buildUntilSettled(config, buildOptions, dir, ctx.logger);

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
    let record: BundleRecord = moved ? "stale" : "none";
    if (!skipCacheCheck && session.status !== "lockFailed" && !moved) {
      try {
        if (await writeManifest(cache, session, built, ctx)) {
          record = "certified";
        }
      } catch {
        // Cache write failures must not break the build.
      }
    }
    ctx.cacheSlot.record = record;
    return built;
  } finally {
    session[Symbol.dispose]();
  }
}
