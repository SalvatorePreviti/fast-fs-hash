import { dirname, join } from "node:path";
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
import { loadFastFsHash } from "./lazy-loaders.ts";
import type { SubpathExport, SubpathInfo } from "./merge-plugin.ts";
import { SLOT_PREFIX } from "./merge-plugin.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import type { ProjectMarkers } from "./project-markers.ts";

/** Bumped when any on-disk cache shape changes. */
export const CACHE_VERSION = 0;

/** Bytes of fingerprint embedded in the artifact filename suffix. */
const FP_BYTES_IN_FILENAME = 5;

/** Hex chars in the artifact filename's fingerprint portion. */
export const FP_HEX_LENGTH = FP_BYTES_IN_FILENAME * 2;

/** Filename infix: `<name>.<fp10>.precook.mjs`. */
export const PRECOOK_INFIX = "precook";

/**
 * Packed positional JSON: `[[specifier, entryIndex, flags, names[]], …]`.
 * `flags` bit 0 = hasDefault, bit 1 = wildcards. Slots are recomputed
 * deterministically on read — same scheme as `classifyEntryExports`.
 */
type PackedSubpath = [specifier: string, entryIndex: number, flags: number, names: string[]];
type PackedManifest = PackedSubpath[];

const FLAG_DEFAULT = 1;
const FLAG_WILDCARDS = 2;

function payloadFromBuilt(built: BuiltBundle): { compressedPayloads: Buffer[] } {
  const packed: PackedManifest = new Array(built.subpaths.size);
  let i = 0;
  built.subpaths.forEach((info, specifier) => {
    const exports = info.exports;
    const eLen = exports.length;
    const names = new Array<string>(eLen);
    for (let k = 0; k < eLen; ++k) {
      names[k] = exports[k].name;
    }
    const flags = (info.hasDefault ? FLAG_DEFAULT : 0) | (info.wildcards ? FLAG_WILDCARDS : 0);
    packed[i++] = [specifier, info.entryIndex, flags, names];
  });
  return { compressedPayloads: [Buffer.from(JSON.stringify(packed), "utf8")] };
}

/**
 * Reconstruct a BuiltBundle from the cache hit payload + session file
 * list. Returns `undefined` on corrupt JSON (cache-version mismatches
 * are filtered upstream by FileHashCache).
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
  let packed: PackedManifest;
  try {
    packed = JSON.parse(metaBuf.toString("utf8")) as PackedManifest;
  } catch {
    return undefined;
  }
  const subpaths = new Map<string, SubpathInfo>();
  for (let i = 0, len = packed.length; i < len; ++i) {
    const [specifier, entryIndex, flags, names] = packed[i] as PackedSubpath;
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
    subpaths.set(specifier, {
      exports,
      entryIndex,
      hasDefault: (flags & FLAG_DEFAULT) !== 0,
      wildcards: (flags & FLAG_WILDCARDS) !== 0,
    });
  }
  // `sessionFiles` is the union of bundle artifacts (so partial CI restores
  // invalidate) and the watch input set. The watcher only wants the latter,
  // so drop the two artifact paths.
  const mapFile = file + ".map";
  const inputFiles = new Set<string>();
  for (let i = 0, len = sessionFiles.length; i < len; ++i) {
    const f = sessionFiles[i] as string;
    if (f !== file && f !== mapFile) {
      inputFiles.add(f);
    }
  }
  return { name, file, subpaths, inputFiles, fromCache: true };
}

export interface ResolveWithCacheCtx {
  cacheDir: string;
  /** Skip the hit-check and always rebuild (filename is still fingerprinted). */
  skipCacheCheck: boolean;
  globalConfigure: RolldownConfigure | undefined;
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /** Normalized source-map config (mode + disk-emission knobs). */
  sourceMaps: ResolvedSourceMaps;
  /** Per-bundle extraInputFiles, already realpath-resolved. */
  extraInputs: readonly string[];
  projectMarkers: ProjectMarkers;
  /** Precomputed handle-level fingerprint prefix (see fingerprint.ts). */
  contextDigest: string;
  /** Per-build memoizing package.json reader (lifetime = one build). */
  readNearestPackageJson: ReadNearestPackageJson;
}

/**
 * Try to satisfy a bundle from disk; fall back to building. Hit
 * conditions are validated by FileHashCache.open: version matches,
 * fingerprint matches, every tracked input still hashes to its
 * recorded value.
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
  const { name, cacheFile, entries } = config;

  const fingerprint = await computeBundleFingerprint(config, ctx);
  const fpHex = Buffer.from(fingerprint.buffer, fingerprint.byteOffset, FP_BYTES_IN_FILENAME).toString("hex");
  // `cacheFile` opt-in pins a stable filename; default is fingerprint-
  // suffixed so distinct configurations coexist on disk.
  const cachePath = join(cacheDir, cacheFile ?? `${name}.${fpHex}.fsh`);
  const bundleFile = join(cacheDir, `${name}.${fpHex}.${PRECOOK_INFIX}.mjs`);
  // FileHashCache silently drops files outside `rootPath` — pick the
  // narrowest enclosing path: typically the project root, widened to
  // the common ancestor if any input lives outside (e.g. `/tmp` cacheDirs).
  const { FileHashCache, findCommonRootPath } = await loadFastFsHash();
  const projectRoot = projectMarkers.projectRoot;
  const rootSeed = [cachePath, ...Object.values(entries), ...extraInputs];
  const rootPath = findCommonRootPath(rootSeed, projectRoot || undefined) || dirname(cachePath);

  // `files: null` reuses the stored list; we update post-build.
  const cache = new FileHashCache({ cachePath, rootPath, version: CACHE_VERSION, fingerprint, files: null });

  // Plain try/finally because Node's type-stripping loader doesn't
  // transform `using`.
  const session = await cache.open();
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
      readNearestPackageJson,
      watchExtras,
    });

    // Only write the .fsh manifest when caching is enabled — `cache: false`
    // disables the hit-check on read, so writing a fingerprint nobody will
    // read is pure I/O waste. The .mjs / .mjs.map artifacts are written
    // unconditionally by `buildBundle` (workers `import()` them directly).
    if (!skipCacheCheck && session.status !== "lockFailed") {
      try {
        // Track bundle artifacts (so a hit re-verifies the .mjs / .map
        // haven't been deleted or modified externally) plus the full
        // watch set already accumulated in `built.inputFiles`. Only
        // track the .map when sourcemaps were emitted — otherwise the
        // file doesn't exist and every subsequent open would miss.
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
      } catch {
        // Cache write failures must not break the build.
      }
    }
    return built;
  } finally {
    session[Symbol.dispose]();
  }
}
