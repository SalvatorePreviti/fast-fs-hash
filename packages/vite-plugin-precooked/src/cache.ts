import { dirname, join, resolve as resolvePath } from "node:path";
import { escapeGlob, FileHashCache, findCommonRootPath, pruneFiles, throttle, throttleRelease } from "fast-fs-hash";
import { buildBundle } from "./build-bundle.ts";
import type {
  BuiltBundle,
  PrecookedBundleConfig,
  ResolvedSourceMaps,
  RolldownConfigure,
  TransitivePackagesOption,
} from "./define-bundles-types.ts";
import { computeBundleFingerprint } from "./fingerprint.ts";
import { isIdentifier } from "./js-identifier.ts";
import type { SubpathExport, SubpathInfo } from "./merge-plugin.ts";
import { SLOT_PREFIX } from "./merge-plugin.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import type { ProjectMarkers } from "./project-markers.ts";

/** Bumped when any on-disk cache shape changes. */
export const CACHE_VERSION = 4;

/** Bytes of fingerprint embedded in the artifact filename suffix. */
const FP_BYTES_IN_FILENAME = 5;

/** Hex chars in the artifact filename's fingerprint portion. */
export const FP_HEX_LENGTH = FP_BYTES_IN_FILENAME * 2;

/** Filename infix: `<name>.<fp10>.precook.mjs`. */
export const PRECOOK_INFIX = "precook";

/**
 * Packed positional entry: `[key, entryIndex, flags, names[]]` — key is a
 * specifier (subpaths) or a module path (moduleSubpaths). `flags` bit 0 =
 * hasDefault, bit 1 = wildcards. Slots are recomputed deterministically on
 * read, same scheme as `classifyEntryExports`.
 */
type PackedEntry = [key: string, entryIndex: number, flags: number, names: string[]];
/** compressedPayloads[0] JSON: `[packedSubpaths, packedModuleSubpaths]`. */
type CachePayload = [PackedEntry[], PackedEntry[]];

const FLAG_DEFAULT = 1;
const FLAG_WILDCARDS = 2;
const FLAG_NATIVE_DEFAULT = 4;

function packMap(map: ReadonlyMap<string, SubpathInfo>): PackedEntry[] {
  const out: PackedEntry[] = new Array(map.size);
  let i = 0;
  map.forEach((info, key) => {
    const exports = info.exports;
    const eLen = exports.length;
    const names = new Array<string>(eLen);
    for (let k = 0; k < eLen; ++k) {
      names[k] = exports[k].name;
    }
    const flags =
      (info.hasDefault ? FLAG_DEFAULT : 0) |
      (info.wildcards ? FLAG_WILDCARDS : 0) |
      (info.nativeDefault ? FLAG_NATIVE_DEFAULT : 0);
    out[i++] = [key, info.entryIndex, flags, names];
  });
  return out;
}

function unpackMap(packed: PackedEntry[] | undefined): Map<string, SubpathInfo> {
  const map = new Map<string, SubpathInfo>();
  if (!packed) {
    return map;
  }
  for (let i = 0, len = packed.length; i < len; ++i) {
    const [key, entryIndex, flags, names] = packed[i] as PackedEntry;
    const nLen = names.length;
    const exports = new Array<SubpathExport>(nLen);
    const idx36 = entryIndex.toString(36);
    const slotIdPrefix = SLOT_PREFIX + idx36 + "__";
    const slotFbPrefix = SLOT_PREFIX + idx36 + "_";
    let nonIdentCount = 0;
    for (let k = 0; k < nLen; ++k) {
      const exportName = names[k] as string;
      const isIdent = isIdentifier(exportName);
      exports[k] = {
        name: exportName,
        slot: isIdent ? slotIdPrefix + exportName : slotFbPrefix + (nonIdentCount++).toString(36),
        emitName: isIdent ? exportName : JSON.stringify(exportName),
      };
    }
    map.set(key, {
      exports,
      entryIndex,
      hasDefault: (flags & FLAG_DEFAULT) !== 0,
      wildcards: (flags & FLAG_WILDCARDS) !== 0,
      nativeDefault: (flags & FLAG_NATIVE_DEFAULT) !== 0,
    });
  }
  return map;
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
  const subpaths = unpackMap(payload[0]);
  const moduleSubpaths = unpackMap(payload[1]);
  // inputFiles = tracked files minus the two output artifacts. Compare via
  // path.resolve so a Windows separator / `.`-segment difference can't leave
  // an artifact in the watch set (which would loop the watcher on its output).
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
  return { name, file, subpaths, moduleSubpaths, inputFiles, fromCache: true };
}

export interface ResolveWithCacheCtx {
  cacheDir: string;
  /** Skip the hit-check and always rebuild (filename is still fingerprinted). */
  skipCacheCheck: boolean;
  globalConfigure: RolldownConfigure | undefined;
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /** Normalized source-map config (mode + disk-emission knobs). */
  sourceMaps: ResolvedSourceMaps;
  /** Target runtime: browser export conditions vs node's. In the fingerprint. */
  browser: boolean;
  /** Per-bundle extraInputFiles, already realpath-resolved. */
  extraInputs: readonly string[];
  projectMarkers: ProjectMarkers;
  /** Precomputed handle-level fingerprint prefix (see fingerprint.ts). */
  contextDigest: string;
  /** Per-build memoizing package.json reader (lifetime = one build). */
  readNearestPackageJson: ReadNearestPackageJson;
}

/**
 * Keep at most this many fingerprints per bundle name on disk — well above the
 * handful that legitimately coexist (dev/prod × node/browser), so alternating
 * configs stay warm, while dozens of dependency bumps can't grow the dir forever.
 */
const KEEP_FINGERPRINTS_PER_NAME = 8;

/** Directory-wide ceiling. Per-name retention alone is unbounded across names —
 *  a workspace with many bundles grew this dir to hundreds of MB. */
const CACHE_DIR_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * Minimum gap between prune sweeps. Long enough to collapse the burst one save
 * produces (several bundles rebuilding at once, and every vitest project sharing
 * this dir), short enough that retention stays tight — a sweep is ~6ms against a
 * 2600-file dir, so there is nothing to gain from delaying it further.
 */
const PRUNE_THROTTLE_MS = 5_000;

/** The three files one fingerprint produces. Order matters: `pruneFiles` strips
 *  the LONGEST matching suffix, so all three collapse to the same `<name>.<fp>`
 *  group key and a fingerprint is always evicted whole. */
export const ARTIFACT_SUFFIXES = [`.${PRECOOK_INFIX}.mjs.map`, `.${PRECOOK_INFIX}.mjs`, ".fsh"];

/** `?`-per-hex-digit so `<name>.<fp>.<ext>` can't match a longer-named sibling
 *  bundle (`a` must not sweep `a.b`'s artifacts). */
const FP_GLOB = "?".repeat(FP_HEX_LENGTH);

/**
 * Globs matching every on-disk artifact of `names` — `<name>.<fp10>.{fsh,
 * precook.mjs, precook.mjs.map}`. Bundle names come from user config, so each is
 * `escapeGlob`'d: an unescaped `*` or `[` would silently widen the sweep.
 */
export function artifactGlobs(names: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0, len = names.length; i < len; ++i) {
    const escaped = escapeGlob(names[i] as string);
    for (let j = 0, sLen = ARTIFACT_SUFFIXES.length; j < sLen; ++j) {
      out.push(`${escaped}.${FP_GLOB}${ARTIFACT_SUFFIXES[j]}`);
    }
  }
  return out;
}

/**
 * Prune a bundle name's least-recently-built fingerprints, keeping the newest
 * {@link KEEP_FINGERPRINTS_PER_NAME} (the just-written one is always newest, so
 * always kept), then cap the directory as a whole. Runs after a rebuild, in the
 * background, at most once per {@link PRUNE_THROTTLE_MS} per directory.
 *
 * Best-effort: POSIX unlink-while-open is safe (a worker importing an old
 * artifact keeps its fd); Windows leaves an in-use file in place.
 */
async function pruneOldArtifacts(cacheDir: string, name: string): Promise<void> {
  // Per-name retention: keep this bundle's newest N fingerprints. Throttled per
  // name so a burst of rebuilds sweeps once, not once each.
  const nameKey = `vite-plugin-precooked:prune:${cacheDir} ${name}`;
  if (throttle(nameKey, PRUNE_THROTTLE_MS)) {
    try {
      await pruneFiles(cacheDir, {
        match: artifactGlobs([name]),
        group: ARTIFACT_SUFFIXES,
        maxCount: KEEP_FINGERPRINTS_PER_NAME,
        // O(1) bail on macOS. A fingerprint can leave as few as one file (no `.map`
        // without sourcemaps, no `.fsh` under `cache: false`), so assuming all three
        // would skip sweeps that are due.
        minEntries: KEEP_FINGERPRINTS_PER_NAME + 1,
      });
    } catch {
      throttleRelease(nameKey); // housekeeping must never break a build; retry sooner
    }
  }

  // Directory-wide ceiling across every bundle name — the per-name policy alone
  // has no global bound. Throttled per directory, and the claim is process-global
  // so sibling vitest workers sharing this dir don't each sweep it.
  const dirKey = `vite-plugin-precooked:prune:${cacheDir}`;
  if (throttle(dirKey, PRUNE_THROTTLE_MS)) {
    try {
      await pruneFiles(cacheDir, {
        match: ARTIFACT_SUFFIXES.map((suffix) => `*.${FP_GLOB}${suffix}`),
        group: ARTIFACT_SUFFIXES,
        maxTotalBytes: CACHE_DIR_MAX_BYTES,
      });
    } catch {
      throttleRelease(dirKey);
    }
  }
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
    sourceMaps,
    extraInputs,
    projectMarkers,
    readNearestPackageJson,
  } = ctx;
  const emitSourceMap = sourceMaps.mode !== "none";
  const { name, entries } = config;

  const fingerprint = await computeBundleFingerprint(config, ctx);
  const fpHex = Buffer.from(fingerprint.buffer, fingerprint.byteOffset, FP_BYTES_IN_FILENAME).toString("hex");
  // Fingerprint-suffixed so distinct configurations coexist on disk.
  const cachePath = join(cacheDir, `${name}.${fpHex}.fsh`);
  const bundleFile = join(cacheDir, `${name}.${fpHex}.${PRECOOK_INFIX}.mjs`);
  // FileHashCache silently drops files outside `rootPath` — pick the
  // narrowest enclosing path: typically the project root, widened to
  // the common ancestor if any input lives outside (e.g. `/tmp` cacheDirs).
  const projectRoot = projectMarkers.projectRoot;
  const rootSeed = [cachePath, ...Object.values(entries), ...extraInputs];
  const rootPath = findCommonRootPath(rootSeed, projectRoot || undefined) || dirname(cachePath);

  // `files: null` reuses the stored list; we update post-build.
  const cache = new FileHashCache({ cachePath, rootPath, version: CACHE_VERSION, fingerprint, files: null });

  // `cache: false` never reads the manifest, so `lock()` takes the mutex
  // without the read + parse + stat-loop that `open()` would waste.
  // Plain try/finally because Node's type-stripping loader can't transform `using`.
  const session = skipCacheCheck ? await cache.lock() : await cache.open();
  try {
    if (!skipCacheCheck && session.status === "upToDate") {
      const cached = builtFromPayload(name, bundleFile, session.compressedPayloads, session.files);
      if (cached) {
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
      globalConfigure,
      handleTransitivePackages,
      sourceMaps,
      browser: ctx.browser,
      readNearestPackageJson,
      watchExtras,
    });

    // Write the .fsh manifest only when caching is enabled — `cache: false`
    // skips the read-side hit-check, so the fingerprint would never be read.
    if (!skipCacheCheck && session.status !== "lockFailed") {
      try {
        // Track the .mjs/.map artifacts (so external deletion/edit invalidates)
        // alongside the input set; builtFromPayload excludes them on read. Skip
        // the .map when unemitted — else every open would miss a nonexistent file.
        const inFiles = built.inputFiles;
        const artifactCount = emitSourceMap ? 2 : 1;
        const all = new Array<string>(artifactCount + inFiles.size);
        let n = 0;
        all[n++] = bundleFile;
        if (emitSourceMap) {
          all[n++] = bundleFile + ".map";
        }
        for (const f of inFiles) {
          all[n++] = f;
        }
        cache.files = all;
        await session.write(payloadFromBuilt(built));
        // Background best-effort: cap this name's fingerprints so the cache dir
        // doesn't gain 3 files on every dep bump / source edit, without evicting
        // the handful of configs that legitimately coexist.
        void pruneOldArtifacts(cacheDir, name);
      } catch {
        // Cache write failures must not break the build.
      }
    }
    return built;
  } finally {
    session[Symbol.dispose]();
  }
}
