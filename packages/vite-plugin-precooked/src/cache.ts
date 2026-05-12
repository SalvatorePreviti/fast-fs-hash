/**
 * Disk cache for precooked bundles. One `.fsh` (FileHashCache) per
 * bundle, keyed by `(CACHE_VERSION, fingerprint, files…)`. On a hit
 * we reconstruct BuiltBundle from a JSON manifest stored in the
 * payload; the .mjs/.map artifacts live on disk and were
 * hash-verified by the cache itself. On a miss we run rolldown,
 * persist the manifest + new file list.
 */

import { dirname, join } from "node:path";
import { buildBundle } from "./build-bundle.ts";
import type {
  BuiltBundle,
  PrecookedBundleConfig,
  RolldownConfigure,
  TransitivePackagesOption,
} from "./define-bundles-types.ts";
import { computeBundleFingerprint } from "./fingerprint.ts";
import { isIdentifier } from "./js-identifier.ts";
import { loadFastFsHash } from "./lazy-loaders.ts";
import type { SubpathExport, SubpathInfo } from "./merge-plugin.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import type { ProjectMarkers } from "./project-markers.ts";

/** Bumped when any on-disk cache shape (.fsh payload, fingerprint encoding) changes. */
export const CACHE_VERSION = 0;

/**
 * Number of bytes of the 16-byte fingerprint we project into the
 * artifact filename suffix. 5 bytes → 10 hex chars → ~1M-entry
 * collision threshold, far beyond realistic project sizes. Pulled out
 * so the hex slice in `resolveWithCache` and the artifact-match regex
 * in `invalidateDisk` agree mechanically rather than by coincidence.
 */
export const FP_BYTES_IN_FILENAME = 5;

/**
 * Number of hex chars in the artifact filename's fingerprint portion.
 * Always `FP_BYTES_IN_FILENAME * 2`.
 */
export const FP_HEX_LENGTH = FP_BYTES_IN_FILENAME * 2;

/** Distinctive infix on every bundle artifact: `<name>.<fp10>.precook.mjs`. */
export const PRECOOK_INFIX = "precook";

/**
 * Regex tail matching the `.<fp10>.precook.mjs` portion of a bundle
 * artifact filename. Combined with the realpath'd cacheDir prefix
 * into the externalize regex.
 */
export const PRECOOK_BUNDLE_FILE_RE_TAIL = `\\.[0-9a-f]{${FP_HEX_LENGTH}}\\.${PRECOOK_INFIX}\\.mjs$`;

// ─── Manifest payload ────────────────────────────────────────────────────

/**
 * Packed positional JSON layout stored in the `.fsh` payload. Object
 * keys would be repeated once per specifier × per export in the natural
 * Record-shaped form; for jsdom-class bundles (~80 specifiers, ~10
 * exports each) that's ~20 KB of repeated `"name"`/`"slot"`/`"hasDefault"`
 * before LZ4. The packed layout drops every key — JSON.parse builds
 * pure arrays — keeping decode allocation-light on cache-hit cold paths.
 *
 * Shape:
 *   [
 *     name,           // string
 *     subpaths        // [[specifier, entryIndex, flags, [n1, s1, n2, s2, …]], …]
 *   ]
 *
 * `flags` is a bitfield: bit 0 = hasDefault, bit 1 = wildcards.
 *
 * The input-files list is NOT in the payload — FileHashCache already
 * stores it (we set `cache.files = [...]` before write); on a hit
 * `session.files` exposes the same list zero-copy.
 */
type PackedSubpath = [specifier: string, entryIndex: number, flags: number, exportsFlat: string[]];
type PackedManifest = [name: string, subpaths: PackedSubpath[]];

const FLAG_DEFAULT = 1;
const FLAG_WILDCARDS = 2;

function payloadFromBuilt(built: BuiltBundle): { compressedPayloads: Buffer[] } {
  const subpaths: PackedSubpath[] = new Array(built.subpaths.size);
  let i = 0;
  built.subpaths.forEach((info, specifier) => {
    const exports = info.exports;
    const eLen = exports.length;
    const flat = new Array<string>(eLen * 2);
    let f = 0;
    for (let k = 0; k < eLen; ++k) {
      const e = exports[k] as SubpathExport;
      flat[f++] = e.name;
      flat[f++] = e.slot;
    }
    const flags = (info.hasDefault ? FLAG_DEFAULT : 0) | (info.wildcards ? FLAG_WILDCARDS : 0);
    subpaths[i++] = [specifier, info.entryIndex, flags, flat];
  });
  const packed: PackedManifest = [built.name, subpaths];
  return { compressedPayloads: [Buffer.from(JSON.stringify(packed), "utf8")] };
}

/**
 * Reconstruct a BuiltBundle from a cache hit's payload + the session's
 * file list, or `undefined` if the payload can't be parsed. Format
 * mismatches are handled by bumping {@link CACHE_VERSION} (FileHashCache
 * rejects on version mismatch), so we only guard against corrupt JSON.
 */
function builtFromPayload(
  file: string,
  compressedPayloads: readonly Buffer[],
  sessionFiles: readonly string[]
): BuiltBundle | undefined {
  const metaBuf = compressedPayloads[0];
  if (!metaBuf) {
    return undefined;
  }
  let packed: PackedManifest;
  try {
    packed = JSON.parse(metaBuf.toString("utf8")) as PackedManifest;
  } catch {
    return undefined;
  }
  const [name, packedSubpaths] = packed;
  const subpaths = new Map<string, SubpathInfo>();
  for (let i = 0, len = packedSubpaths.length; i < len; ++i) {
    const [specifier, entryIndex, flags, flat] = packedSubpaths[i] as PackedSubpath;
    const flatLen = flat.length;
    const exports = new Array<SubpathExport>(flatLen >>> 1);
    let e = 0;
    for (let f = 0; f < flatLen; f += 2) {
      const exportName = flat[f] as string;
      exports[e++] = {
        name: exportName,
        slot: flat[f + 1] as string,
        emitName: isIdentifier(exportName) ? exportName : JSON.stringify(exportName),
      };
    }
    subpaths.set(specifier, {
      exports,
      entryIndex,
      hasDefault: (flags & FLAG_DEFAULT) !== 0,
      wildcards: (flags & FLAG_WILDCARDS) !== 0,
    });
  }
  // `cache.files` is the union of (a) the bundle artifact files
  // (`<file>` and `<file>.map`) tracked so partial CI cache restores
  // invalidate, and (b) the watch input set written into `built.inputFiles`.
  // The watcher only wants (b) — filter out the two artifact paths here.
  // Using a Set with the right initial size avoids the rehash that a
  // `new Set(sessionFiles)` then `.delete` would trigger.
  const mapFile = file + ".map";
  const inputFiles = new Set<string>();
  for (let i = 0, len = sessionFiles.length; i < len; ++i) {
    const f = sessionFiles[i] as string;
    if (f !== file && f !== mapFile) {
      inputFiles.add(f);
    }
  }
  // `fromCache: true` — this path is only taken when FileHashCache
  // reports `upToDate` and the manifest decoded cleanly. Callers
  // (handle.buildOnce) read this to populate `onBundleBuilt` metrics.
  return { name, file, subpaths, inputFiles, fromCache: true };
}

// ─── resolveWithCache ────────────────────────────────────────────────────

export interface ResolveWithCacheCtx {
  cacheDir: string;
  /**
   * Skip the cache hit-check and always rebuild — used for `cache: false`.
   * Filename is still fingerprint-suffixed so concurrent processes with
   * different configs don't stomp each other.
   */
  skipCacheCheck: boolean;
  /** Forwarded to {@link buildBundle} on a cache miss. */
  globalConfigure: RolldownConfigure | undefined;
  /** Forwarded to {@link buildBundle} on a cache miss. */
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /** Forwarded to {@link buildBundle} on a cache miss. */
  emitSourceMap: boolean;
  /** Per-bundle extraInputFiles, already realpath-resolved. */
  extraInputs: readonly string[];
  /** Handle-level project markers — used for projectRoot anchoring. */
  projectMarkers: ProjectMarkers;
  /** Precomputed handle-level fingerprint prefix (see fingerprint.ts). */
  contextDigest: string;
  /** Per-build memoizing package.json reader (lifetime = one build). */
  readNearestPackageJson: ReadNearestPackageJson;
}

/**
 * Try to satisfy a bundle from disk; fall back to building.
 *
 * Hit conditions (validated cheaply on `cache.open()`): CACHE_VERSION
 * matches, fingerprint matches, every tracked input file still hashes
 * to its recorded value. On a hit we reconstruct from the JSON manifest;
 * on a miss we run rolldown and persist.
 */
export async function resolveWithCache(config: PrecookedBundleConfig, ctx: ResolveWithCacheCtx): Promise<BuiltBundle> {
  const fingerprint = await computeBundleFingerprint(config, ctx);
  // First 5 bytes (40 bits) of the fingerprint as a hex suffix —
  // ~1M-entry collision threshold, far beyond realistic project sizes.
  const fpHex = Buffer.from(fingerprint.buffer, fingerprint.byteOffset, FP_BYTES_IN_FILENAME).toString("hex");
  // `cacheFile` opt-in pins a stable filename (useful for CI artifacts;
  // switching configurations overwrites). Default: fingerprint suffix
  // so distinct configurations coexist on disk.
  const cachePath = join(ctx.cacheDir, config.cacheFile ?? `${config.name}.${fpHex}.fsh`);
  const bundleFile = join(ctx.cacheDir, `${config.name}.${fpHex}.${PRECOOK_INFIX}.mjs`);
  const bundleMapFile = bundleFile + ".map";
  // FileHashCache stores entries relative to `rootPath` and silently
  // drops files outside it — so `rootPath` must enclose every tracked
  // path. Typical layout (cacheDir under `node_modules/.vite/precooked/`)
  // collapses to projectRoot (cache stays project-relocation portable);
  // /tmp-based cacheDirs widen to the common ancestor.
  const { FileHashCache, findCommonRootPath } = await loadFastFsHash();
  const projectRoot = ctx.projectMarkers.projectRoot;
  const rootSeed = [cachePath, ...Object.values(config.entries), ...ctx.extraInputs];
  const rootPath = findCommonRootPath(rootSeed, projectRoot || undefined) || dirname(cachePath);

  // `files: null` reuses the stored list — the full transitive set is
  // only known after rolldown runs (we update `cache.files` post-build).
  const cache = new FileHashCache({ cachePath, rootPath, version: CACHE_VERSION, fingerprint, files: null });

  // try/finally over `using`: Node's type-stripping loader (which
  // loads our config) doesn't transform the `using` keyword.
  const session = await cache.open();
  try {
    if (!ctx.skipCacheCheck && session.status === "upToDate") {
      const cached = builtFromPayload(bundleFile, session.compressedPayloads, session.files);
      if (cached) {
        return cached;
      }
      // Fall through: corrupt payload, rebuild and overwrite.
    }

    // Combine the per-bundle extraInputs and the handle-level project
    // markers into one `watchExtras` array passed into buildBundle.
    // buildBundle folds them into `built.inputFiles` directly so we
    // never allocate a wrapper Set after the build — and `built` is
    // self-consistent for callers (the watcher reacts to the full set).
    const markerFiles = ctx.projectMarkers.files;
    const extras = ctx.extraInputs;
    let watchExtras: readonly string[] | null = null;
    if (extras.length + markerFiles.length > 0) {
      const merged = new Array<string>(extras.length + markerFiles.length);
      let n = 0;
      for (let i = 0, len = extras.length; i < len; ++i) {
        merged[n++] = extras[i] as string;
      }
      for (let i = 0, len = markerFiles.length; i < len; ++i) {
        merged[n++] = markerFiles[i] as string;
      }
      watchExtras = merged;
    }

    const built = await buildBundle(config, {
      file: bundleFile,
      globalConfigure: ctx.globalConfigure,
      handleTransitivePackages: ctx.handleTransitivePackages,
      emitSourceMap: ctx.emitSourceMap,
      readNearestPackageJson: ctx.readNearestPackageJson,
      watchExtras,
    });

    if (session.status !== "lockFailed") {
      try {
        // Cache.files: bundle artifacts (so partial CI restores
        // invalidate) plus the full watch set. `built.inputFiles`
        // already includes rolldown's inputs + watchExtras (see above).
        const inFiles = built.inputFiles;
        const all = new Array<string>(2 + inFiles.size);
        let n = 0;
        all[n++] = bundleFile;
        all[n++] = bundleMapFile;
        for (const f of inFiles) {
          all[n++] = f;
        }
        cache.files = all;
        await session.write(payloadFromBuilt(built));
      } catch {
        // Cache write failures must not break the build.
      }
    }
    return built;
  } finally {
    session[Symbol.dispose]();
  }
}
