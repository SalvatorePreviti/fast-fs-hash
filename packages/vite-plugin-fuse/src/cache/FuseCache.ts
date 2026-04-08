import { FileHashCache, XxHash128Stream } from "fast-fs-hash";
import { version as VITE_VERSION } from "vite";
import { version as PACKAGE_VERSION } from "../../package.json";
import type { FusedPackage } from "../core/FusedPackage";
import type { ViteFuse } from "../core/ViteFuse";
import { eventTypes } from "../events";
import type { BuildPackageOptions, LoadBundleResult } from "../types";
import { collectConfigFiles } from "../utils/fs-utils";
import { computeGlobContentHash } from "../utils/glob-hash";
import type { CacheSubpathEntry } from "./cache-helpers";

/** Combined version string for fingerprint hashing: `"packageVersion:viteVersion"`. */
const VERSION_KEY = `${PACKAGE_VERSION}:${VITE_VERSION}`;

/** Flag bits stored in payloadValue2. */
const FLAG_PAYLOAD_EXTERNAL = 1;
const FLAG_MAP_IS_OBJECT = 2;

/**
 * All data read from a cache hit.
 *
 * Payload value slots:
 *   payloadValue0  — bundleSize (uncompressed code byte length)
 *   payloadValue1  — moduleCount
 *   payloadValue2  — flags: bit 0 = payloadExternal, bit 1 = mapIsObject
 *
 * Payload data slots (each a raw buffer, no custom header):
 *   payloadData[0] — raw UTF-8 bundle code  (empty = no code / external)
 *   payloadData[1] — raw UTF-8 sourcemap    (empty = no sourcemap)
 *   payloadData[2] — raw UTF-8 subpaths JSON (empty = no subpath exports)
 */
export interface FuseFileContents {
  /** Pre-built load result, or `null` when payload is external. */
  loadResult: LoadBundleResult | null;
  /** Subpath export entries, or `null` when there are no subpath exports. */
  subpaths: CacheSubpathEntry[] | null;
  /** Uncompressed code byte length. */
  bundleSize: number;
  /** Number of source modules in the bundle. */
  moduleCount: number;
  /** Whether the code lives on disk rather than embedded in the cache. */
  payloadExternal: boolean;
}

/**
 * Manages disk caching of fused output bundles using {@link FileHashCache}.
 *
 * Each package gets one long-lived {@link FileHashCache} instance created on
 * first use and reused for subsequent opens. The cache uses a 16-byte
 * xxHash3-128 fingerprint (config hash) for fast invalidation: any version
 * upgrade, configuration change, or glob-file edit produces a different
 * fingerprint → `'stale'` status → cache miss before any payload is touched.
 *
 * The core method is {@link run}, which opens a single session and handles all
 * three outcomes within the same OS-level lock:
 * - `'upToDate'`   — return cached payload; close session; no build.
 * - `'statsDirty'` — return cached payload; write to refresh stats; no build.
 * - anything else  — keep session open; run build callback; write new payload.
 *
 * This class is only instantiated when caching is enabled.
 */
export class FuseCache {
  /** Back-reference to the owning ViteFuse instance. */
  public readonly owner: ViteFuse;

  /** Resolved glob hash bytes — `null` until the first computation completes. */
  private _invalidationGlobsHash: Buffer | null = null;

  /** In-flight promise for the glob hash computation — acts as a lock. */
  private _invalidationGlobsPromise: Promise<Buffer> | null = null;

  /** Per-package FileHashCache instances, keyed by cacheFile path. */
  private readonly _caches: Map<string, FileHashCache> = new Map();

  public constructor(owner: ViteFuse) {
    this.owner = owner;
  }

  /**
   * Opens the cache and runs the full read-or-build cycle under a single lock.
   *
   * - `'upToDate'`   → decode and return cached payload; no build.
   * - `'statsDirty'` → decode payload; write to refresh stat metadata; no build.
   * - anything else  → call `buildFn` to produce new bundle data; write payload.
   *
   * Returns the cached {@link FuseFileContents} on a hit, or `null` on a miss
   * (build path) or unrecoverable error. On a miss, `pkg.bundleResult` and
   * `pkg.subpathInfo` are already populated by `buildFn` — no further action needed.
   *
   * @param pkg      The package being built/loaded.
   * @param options  Build options (root, viteOptions, resolvedConfig).
   * @param buildFn  Async callback that performs the actual build. Called only on a
   *                 cache miss. Must return the collected input file paths (for cache
   *                 hashing) and set `pkg.bundleResult` before resolving.
   */
  public async run(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    buildFn: () => Promise<string[] | null>
  ): Promise<FuseFileContents | null> {
    const cacheFile = pkg.cacheFile;
    if (!cacheFile) {
      return null;
    }

    const fingerprint = await this.computeFingerprint(pkg);
    const cache = this._getOrCreateCache(cacheFile, fingerprint);

    // Open the cache session — I/O errors here are swallowed (cache unavailable is non-fatal).
    let session: Awaited<ReturnType<FileHashCache["open"]>>;
    try {
      session = await cache.open();
    } catch (openErr) {
      pkg.emit(new eventTypes.CacheWriteFailedEvent(pkg.owner, pkg, cacheFile, openErr));
      return null;
    }

    try {
      const { status } = session;

      if (status === "upToDate" || status === "statsDirty") {
        // ── Cache hit ────────────────────────────────────────────────────
        const contents = this._decodeSession(session);

        if (status === "statsDirty") {
          // Content unchanged but stat metadata stale — refresh in the
          // background so the next open is fast. Already have the data.
          session.write().catch(() => {});
        } else {
          session.close();
        }

        return contents;
      }

      // ── Cache miss: build, then write ────────────────────────────────
      // Hold the session (OS lock) open across the build so no concurrent
      // process can write a conflicting result while we work.
      // Build errors propagate — they are NOT swallowed as cache errors.
      let inputFiles: string[] | null;
      try {
        inputFiles = await buildFn();
      } catch (buildErr) {
        session.close();
        throw buildErr;
      }

      const br = pkg.bundleResult;
      if (!br) {
        session.close();
        return null;
      }

      // Reconfigure with the real input-file list before writing.
      // Cache write errors are swallowed — the build succeeded; the cache is best-effort.
      try {
        const files = inputFiles ?? [];
        const configFiles = collectConfigFiles(options.root);
        const allFiles = configFiles.length > 0 ? [...files, ...configFiles] : files;
        cache.configure({ files: allFiles, rootPath: options.root, fingerprint });

        const writeOpts = this._encodeBundle(pkg, br);
        await session.write(writeOpts);
      } catch (writeErr) {
        session.close();
        pkg.emit(new eventTypes.CacheWriteFailedEvent(pkg.owner, pkg, cacheFile, writeErr));
        return null;
      }

      // Build path: bundleResult and subpathInfo are already set on pkg by buildFn.
      return null;
    } catch (e) {
      session.close();
      throw e;
    }
  }

  /**
   * Computes the 16-byte config fingerprint stored in the cache file header.
   *
   * Combines VERSION_KEY, the package's config hash, and the glob invalidation
   * hash into a single xxHash3-128 digest so any version upgrade, config change,
   * or source-file edit causes a fingerprint mismatch → `'stale'` → cache miss.
   */
  protected async computeFingerprint(pkg: FusedPackage): Promise<Buffer> {
    const hasher = new XxHash128Stream();
    hasher.addString(VERSION_KEY);
    hasher.addString("\0");
    hasher.addString(pkg.resolveConfigHash());
    const globsHash = await this._resolveInvalidationGlobsHash();
    if (globsHash.length > 0) {
      hasher.addString("\0globs:");
      hasher.addBuffer(globsHash);
    }
    return hasher.digest();
  }

  /** Decodes payload from an open session into {@link FuseFileContents}. */
  private _decodeSession(session: {
    payloadValue0: number;
    payloadValue1: number;
    payloadValue2: number;
    payloadData: readonly Buffer[];
  }): FuseFileContents {
    const flags = session.payloadValue2 | 0;
    const payloadExternal = (flags & FLAG_PAYLOAD_EXTERNAL) !== 0;
    const mapIsObject = (flags & FLAG_MAP_IS_OBJECT) !== 0;
    const bundleSize = session.payloadValue0;
    const moduleCount = session.payloadValue1;
    const payloadData = session.payloadData;

    let loadResult: LoadBundleResult | null = null;
    if (!payloadExternal) {
      const codeBuf = payloadData[0];
      const mapBuf = payloadData[1];
      const code = codeBuf?.length ? codeBuf.toString("utf8") : "";
      let map: LoadBundleResult["map"] = null;
      if (mapBuf?.length) {
        const mapStr = mapBuf.toString("utf8");
        map = mapIsObject ? JSON.parse(mapStr) : mapStr;
      }
      loadResult = { code, map };
    }

    const subpathsBuf = payloadData[2];
    const subpaths: CacheSubpathEntry[] | null = subpathsBuf?.length
      ? (JSON.parse(subpathsBuf.toString("utf8")) as CacheSubpathEntry[])
      : null;

    return { loadResult, subpaths, bundleSize, moduleCount, payloadExternal };
  }

  /** Encodes a freshly built bundle into write options for the session. */
  private _encodeBundle(pkg: FusedPackage, br: NonNullable<FusedPackage["bundleResult"]>): {
    payloadValue0: number;
    payloadValue1: number;
    payloadValue2: number;
    payloadData: Buffer[];
  } {
    const payloadExternal = pkg.config.writeOutFiles ?? this.owner.options.writeOutFiles ?? false;

    let flags = 0;
    let codeBuf = Buffer.alloc(0);
    let mapBuf = Buffer.alloc(0);
    if (!payloadExternal && br.loadResult) {
      const { code, map: rawMap } = br.loadResult;
      codeBuf = Buffer.from(code, "utf8");
      if (rawMap !== null && rawMap !== undefined) {
        const mapIsObject = typeof rawMap !== "string";
        if (mapIsObject) {
          flags |= FLAG_MAP_IS_OBJECT;
        }
        mapBuf = Buffer.from(mapIsObject ? JSON.stringify(rawMap) : (rawMap as string), "utf8");
      }
    }
    if (payloadExternal) {
      flags |= FLAG_PAYLOAD_EXTERNAL;
    }

    let subpathsBuf = Buffer.alloc(0);
    const si = pkg.subpathInfo;
    if (si && si.subpaths.length > 0) {
      const subs = si.subpaths;
      const subpaths: CacheSubpathEntry[] = [];
      const main = subs[0];
      subpaths.push({
        specifier: main.specifier,
        exportNames: main.exportNames,
        hasDefaultExport: main.hasDefaultExport,
      });
      for (let i = 1, slen = subs.length; i < slen; ++i) {
        const s = subs[i];
        subpaths.push({
          specifier: s.specifier,
          exportNames: s.exportNames,
          hasDefaultExport: s.hasDefaultExport,
          liveBindingExports: s.liveBindingExports,
        });
      }
      subpathsBuf = Buffer.from(JSON.stringify(subpaths), "utf8");
    }

    return {
      payloadValue0: br.bundleSize,
      payloadValue1: br.moduleCount,
      payloadValue2: flags,
      payloadData: [codeBuf, mapBuf, subpathsBuf],
    };
  }

  /**
   * Gets or creates the long-lived {@link FileHashCache} for the given cache file.
   */
  private _getOrCreateCache(cacheFile: string, fingerprint: Buffer): FileHashCache {
    let cache = this._caches.get(cacheFile);
    if (!cache) {
      cache = new FileHashCache({
        cachePath: cacheFile,
        files: [],
        rootPath: this.owner.root,
        fingerprint,
      });
      this._caches.set(cacheFile, cache);
    } else {
      cache.configure({ fingerprint });
    }
    return cache;
  }

  /**
   * Lazily computes and caches the xxHash3-128 digest of all files matched by
   * {@link ViteFuseOptions.cacheInvalidationGlobs}.
   * Concurrent callers share the same in-flight promise.
   */
  private async _resolveInvalidationGlobsHash(): Promise<Buffer> {
    const cached = this._invalidationGlobsHash;
    if (cached !== null) {
      return cached;
    }
    if (this._invalidationGlobsPromise) {
      return this._invalidationGlobsPromise;
    }
    const globs = this.owner.options.cacheInvalidationGlobs;
    if (!globs || globs.length === 0) {
      this._invalidationGlobsHash = Buffer.alloc(0);
      return this._invalidationGlobsHash;
    }
    const promise = computeGlobContentHash(this.owner.root, globs)
      .then((hash) => {
        this._invalidationGlobsHash = hash;
        this._invalidationGlobsPromise = null;
        return hash;
      })
      .catch(() => {
        const empty = Buffer.alloc(0);
        this._invalidationGlobsHash = empty;
        this._invalidationGlobsPromise = null;
        return empty;
      });
    this._invalidationGlobsPromise = promise;
    return promise;
  }
}
