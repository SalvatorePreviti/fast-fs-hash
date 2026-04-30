/**
 * Disk cache layer for precooked bundles.
 *
 * Each bundle gets a `.fsh` cache file (FileHashCache from fast-fs-hash)
 * keyed by:
 *
 *   - {@link CACHE_VERSION} — bumped when the on-disk cache shape
 *     changes; forces a full regeneration.
 *   - 16-byte fingerprint of the bundle's *configuration* (entries,
 *     subpaths, configurer source, transitivePackages, project markers,
 *     extraFingerprint, …) — see {@link computeBundleFingerprint}.
 *   - The full set of consumed source files (entries → transitive
 *     imports → bundle artifact + sibling map) — re-hashed cheaply via
 *     stat-skip on every open.
 *
 * On a cache hit we reconstruct the BuiltBundle from a tiny JSON
 * manifest stored inside the .fsh (per-specifier exports + input file
 * list). The bundle artifact + source map live on disk independently;
 * an `'upToDate'` status already proves they're intact (their hash
 * matched the recorded value). On a miss we run rolldown, write the
 * manifest, and persist.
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
import { loadFastFsHash, loadRolldown } from "./lazy-loaders.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { safeRealpath } from "./path-utils.ts";

/** Bumped when the on-disk cache shape changes; forces all caches to regenerate. */
export const CACHE_VERSION = 7;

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
 * Resolved auto-discovered project markers (root `package.json`,
 * nearest/root `tsconfig.json`) plus the user's `extraConfigFiles`,
 * with their content hashed once at handle scope and folded into every
 * bundle's fingerprint.
 */
export interface ProjectMarkers {
  /**
   * Project root directory — the natural anchor for storing relative
   * paths in the per-bundle FileHashCache. `.git`-based when available,
   * else the package.json directory, else `startPath`.
   */
  projectRoot: string;
  /** Absolute paths, in declaration order (auto markers first). */
  files: readonly string[];
  /**
   * Stable hex string mixed into every bundle's fingerprint. Empty
   * string when there are no markers to hash.
   */
  digest: string;
}

/**
 * Discover this consumer project's root directory + auto-tracked
 * config files (root `package.json` + nearest/root `tsconfig.json`).
 * Bounded by the enclosing `.git` so unrelated parent directories
 * don't pollute the result.
 *
 * `projectRoot` is the canonical anchor: `gitRoot` if present, else
 * the directory of `rootPackageJson`, else the start path. Used to
 * (a) anchor FileHashCache rootPaths so stored file paths are
 * project-relative — making the cache portable across project
 * relocations — and (b) make absolute-path entries in the bundle
 * fingerprint relative for the same reason.
 */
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
  for (let i = 0, autoLen = auto.length; i < autoLen; ++i) {
    const f = auto[i] as string;
    if (!seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }
  for (let i = 0, extrasLen = extras.length; i < extrasLen; ++i) {
    const f = extras[i] as string;
    if (!seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }
  if (files.length === 0) {
    return { projectRoot, files, digest: "" };
  }

  // Single FileHashCache for the marker set. Lives next to the per-bundle
  // caches; reused on every run so the stat-skip fast path applies. The
  // aggregate digest mixed into the bundle fingerprint is the xxhash of
  // every entry's per-file content hash, so identical content → identical
  // digest regardless of which bundle is being built.
  const { findCommonRootPath, FileHashCache, XxHash128Stream, hashToHex, toRelativePath } = await loadFastFsHash();
  const rootPath = findCommonRootPath(files) || startPath;
  const cache = new FileHashCache({
    cachePath: join(cacheDir, "__project_markers__.fsh"),
    rootPath,
    version: CACHE_VERSION,
    files,
  });
  const session = await cache.open();
  try {
    const entries = await session.resolve();
    const aggregator = new XxHash128Stream();
    const entryCount = entries.length;
    for (let i = 0; i < entryCount; i++) {
      const entry = entries.get(i);
      if (entry) {
        aggregator.addBuffer(entry.contentHash);
      }
    }
    const digest = aggregator.digest();
    if (session.wouldNeedWrite) {
      try {
        await session.write();
      } catch {
        // Cache write failures must not break the fingerprint path.
      }
    }
    const relPieces: string[] = new Array(files.length);
    for (let i = 0, fLen = files.length; i < fLen; ++i) {
      const f = files[i] as string;
      relPieces[i] = toRelativePath(startPath, f) ?? f;
    }
    return { projectRoot, files, digest: `${relPieces.join("|")}:${hashToHex(digest)}` };
  } finally {
    session[Symbol.dispose]();
  }
}

// ─── Fingerprint ────────────────────────────────────────────────────────

/**
 * Memoize `Function.prototype.toString()` per function identity. User
 * configurers and resolver callbacks can be multi-kilobyte closures,
 * and we call `.toString()` once per build × N bundles. Cache by ref
 * so a shared global configurer pays the toString cost once.
 */
const _fnToStringCache = new WeakMap<(...args: never[]) => unknown, string>();
function fnToString(fn: ((...args: never[]) => unknown) | undefined): string | null {
  if (!fn) {
    return null;
  }
  let s = _fnToStringCache.get(fn);
  if (s === undefined) {
    s = fn.toString();
    _fnToStringCache.set(fn, s);
  }
  return s;
}

/**
 * Stable encoding for {@link TransitivePackagesOption} so a change invalidates
 * the cache. Static strings encode as themselves; callbacks encode via
 * `.toString()` — won't catch closure-captured state, but the user can
 * use `extraFingerprint` for that.
 */
function encodeTransitivePackages(value: TransitivePackagesOption | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value === "function") {
    return `fn:${fnToString(value as (...args: never[]) => unknown) ?? ""}`;
  }
  return value;
}

/**
 * Stable encoding for {@link ExtraFingerprint}. Strings stay strings, arrays
 * keep their order, records get sorted-key encoding so JS object insertion
 * order doesn't affect the cache key.
 */
function encodeExtraFingerprint(value: ExtraFingerprint | undefined): string | string[] | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return [...value];
  }
  const obj = value as Record<string, string>;
  const keys = Object.keys(obj).sort();
  const out: string[] = new Array(keys.length);
  for (let i = 0, len = keys.length; i < len; ++i) {
    const k = keys[i] as string;
    out[i] = `${k}=${obj[k]}`;
  }
  return out;
}

/**
 * Compute the 16-byte fingerprint that identifies a bundle's
 * *configuration* (vs. its source files, which FileHashCache tracks
 * separately). Different subpaths/cacheKey/configurer values produce
 * different fingerprints; the FileHashCache rejects stale entries
 * cheaply on open() before doing any file work.
 */
async function computeBundleFingerprint(config: PrecookedBundleConfig, ctx: ResolveWithCacheCtx): Promise<Uint8Array> {
  const [{ digestString, toRelativePath }, { VERSION: ROLLDOWN_VERSION }] = await Promise.all([
    loadFastFsHash(),
    loadRolldown(),
  ]);
  // Project-relative storage so the fingerprint survives project
  // relocations. Paths outside the project root fall back to absolute
  // (rare; degenerate but stable within one machine). We can't use
  // `normalizeFilePaths` here — it silently drops outside-root paths,
  // which would let an extraInputs change escape the fingerprint.
  const projectRoot = ctx.projectMarkers.projectRoot;
  const relPath = (p: string): string => toRelativePath(projectRoot, p) ?? p;
  const entries = config.entries;
  const entryKeys = Object.keys(entries).sort();
  const portableEntries: Array<[string, string]> = new Array(entryKeys.length);
  for (let i = 0, len = entryKeys.length; i < len; ++i) {
    const k = entryKeys[i] as string;
    portableEntries[i] = [k, relPath(entries[k] as string)];
  }
  const portableExtraInputs = new Array<string>(ctx.extraInputs.length);
  for (let i = 0, len = ctx.extraInputs.length; i < len; ++i) {
    portableExtraInputs[i] = relPath(ctx.extraInputs[i] as string);
  }
  portableExtraInputs.sort();
  const digest = digestString(
    JSON.stringify({
      // Automatic environment fingerprint. Keep tight: only values
      // that genuinely change bundle output belong here.
      env: {
        NODE_ENV: process.env.NODE_ENV ?? "",
        platform: process.platform,
        arch: process.arch,
        nodeMajor: process.versions.node.split(".")[0] ?? "",
        rolldownVersion: ROLLDOWN_VERSION,
      },
      name: config.name,
      entries: portableEntries,
      extraInputs: portableExtraInputs,
      subpaths: config.subpaths ?? false,
      preservePaths: config.preservePaths !== false,
      cacheKey: config.cacheKey ?? null,
      configurer: fnToString(config.rolldown as ((...args: never[]) => unknown) | undefined),
      globalConfigurer: fnToString(ctx.globalConfigure as ((...args: never[]) => unknown) | undefined),
      // transitivePackages affects what's bundled inline vs left external,
      // so the resulting bundle output is different. Functions encode
      // via `.toString()` so semantically-distinct callbacks invalidate.
      transitivePackages: encodeTransitivePackages(config.transitivePackages),
      handleTransitivePackages: encodeTransitivePackages(ctx.handleTransitivePackages),
      // Consumer's project markers (root package.json + tsconfig +
      // handle-level extraConfigFiles). Hashed once at handle scope.
      projectMarkers: ctx.projectMarkers.digest,
      // User-extensible. Handle-level applies first; per-bundle
      // composes on top so a bundle can override the handle-wide value.
      extraFingerprint: [
        encodeExtraFingerprint(ctx.globalExtraFingerprint),
        encodeExtraFingerprint(config.extraFingerprint),
      ],
    })
  );
  return digest.subarray(0, 16);
}

// ─── Manifest payload ────────────────────────────────────────────────────

/**
 * Shape of the small JSON metadata blob stored in the `.fsh` cache.
 *
 * The bundle's code + source map live on disk as the
 * `<bundle>.<fp>.precook.mjs` and `<bundle>.<fp>.precook.mjs.map` files
 * written by rolldown — they don't appear here. Only the per-specifier
 * exports table (small) and the input-files list (used by the watcher
 * after a cache hit so we don't have to rebuild just to learn what
 * to watch).
 */
interface CacheManifestMeta {
  name: string;
  subpaths: Record<
    string,
    {
      exports: ReadonlyArray<{ name: string; slot: string }>;
      entryIndex: number;
      hasDefault: boolean;
      wildcards: boolean;
    }
  >;
  inputFiles: readonly string[];
}

/**
 * Encode a built bundle's metadata into FileHashCache write options.
 *
 * The bundle's code and source map live on disk as `<file>` and
 * `<file>.map` — written by rolldown's `bundle.write()`. The `.fsh`
 * cache only carries the small JSON metadata so on a cache hit we
 * can reconstruct the BuiltBundle without re-running rolldown.
 *
 * Layout:
 *   - compressedPayloads[0]: small JSON metadata
 */
function payloadFromBuilt(built: BuiltBundle): { compressedPayloads: Buffer[] } {
  const subpaths: CacheManifestMeta["subpaths"] = {};
  for (const specifier of built.subpaths.keys()) {
    const info = built.subpaths.get(specifier) as SubpathInfo;
    subpaths[specifier] = {
      exports: info.exports,
      entryIndex: info.entryIndex,
      hasDefault: info.hasDefault,
      wildcards: info.wildcards,
    };
  }
  const meta: CacheManifestMeta = {
    name: built.name,
    subpaths,
    inputFiles: [...built.inputFiles],
  };
  const metaBuf = Buffer.from(JSON.stringify(meta), "utf8");
  return { compressedPayloads: [metaBuf] };
}

/**
 * Reconstruct a BuiltBundle from a cache hit's session data, or `undefined`
 * if the payload is corrupt or doesn't match the expected layout.
 */
function builtFromPayload(file: string, compressedPayloads: readonly Buffer[]): BuiltBundle | undefined {
  if (compressedPayloads.length !== 1) {
    return undefined;
  }
  const metaBuf = compressedPayloads[0];
  if (!metaBuf) {
    return undefined;
  }

  let meta: CacheManifestMeta;
  try {
    meta = JSON.parse(metaBuf.toString("utf8")) as CacheManifestMeta;
  } catch {
    return undefined;
  }

  const subpaths = new Map<string, SubpathInfo>();
  const subpathsObj = meta.subpaths ?? {};
  const specifiers = Object.keys(subpathsObj);
  for (let i = 0, len = specifiers.length; i < len; ++i) {
    const specifier = specifiers[i] as string;
    const info = subpathsObj[specifier] as CacheManifestMeta["subpaths"][string];
    subpaths.set(specifier, {
      exports: info.exports ?? [],
      entryIndex: typeof info.entryIndex === "number" ? info.entryIndex : 0,
      hasDefault: !!info.hasDefault,
      wildcards: !!info.wildcards,
    });
  }

  return {
    name: meta.name,
    file,
    subpaths,
    inputFiles: new Set(meta.inputFiles ?? []),
  };
}

// ─── resolveWithCache ────────────────────────────────────────────────────

export interface ResolveWithCacheCtx {
  cacheDir: string;
  /**
   * When true, skip the FileHashCache hit-check entirely and always
   * rebuild + overwrite the on-disk `.mjs`/`.map`. Used for the
   * `cache: false` per-bundle setting. The bundle file is still
   * written deterministically at `<cacheDir>/<name>.<fp>.mjs` so
   * concurrent processes converge on the same artifact.
   */
  skipCacheCheck: boolean;
  globalConfigure: RolldownConfigure | undefined;
  globalExtraFingerprint: ExtraFingerprint | undefined;
  /** Handle-level transitive-packages default; per-bundle wins when set. */
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /** Per-bundle extraInputFiles, already resolved to absolute paths. */
  extraInputs: readonly string[];
  /** Handle-level project markers, already hashed and resolved. */
  projectMarkers: ProjectMarkers;
}

/**
 * Try to satisfy a bundle from the FileHashCache; fall back to building.
 *
 * Cache hit conditions checked cheaply on `cache.open()`:
 *   - {@link CACHE_VERSION} matches.
 *   - 16-byte fingerprint (config digest) matches.
 *   - Every tracked input file (entries, package.json files, the bundle
 *     `.mjs` + `.mjs.map` artifacts) still hashes to its recorded value.
 *
 * On a hit we reconstruct the BuiltBundle from the small manifest blob
 * (subpaths + inputFiles); the bundle artifact is already on disk and
 * was hash-verified by the cache itself. On a miss we build, write the
 * manifest, and return.
 */
export async function resolveWithCache(config: PrecookedBundleConfig, ctx: ResolveWithCacheCtx): Promise<BuiltBundle> {
  const fingerprint = await computeBundleFingerprint(config, ctx);
  // Use the first 5 bytes (10 hex chars) of the 128-bit fingerprint for
  // the filename suffix. 40-bit collision threshold is ~1M fingerprints —
  // far beyond what any project accumulates. Shorter filenames are
  // easier to grep and recognize in error messages.
  const fpHex = Buffer.from(fingerprint.buffer, fingerprint.byteOffset, 5).toString("hex");
  // Naming:
  //   `<bundle>.<fp10>.fsh`             — FileHashCache lock + metadata.
  //   `<bundle>.<fp10>.precook.mjs`     — bundle artifact (workers import).
  //   `<bundle>.<fp10>.precook.mjs.map` — sibling source map.
  // The `.precook.` infix lets the plugin's `config` hook push a tight
  // `server.deps.external` regex matching just OUR bundles in cacheDir.
  // Default: encode the fingerprint into the filename so distinct
  // configurations (e.g. NODE_ENV=development vs production) coexist on
  // disk. Opt-in `cacheFile` pins a fixed filename — useful for CI
  // artifacts; switching configurations overwrites.
  const filename = config.cacheFile ?? `${config.name}.${fpHex}.fsh`;
  const cachePath = join(ctx.cacheDir, filename);
  const bundleFile = join(ctx.cacheDir, `${config.name}.${fpHex}.${PRECOOK_INFIX}.mjs`);
  const bundleMapFile = `${bundleFile}.map`;
  // fast-fs-hash stores entries RELATIVE to `rootPath` and SILENTLY
  // DROPS files outside it. The anchor must therefore enclose the
  // cacheDir AND every input rolldown might pull in. Typical layout
  // (cacheDir under `node_modules/.vite/precooked/`) collapses to
  // `projectRoot`, keeping the .fsh portable across project relocations.
  // /tmp-based cacheDirs widen to the common ancestor — relocation
  // portability is impossible there anyway. Seeding with `cachePath` +
  // entry sources covers the up-front knowns; transitive `node_modules/
  // ...` paths are enclosed by `projectRoot` by construction.
  const { FileHashCache, findCommonRootPath } = await loadFastFsHash();
  const projectRoot = ctx.projectMarkers.projectRoot;
  const rootSeed: string[] = [cachePath, ...Object.values(config.entries), ...ctx.extraInputs];
  const rootPath = findCommonRootPath(rootSeed, projectRoot || undefined) || dirname(cachePath);

  // `files: null` reuses the list stored in the existing .fsh on disk;
  // the full transitive set is only known after rolldown runs. First
  // run: stored list is empty, so `status` is `'missing'` — we build
  // and persist. Later runs: stored list is re-hashed; `'upToDate'`
  // means every file still matches.
  const cache = new FileHashCache({
    cachePath,
    rootPath,
    version: CACHE_VERSION,
    fingerprint,
    files: null,
  });

  // try/finally over `using`: Node's type-stripping loader (which
  // loads our config) doesn't transform the `using` keyword.
  const session = await cache.open();
  try {
    // `'upToDate'` already proves the .mjs/.map are intact (their hash
    // matches what we wrote last time) — no existsSync needed.
    // `skipCacheCheck` (set when `cache: false`) forces a rebuild.
    if (!ctx.skipCacheCheck && session.status === "upToDate") {
      const cached = builtFromPayload(bundleFile, session.compressedPayloads);
      if (cached) {
        return cached;
      }
      // Corrupt or unexpected metadata shape: fall through and rebuild.
    }

    const built = await buildBundle(config, {
      file: bundleFile,
      globalConfigure: ctx.globalConfigure,
      handleTransitivePackages: ctx.handleTransitivePackages,
    });

    if (session.status !== "lockFailed") {
      try {
        // Track the artifacts (so a partial CI restore or manual
        // delete invalidates) plus rolldown's full input set plus
        // per-bundle extraInputs. FileHashCache dedupes/normalizes
        // against rootPath inside `session.write()`.
        const inFiles = built.inputFiles;
        const extras = ctx.extraInputs;
        const out = new Array<string>(2 + inFiles.size + extras.length);
        let n = 0;
        out[n++] = bundleFile;
        out[n++] = bundleMapFile;
        for (const f of inFiles) {
          out[n++] = f;
        }
        for (let i = 0, len = extras.length; i < len; ++i) {
          out[n++] = extras[i] as string;
        }
        cache.files = out;
        await session.write(payloadFromBuilt(built));
      } catch {
        // Cache write failures must not break the build. The .mjs/.map
        // are already on disk; the next run rebuilds.
      }
    }

    return built;
  } finally {
    session[Symbol.dispose]();
  }
}
