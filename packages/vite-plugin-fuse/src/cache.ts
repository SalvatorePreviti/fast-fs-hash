import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { version as VITE_VERSION } from "vite";
import { version as PACKAGE_VERSION } from "../package.json";
import { _envTruthy, _isProcessAlive } from "./env";
import { eventTypes } from "./events";
import type { FusedPackage } from "./fused-package";
import { _encodeMtime } from "./serialize";
import type { BuildPackageOptions } from "./types";
import { _noop } from "./utils";
import type { ViteFuse } from "./vite-fuse";

// ── Binary format ───────────────────────────────────────────────────────────

/**
 * Binary `.fuse` cache file layout:
 *
 * ```
 * ┌────────────────────────────────────┐
 * │ Header (32 bytes, fixed)           │
 * │  [0..3]   Magic  0x45535546 "FUSE" │
 * │  [4..7]   Metadata length (u32 LE) │
 * │  [8..11]  Code length     (u32 LE) │
 * │  [12..15] Map length      (u32 LE) │
 * │  [16..31] Reserved (zeroed)        │
 * ├────────────────────────────────────┤
 * │ Metadata  (UTF-8 JSON)             │
 * ├────────────────────────────────────┤
 * │ Code      (UTF-8)                  │
 * ├────────────────────────────────────┤
 * │ Map       (UTF-8, may be empty)    │
 * └────────────────────────────────────┘
 * ```
 *
 * Validation reads only the header + metadata (~1-2 KB).
 * Full load reads code + map sections on cache hit.
 */

/** Magic bytes: "FUSE" as uint32 LE. */
const MAGIC = 0x45535546;

/** Fixed header size in bytes. */
const HEADER_SIZE = 32;

// ── Cache metadata ──────────────────────────────────────────────────────────

/**
 * Cache metadata stored in the `.fuse` file's metadata section.
 *
 * - `version`: `"cacheVersion:packageVersion:viteVersion"`
 * - `configHash`: MD5 hash of the package's build-affecting configuration.
 * - `inputFiles`: Array of `{ path, mtime, size }` for each non-virtual input file.
 * - `subpaths`: `null` when no subpath exports, otherwise array of subpath entries.
 * - `bundleSize`: Size of the output bundle in bytes.
 * - `moduleCount`: Number of source modules included in the bundle.
 */
interface CacheMetadata {
  version: string;
  configHash: string;
  inputFiles: CacheInputFile[];
  subpaths: CacheSubpathEntry[] | null;
  bundleSize: number;
  moduleCount: number;
}

/** Input file entry: relative path, encoded mtime, and byte size. */
interface CacheInputFile {
  path: string;
  mtime: number;
  size: number;
}

/** Main entry: no liveBindingExports (uses explicit re-exports from the bundle). */
interface CacheMainEntry {
  specifier: string;
  exportNames: string[];
  hasDefaultExport: boolean;
}

/** Subpath entry: includes liveBindingExports for namespace destructuring fallback. */
interface CacheSubpathExportEntry extends CacheMainEntry {
  liveBindingExports: string[];
}

type CacheSubpathEntry = CacheMainEntry | CacheSubpathExportEntry;

const DEFAULT_CACHE_SUBDIR = path.join("node_modules", ".cache", "vite-fuse");

/**
 * Module-level lock map shared across all FuseCache instances in the same process.
 * Prevents concurrent `viteBuild()` calls from writing to the same output file.
 * @internal
 */
const _locks = new Map<string, Promise<void>>();

/** Numeric cache format version. Increment to force cache invalidation on structural changes. */
const CACHE_VERSION = 4;

/** Combined version key for cache validation: `"cacheVersion:packageVersion:viteVersion"`. */
const VERSION_KEY = `${CACHE_VERSION}:${PACKAGE_VERSION}:${VITE_VERSION}`;

/**
 * Manages disk caching of fused output bundles in a single binary `.fuse` file.
 *
 * Each package's cache is a single file containing a binary header, JSON metadata,
 * bundle code, and sourcemap. Validation reads only the small header + metadata
 * section; code and map are loaded only on cache hit.
 *
 * Instantiate via the plugin's {@link ViteFuse.createCache} method, or standalone:
 * ```ts
 * const fuse = new ViteFuse({ packages: [...] });
 * const cache = new FuseCache(fuse);
 * ```
 */
export class FuseCache {
  /** Whether disk caching is active. When `false`, bundles are always rebuilt. */
  public readonly enabled: boolean;

  /**
   * Custom output directory from options, or `undefined` to use the default
   * (`node_modules/.cache/vite-fuse` under the project root).
   * Use {@link resolveDir} to get the final absolute path.
   */
  public readonly customDir: string | undefined;

  /** Back-reference to the owning ViteFuse instance. */
  public readonly owner: ViteFuse;

  /**
   * Optional prefix prepended to cached bundle filenames.
   * Read from {@link ViteFuseOptions.cachePrefix} at construction time.
   */
  public readonly cachePrefix: string;

  // ── Private fields ──────────────────────────────────────────────────

  private _shouldClearCache: boolean | null = null;

  /** Cached resolved output directory. @internal */
  private _resolvedDir: string | null = null;

  // ── Constructor ─────────────────────────────────────────────────────

  /**
   * @param owner The owning ViteFuse instance. Used to read `options.cache`,
   *   `options.outDir`, detect CI, and emit structured events.
   */
  public constructor(owner: ViteFuse) {
    this.owner = owner;
    this.cachePrefix = owner.options.cachePrefix ?? "";
    const { cache, outDir } = owner.options;
    if (cache === false) {
      this.enabled = false;
    } else {
      // true → forced on; undefined → auto (enabled when not CI)
      this.enabled = cache === true || !owner.CI;
    }
    this.customDir = outDir;
  }

  // ── Public methods ──────────────────────────────────────────────────

  /**
   * Returns the `.fuse` cache file path for a package.
   * Derived from {@link FusedPackage.outFile} by replacing the `.mjs`
   * extension with `.fuse`.
   */
  public getCacheFile(pkg: FusedPackage): string {
    return `${pkg.outFile.slice(0, -4)}.fuse`;
  }

  /**
   * Returns `true` if the cached output for a package is still valid.
   * Shorthand for `validate() !== null`.
   */
  public isValid(pkg: FusedPackage, options: BuildPackageOptions): boolean {
    return this.validate(pkg, options) !== null;
  }

  /**
   * Returns `true` if the cache should be forcefully cleared on this run.
   * The result is cached after the first call.
   *
   * Checks:
   * - `--clear-cache` in `process.argv`
   * - `VITE_FUSE_CLEAR_CACHE` environment variable (truthy)
   */
  public shouldClearCache(): boolean {
    return (this._shouldClearCache ??= process.argv.includes("--clear-cache") || _envTruthy("VITE_FUSE_CLEAR_CACHE"));
  }

  /**
   * Resolves the output directory for a given project root.
   * The result is cached after the first call.
   */
  public resolveDir(root: string): string {
    return (this._resolvedDir ??= this.customDir ?? path.join(root, DEFAULT_CACHE_SUBDIR));
  }

  /** Removes the entire output directory. */
  public clear(root: string): void {
    const dir = this.resolveDir(root);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }

  /**
   * Validates the cached `.fuse` file for a package and returns the parsed
   * metadata on hit. Returns `null` if the cache is invalid or disabled.
   *
   * Reads only the 32-byte binary header and the small metadata section —
   * the potentially large code and map sections are **not** read during
   * validation. Checks the magic bytes, cache version, config hash, and
   * modification times + sizes of all input files.
   */
  public validate(pkg: FusedPackage, options: BuildPackageOptions): CacheMetadata | null {
    if (!this.enabled) {
      return null;
    }
    const cachePath = this.getCacheFile(pkg);
    let fd: number | undefined;
    try {
      fd = openSync(cachePath, "r");

      // Read the fixed 32-byte header.
      const header = Buffer.alloc(HEADER_SIZE);
      if (readSync(fd, header, 0, HEADER_SIZE, 0) < HEADER_SIZE) {
        return null;
      }
      if (header.readUInt32LE(0) !== MAGIC) {
        return null;
      }
      const metaLen = header.readUInt32LE(4);
      if (metaLen === 0 || metaLen > 4 * 1024 * 1024) {
        return null; // sanity: metadata should never exceed 4 MB
      }

      // Read the metadata section (immediately after the header).
      const metaBuf = Buffer.alloc(metaLen);
      if (readSync(fd, metaBuf, 0, metaLen, HEADER_SIZE) < metaLen) {
        return null;
      }
      const meta: CacheMetadata = JSON.parse(metaBuf.toString("utf8"));

      if (meta.version !== VERSION_KEY) {
        return null;
      }
      if (meta.configHash !== pkg.resolveConfigHash()) {
        return null;
      }
      const inputFiles = meta.inputFiles;
      for (let i = 0, len = inputFiles.length; i < len; ++i) {
        try {
          const entry = inputFiles[i];
          const st = statSync(path.resolve(options.root, entry.path));
          // Check both mtime and size — size catches content changes that
          // preserve mtime (e.g. git checkout, cp -p, backup restores).
          if (_encodeMtime(st.mtimeMs) !== entry.mtime || st.size !== entry.size) {
            return null;
          }
        } catch {
          return null;
        }
      }
      return meta;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
      }
    }
  }

  /**
   * Loads bundle code and map from the `.fuse` cache file into
   * {@link FusedPackage.bundleResult}.
   *
   * Reads the full file and extracts the code and map sections using
   * offsets from the binary header. Called after a successful
   * {@link validate} to populate the in-memory bundle.
   */
  public loadBundle(pkg: FusedPackage, meta: CacheMetadata): void {
    if (pkg.bundleResult !== null) {
      return; // already in memory
    }
    try {
      const cachePath = this.getCacheFile(pkg);
      const buf = readFileSync(cachePath);
      if (buf.length < HEADER_SIZE) {
        return;
      }
      const metaLen = buf.readUInt32LE(4);
      const codeLen = buf.readUInt32LE(8);
      const mapLen = buf.readUInt32LE(12);
      const codeOffset = HEADER_SIZE + metaLen;
      const code = buf.toString("utf8", codeOffset, codeOffset + codeLen);
      const map = mapLen > 0 ? buf.toString("utf8", codeOffset + codeLen, codeOffset + codeLen + mapLen) : null;
      pkg.bundleResult = {
        code,
        map,
        bundleSize: meta.bundleSize,
        moduleCount: meta.moduleCount,
        inputFiles: null,
      };
    } catch {
      // If we can't read, leave null — Vite will fall back to a fresh build.
    }
  }

  /**
   * Writes the bundle as a single binary `.fuse` file.
   *
   * Serialises the metadata JSON, bundle code, and sourcemap into a single
   * buffer with a 32-byte binary header, then writes it atomically via a
   * temp file + rename.
   */
  public writeBundle(pkg: FusedPackage, options: BuildPackageOptions): void {
    if (!this.enabled) {
      return;
    }
    const br = pkg.bundleResult;
    if (!br) {
      return;
    }

    // Build input-file metadata with mtime + size for cache validation.
    const rawInputFiles = br.inputFiles ?? [];
    const files: CacheInputFile[] = [];
    for (let i = 0, len = rawInputFiles.length; i < len; ++i) {
      try {
        const st = statSync(rawInputFiles[i]);
        files.push({
          path: path.relative(options.root, rawInputFiles[i]),
          mtime: _encodeMtime(st.mtimeMs),
          size: st.size,
        });
      } catch {
        pkg.emit(new eventTypes.CacheStatFailedEvent(pkg.owner, pkg, rawInputFiles[i]));
        return;
      }
    }

    // Build subpath entries for cache restoration.
    const si = pkg.subpathInfo;
    let subpathEntries: CacheSubpathEntry[] | null = null;
    if (si && si.subpaths.length > 0) {
      const subs = si.subpaths;
      subpathEntries = [];
      // First entry is always the main entry — stored without liveBindingExports.
      const main = subs[0];
      subpathEntries.push({
        specifier: main.specifier,
        exportNames: main.exportNames,
        hasDefaultExport: main.hasDefaultExport,
      });
      // Remaining entries are subpaths — include liveBindingExports.
      for (let i = 1, len = subs.length; i < len; ++i) {
        const s = subs[i];
        subpathEntries.push({
          specifier: s.specifier,
          exportNames: s.exportNames,
          hasDefaultExport: s.hasDefaultExport,
          liveBindingExports: s.liveBindingExports,
        });
      }
    }

    const meta: CacheMetadata = {
      version: VERSION_KEY,
      configHash: pkg.resolveConfigHash(),
      inputFiles: files,
      subpaths: subpathEntries,
      bundleSize: br.bundleSize,
      moduleCount: br.moduleCount,
    };

    // Serialise each section to buffers.
    const metaBuf = Buffer.from(JSON.stringify(meta), "utf8");
    const codeBuf = Buffer.from(br.code, "utf8");
    const mapStr = br.map ? (typeof br.map === "string" ? br.map : JSON.stringify(br.map)) : null;
    const mapBuf = mapStr ? Buffer.from(mapStr, "utf8") : null;

    // Build the binary file: header + metadata + code + map.
    const totalSize = HEADER_SIZE + metaBuf.length + codeBuf.length + (mapBuf?.length ?? 0);
    const buf = Buffer.alloc(totalSize);

    // Header
    buf.writeUInt32LE(MAGIC, 0);
    buf.writeUInt32LE(metaBuf.length, 4);
    buf.writeUInt32LE(codeBuf.length, 8);
    buf.writeUInt32LE(mapBuf?.length ?? 0, 12);
    // [16..31] remain zeroed (reserved)

    // Body
    metaBuf.copy(buf, HEADER_SIZE);
    codeBuf.copy(buf, HEADER_SIZE + metaBuf.length);
    if (mapBuf) {
      mapBuf.copy(buf, HEADER_SIZE + metaBuf.length + codeBuf.length);
    }

    // Atomic write: temp file → rename.
    const cachePath = this.getCacheFile(pkg);
    try {
      mkdirSync(path.dirname(cachePath), { recursive: true });
      const tmpPath = `${cachePath}.tmp-${process.pid}`;
      writeFileSync(tmpPath, buf);
      renameSync(tmpPath, cachePath);
    } catch (err) {
      pkg.emit(new eventTypes.CacheWriteFailedEvent(pkg.owner, pkg, cachePath, err));
    }
  }

  /** Deletes the `.fuse` cache file for a package (used when entering watch mode). */
  public deleteBundle(pkg: FusedPackage): void {
    try {
      rmSync(this.getCacheFile(pkg), { force: true });
    } catch {}
  }

  /**
   * Loads subpath export metadata from a pre-parsed cache metadata object.
   * Populates export names, default-export flags, and build stats on the package's
   * subpath entries so proxy code can be generated without rebuilding.
   *
   * @param pkg The package whose metadata should be restored.
   * @param meta Pre-parsed metadata from {@link validate}.
   */
  public loadSubpathMetadata(pkg: FusedPackage, meta: CacheMetadata): void {
    try {
      // Restore build stats (bundleSize, moduleCount) so cache-hit logs include them.
      const br = pkg.bundleResult;
      if (br) {
        br.bundleSize = meta.bundleSize;
        br.moduleCount = meta.moduleCount;
      }
      const cached = meta.subpaths;
      if (cached && cached.length > 0) {
        const si = pkg.subpathInfo;
        if (!si) {
          return;
        }
        // First entry is the main entry — restore its metadata.
        const mainCached = cached[0];
        const main = si.subpaths[0];
        if (main) {
          main.exportNames = mainCached.exportNames;
          main.hasDefaultExport = mainCached.hasDefaultExport;
        }
        // Remaining entries are subpaths.
        for (let i = 1, len = cached.length; i < len; ++i) {
          const entry = cached[i] as CacheSubpathExportEntry;
          const sub = si.subpathMap.get(entry.specifier);
          if (sub) {
            sub.exportNames = entry.exportNames;
            sub.hasDefaultExport = entry.hasDefaultExport;
            sub.liveBindingExports = entry.liveBindingExports ?? [];
          }
        }
      }
    } catch (err) {
      pkg.emit(new eventTypes.CacheLoadFailedEvent(pkg.owner, pkg, err));
    }
  }

  // ── Public helpers ──────────────────────────────────────────────────────

  /**
   * Runs `fn` while holding an exclusive lock for `key` (typically the outfile path).
   * Prevents concurrent `viteBuild()` calls from writing to the same output
   * file across multiple ViteFuse instances in the same process.
   *
   * When caching is disabled, runs `fn` directly without serialisation
   * since there is no disk I/O to protect.
   *
   * @param key The lock key (typically the outfile path).
   * @param fn The async work to perform.
   * @param beforeRetry Optional callback run after waiting for a prior build.
   *   Return `true` to skip `fn`, `false` to proceed.
   */
  public async runWithLock(
    key: string,
    fn: () => Promise<void>,
    beforeRetry?: () => Promise<boolean> | boolean
  ): Promise<void> {
    if (!this.enabled) {
      await fn();
      return;
    }
    const previous = _locks.get(key);
    const work = previous
      ? previous.then(async () => {
          if (beforeRetry && (await beforeRetry())) {
            return;
          }
          await fn();
        })
      : fn();
    const sentinel = work.catch(_noop);
    _locks.set(key, sentinel);
    sentinel.then(() => {
      if (_locks.get(key) === sentinel) {
        _locks.delete(key);
      }
    });
    await work;
  }

  /**
   * Removes stale temporary files from the given output directory.
   *
   * A temp file (e.g. `pkg.fuse.tmp-12345`) is stale when the PID
   * embedded in its name is no longer alive.
   * This handles crashes and abnormal exits that skip the atomic-write cleanup.
   */
  public removeOrphaned(cacheDir: string): void {
    try {
      for (const entry of readdirSync(cacheDir)) {
        const tmpIdx = entry.lastIndexOf(".tmp-");
        if (tmpIdx < 0) {
          continue;
        }
        const pidStr = entry.slice(tmpIdx + 5);
        const pid = Number.parseInt(pidStr, 10);
        if (Number.isNaN(pid) || _isProcessAlive(pid)) {
          continue;
        }
        try {
          rmSync(path.join(cacheDir, entry), { force: true });
        } catch {}
      }
    } catch {}
  }
}
