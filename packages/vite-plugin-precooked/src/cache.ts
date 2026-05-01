/**
 * Disk cache for precooked bundles. One `.fsh` (FileHashCache) per
 * bundle, keyed by `(CACHE_VERSION, fingerprint, files…)`. On a hit
 * we reconstruct BuiltBundle from a JSON manifest stored in the
 * payload; the .mjs/.map artifacts live on disk and were
 * hash-verified by the cache itself. On a miss we run rolldown,
 * persist the manifest + new file list.
 */

import { dirname, join, resolve as resolvePath } from "node:path";
import { buildBundle } from "./build-bundle.ts";
import type {
  BuiltBundle,
  ExtraFingerprint,
  PrecookedBundleConfig,
  RolldownConfigure,
  TransitivePackagesOption,
} from "./index.ts";
import { loadFastFsHash } from "./lazy-loaders.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { safeRealpath } from "./path-utils.ts";

/** Bumped when the on-disk cache shape changes; forces all caches to regenerate. */
export const CACHE_VERSION = 9;

/** Distinctive infix on every bundle artifact: `<name>.<fp10>.precook.mjs`. */
export const PRECOOK_INFIX = "precook";

/**
 * Regex tail matching the `.<fp10>.precook.mjs` portion of a bundle
 * artifact filename. Combined with the realpath'd cacheDir prefix
 * into the externalize regex.
 */
export const PRECOOK_BUNDLE_FILE_RE_TAIL = `\\.[0-9a-f]{10}\\.${PRECOOK_INFIX}\\.mjs$`;

/**
 * Static-list-or-thunk supplier of file paths. Used by `extraConfigFiles`
 * (handle-level) and `extraInputFiles` (per-bundle).
 */
export type FilesSupplier = readonly string[] | (() => readonly string[] | Promise<readonly string[]>);

// ─── Project markers ─────────────────────────────────────────────────────

/**
 * Auto-discovered project markers (root `package.json` + nearest/root
 * `tsconfig.json`) plus the user's `extraConfigFiles`. Hashed once at
 * handle scope and folded into every bundle's fingerprint. `projectRoot`
 * is the canonical anchor (`gitRoot` if present, else the package.json
 * directory) used to make stored file paths project-relative, so the
 * .fsh survives project relocations.
 */
export interface ProjectMarkers {
  projectRoot: string;
  files: readonly string[];
  /** Hex string mixed into every bundle's fingerprint. Empty when no markers. */
  digest: string;
}

async function discoverProjectMarkers(startPath: string): Promise<{ projectRoot: string; markers: string[] }> {
  const { findProjectRootSync } = await loadFastFsHash();
  const project = findProjectRootSync(startPath);
  const projectRoot = project.gitRoot ?? (project.rootPackageJson ? dirname(project.rootPackageJson) : startPath);
  const markers: string[] = [];
  if (project.rootPackageJson) {
    markers.push(project.rootPackageJson);
  }
  if (project.nearestTsconfigJson) {
    markers.push(project.nearestTsconfigJson);
  }
  if (project.rootTsconfigJson && project.rootTsconfigJson !== project.nearestTsconfigJson) {
    markers.push(project.rootTsconfigJson);
  }
  return { projectRoot, markers };
}

/** Resolve a {@link FilesSupplier} to a concrete absolute-path array, realpath-normalized. */
export async function resolveFilesSupplier(supplier: FilesSupplier | undefined, startPath: string): Promise<string[]> {
  if (!supplier) {
    return [];
  }
  const list = typeof supplier === "function" ? await supplier() : supplier;
  const out: string[] = new Array(list.length);
  for (let i = 0, len = list.length; i < len; ++i) {
    out[i] = safeRealpath(resolvePath(startPath, list[i] as string));
  }
  return out;
}

export async function resolveProjectMarkers(
  startPath: string,
  cacheDir: string,
  extraConfigFiles: FilesSupplier | undefined
): Promise<ProjectMarkers> {
  const [{ projectRoot, markers: auto }, extras] = await Promise.all([
    discoverProjectMarkers(startPath),
    resolveFilesSupplier(extraConfigFiles, startPath),
  ]);
  const seen = new Set<string>();
  const files: string[] = [];
  for (const f of auto) {
    if (!seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }
  for (const f of extras) {
    if (!seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }
  if (files.length === 0) {
    return { projectRoot, files, digest: "" };
  }

  // One FileHashCache for the whole marker set, reused across every
  // bundle in the handle. The stat-skip fast path makes the second
  // and later bundles' fingerprint computation effectively free.
  const { findCommonRootPath, FileHashCache, XxHash128Stream, hashToHex, toRelativePath } = await loadFastFsHash();
  const cache = new FileHashCache({
    cachePath: join(cacheDir, "__project_markers__.fsh"),
    rootPath: findCommonRootPath(files) || startPath,
    version: CACHE_VERSION,
    files,
  });
  const session = await cache.open();
  try {
    const entries = await session.resolve();
    const agg = new XxHash128Stream();
    for (let i = 0, len = entries.length; i < len; ++i) {
      const entry = entries.get(i);
      if (entry) {
        agg.addBuffer(entry.contentHash);
      }
    }
    if (session.wouldNeedWrite) {
      try {
        await session.write();
      } catch {
        // Cache write failures must not break the fingerprint path.
      }
    }
    // Project-relative paths join the digest so renaming a marker
    // (without changing content) still invalidates.
    let relList = "";
    for (let i = 0, len = files.length; i < len; ++i) {
      if (i > 0) {
        relList += "|";
      }
      relList += toRelativePath(startPath, files[i] as string) ?? files[i];
    }
    return { projectRoot, files, digest: relList + ":" + hashToHex(agg.digest()) };
  } finally {
    session[Symbol.dispose]();
  }
}

// ─── Fingerprint ────────────────────────────────────────────────────────

/** Stable encode for `transitivePackages` — functions via `.toString()`. */
function encodeTransitive(v: TransitivePackagesOption | undefined): string | null {
  return typeof v === "function" ? "fn:" + v.toString() : (v ?? null);
}

/** Stable encode for `extraFingerprint` — records get sorted-key form. */
function encodeExtra(v: ExtraFingerprint | undefined): unknown {
  if (v === undefined || typeof v === "string" || Array.isArray(v)) {
    return v ?? null;
  }
  const obj = v as Record<string, string>;
  const keys = Object.keys(obj).sort();
  const out = new Array<string>(keys.length);
  for (let i = 0, len = keys.length; i < len; ++i) {
    const k = keys[i] as string;
    out[i] = k + "=" + obj[k];
  }
  return out;
}

/** Inputs that contribute to the handle-level fingerprint prefix. */
export interface ContextDigestInput {
  globalConfigure: RolldownConfigure | undefined;
  globalExtraFingerprint: ExtraFingerprint | undefined;
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /** Already hashed at handle scope. */
  projectMarkers: ProjectMarkers;
}

/**
 * Precompute the JSON-serialized *handle-level* fingerprint prefix.
 *
 * Architectural note on what's NOT here: we deliberately don't include
 * `process.platform`, `process.arch`, the Node major version, or the
 * rolldown package version. The cache lives at
 * `node_modules/.vite/precooked/`; `node_modules` itself is platform-
 * and arch-specific (npm install rebuilds native addons per OS), and
 * `package.json` + `package-lock.json` (already in project markers)
 * pin the rolldown version and Node engine. Adding the env-derived
 * values would only catch cases where someone moves a populated
 * `node_modules` between OSes — a workflow that's already broken for
 * other reasons (sharp, swc, esbuild native addons, …).
 *
 * `NODE_ENV` IS here because it's the one input that flips at the
 * shell prompt (`NODE_ENV=production npm test` vs `npm test`) without
 * touching any file on disk. That's the only env-derived bit that
 * could let two distinct bundles share a cache key.
 *
 * Concatenated with each bundle's own JSON before hashing. For an
 * N-bundle handle this saves (N-1)× the JSON.stringify of the constant
 * block — the dominant cost in fingerprint computation. Synthetic
 * bench: 5-bundle handle, ~18× faster than re-stringifying the full
 * object per bundle.
 *
 * Returned as a string ready to prepend; one `digestString(prefix +
 * bundleJson)` is faster than constructing a streaming hasher (the
 * JS-side wrapper dominates for the small input sizes we have).
 */
export function computeContextDigest(input: ContextDigestInput): string {
  return JSON.stringify({
    NODE_ENV: process.env.NODE_ENV ?? "",
    globalConfigurer: input.globalConfigure?.toString() ?? null,
    globalExtraFingerprint: encodeExtra(input.globalExtraFingerprint),
    handleTransitivePackages: encodeTransitive(input.handleTransitivePackages),
    projectMarkers: input.projectMarkers.digest,
  });
}

/**
 * 16-byte fingerprint identifying a bundle's *configuration* (entries,
 * subpaths, configurer source, transitivePackages, extraFingerprint).
 * Source files are tracked separately by FileHashCache; the fingerprint
 * changes only when something that affects build output changes.
 *
 * Hot path: called once per bundle per process. Handle-level inputs
 * are precomputed into `ctx.contextDigest` (a JSON string prefix);
 * we only stringify the per-bundle fields and concat.
 *
 * Paths are stored project-relative so the fingerprint survives
 * project relocations. We DO NOT use `normalizeFilePaths` here — it
 * silently drops outside-root paths, which would let extraInputs
 * changes escape the fingerprint.
 */
async function computeBundleFingerprint(config: PrecookedBundleConfig, ctx: ResolveWithCacheCtx): Promise<Uint8Array> {
  const { digestString, toRelativePath } = await loadFastFsHash();
  const root = ctx.projectMarkers.projectRoot;
  const rel = (p: string): string => toRelativePath(root, p) ?? p;

  const entries = config.entries;
  const entryKeys = Object.keys(entries).sort();
  const portableEntries = new Array<[string, string]>(entryKeys.length);
  for (let i = 0, len = entryKeys.length; i < len; ++i) {
    const k = entryKeys[i] as string;
    portableEntries[i] = [k, rel(entries[k] as string)];
  }
  const portableExtraInputs = new Array<string>(ctx.extraInputs.length);
  for (let i = 0, len = ctx.extraInputs.length; i < len; ++i) {
    portableExtraInputs[i] = rel(ctx.extraInputs[i] as string);
  }
  portableExtraInputs.sort();

  const perBundleJson = JSON.stringify({
    name: config.name,
    entries: portableEntries,
    extraInputs: portableExtraInputs,
    subpaths: config.subpaths ?? false,
    preservePaths: config.preservePaths !== false,
    cacheKey: config.cacheKey ?? null,
    configurer: config.rolldown?.toString() ?? null,
    transitivePackages: encodeTransitive(config.transitivePackages),
    extraFingerprint: encodeExtra(config.extraFingerprint),
  });

  return digestString(ctx.contextDigest + perBundleJson);
}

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
 * `session.files` exposes the same list zero-copy. Storing it twice
 * was ~20 % of the payload bytes.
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
      const e = exports[k] as { name: string; slot: string };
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
    const exports = new Array<{ name: string; slot: string }>(flatLen >>> 1);
    let e = 0;
    for (let f = 0; f < flatLen; f += 2) {
      exports[e++] = { name: flat[f] as string, slot: flat[f + 1] as string };
    }
    subpaths.set(specifier, {
      exports,
      entryIndex,
      hasDefault: (flags & FLAG_DEFAULT) !== 0,
      wildcards: (flags & FLAG_WILDCARDS) !== 0,
    });
  }
  return { name, file, subpaths, inputFiles: new Set(sessionFiles) };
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
  /** Per-bundle extraInputFiles, already realpath-resolved. */
  extraInputs: readonly string[];
  /** Handle-level project markers — used for projectRoot anchoring. */
  projectMarkers: ProjectMarkers;
  /**
   * Precomputed JSON-serialized prefix of all handle-level fingerprint
   * inputs (env, project markers, global configurer source, global
   * extraFingerprint, handle-level transitivePackages). Computed once
   * per handle by {@link computeContextDigest} and concatenated with
   * each bundle's own JSON before hashing.
   */
  contextDigest: string;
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
  const fpHex = Buffer.from(fingerprint.buffer, fingerprint.byteOffset, 5).toString("hex");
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

    const built = await buildBundle(config, {
      file: bundleFile,
      globalConfigure: ctx.globalConfigure,
      handleTransitivePackages: ctx.handleTransitivePackages,
    });

    if (session.status !== "lockFailed") {
      try {
        // Track the artifacts (so a partial CI restore invalidates),
        // rolldown's full input set, and per-bundle extraInputs.
        const inFiles = built.inputFiles;
        const extras = ctx.extraInputs;
        const all = new Array<string>(2 + inFiles.size + extras.length);
        let n = 0;
        all[n++] = bundleFile;
        all[n++] = bundleMapFile;
        for (const f of inFiles) {
          all[n++] = f;
        }
        for (let i = 0, len = extras.length; i < len; ++i) {
          all[n++] = extras[i] as string;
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
