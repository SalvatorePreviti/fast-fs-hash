import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

// ── Cache metadata ──────────────────────────────────────────────────────────

/**
 * Cache metadata format using named properties for readability and extensibility.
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

/** Options describing the current build environment, used for cache validation. */
const META_SUFFIX = ".meta.json";

const DEFAULT_CACHE_SUBDIR = path.join("node_modules", ".cache", "vite-fuse");

/**
 * Module-level lock map shared across all FuseCache instances in the same process.
 * Prevents concurrent `viteBuild()` calls from writing to the same output file.
 * @internal
 */
const _locks = new Map<string, Promise<void>>();

/** Numeric cache format version. Increment to force cache invalidation on structural changes. */
const CACHE_VERSION = 3;

/** Combined version key for cache validation: `"cacheVersion:packageVersion:viteVersion"`. */
const VERSION_KEY = `${CACHE_VERSION}:${PACKAGE_VERSION}:${VITE_VERSION}`;

/**
 * Manages disk caching of fused output files.
 * * Handles cache validation via content hashing and file modification times,
 * metadata I/O (subpath exports, build stats), and stale temp-directory cleanup.
 * * Instantiate via the plugin's {@link ViteFuse.createCache} method, or standalone:
 * ```ts
 * const fuse = new ViteFuse({ packages: [...] });
 * const cache = new FuseCache(fuse);
 * ```
 */
export class FuseCache {
  /** Whether disk caching is active. When `false`, bundles are always rebuilt. */
  public readonly enabled: boolean;

  /**
   * Custom cache directory from options, or `undefined` to use the default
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

  /** Cached resolved cache directory. @internal */
  private _resolvedDir: string | null = null;

  // ── Constructor ─────────────────────────────────────────────────────

  /**
   * @param owner The owning ViteFuse instance. Used to read `options.cacheDir`,
   *   detect CI, and emit structured events.
   */
  public constructor(owner: ViteFuse) {
    this.owner = owner;
    this.cachePrefix = owner.options.cachePrefix ?? "";
    const cacheDir = owner.options.cacheDir;
    if (typeof cacheDir === "string") {
      this.enabled = true;
      this.customDir = cacheDir;
    } else if (cacheDir === false) {
      this.enabled = false;
      this.customDir = undefined;
    } else {
      // true → forced on; undefined → auto (enabled when not CI)
      this.enabled = cacheDir === true || !owner.CI;
      this.customDir = undefined;
    }
  }

  // ── Public methods ──────────────────────────────────────────────────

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
   * Resolves the cache directory for a given project root.
   * The result is cached after the first call.
   */
  public resolveDir(root: string): string {
    return (this._resolvedDir ??= this.customDir ?? path.join(root, DEFAULT_CACHE_SUBDIR));
  }

  /** Removes the entire cache directory. */
  public clear(root: string): void {
    const dir = this.resolveDir(root);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }

  /**
   * Validates the cached output for a package and returns the parsed metadata on hit.
   * Returns `null` if the cache is invalid or disabled.
   * Validates the cache version, config hash, output file existence, and
   * modification times + sizes of all input files.
   */
  public validate(pkg: FusedPackage, options: BuildPackageOptions): CacheMetadata | null {
    if (!this.enabled) {
      return null;
    }
    const metaPath = pkg.outFile + META_SUFFIX;
    try {
      const meta: CacheMetadata = JSON.parse(readFileSync(metaPath, "utf8"));
      if (meta.version !== VERSION_KEY) {
        return null;
      }
      if (meta.configHash !== pkg.resolveConfigHash()) {
        return null;
      }
      // Verify the bundle file itself still exists on disk.
      try {
        statSync(pkg.outFile);
      } catch {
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
    }
  }

  /**
   * Writes cache metadata alongside the output file.
   * Stores input file modification times, subpath export metadata, and build stats
   * so that subsequent runs can validate and restore the cache without rebuilding.
   */
  public writeMetadata(pkg: FusedPackage, options: BuildPackageOptions, inputFiles: string[]): void {
    if (!this.enabled) {
      return;
    }
    const files: CacheInputFile[] = [];
    for (let i = 0, len = inputFiles.length; i < len; ++i) {
      try {
        const st = statSync(inputFiles[i]);
        files.push({
          path: path.relative(options.root, inputFiles[i]),
          mtime: _encodeMtime(st.mtimeMs),
          size: st.size,
        });
      } catch {
        pkg.emit(new eventTypes.CacheStatFailedEvent(pkg.owner, pkg, inputFiles[i]));
        return;
      }
    }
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
    const br = pkg.bundleResult;
    const meta: CacheMetadata = {
      version: VERSION_KEY,
      configHash: pkg.resolveConfigHash(),
      inputFiles: files,
      subpaths: subpathEntries,
      bundleSize: br?.bundleSize ?? 0,
      moduleCount: br?.moduleCount ?? 0,
    };
    try {
      writeFileSync(pkg.outFile + META_SUFFIX, JSON.stringify(meta), "utf8");
    } catch (err) {
      pkg.emit(new eventTypes.CacheWriteFailedEvent(pkg.owner, pkg, pkg.outFile + META_SUFFIX, err));
    }
  }

  /** Deletes the metadata file for a package (used when entering watch mode). */
  public deleteMetadata(pkg: FusedPackage): void {
    try {
      rmSync(pkg.outFile + META_SUFFIX, { force: true });
    } catch {}
  }

  /**
   * Loads subpath export metadata from a pre-parsed cache metadata object or from disk.
   * Populates export names, default-export flags, and build stats on the package's
   * subpath entries so proxy code can be generated without rebuilding.
   *
   * @param pkg The package whose metadata should be restored.
   * @param meta Pre-parsed metadata from {@link validate}. When omitted, the metadata
   *   file is read from disk (backward-compatible path).
   */
  public loadSubpathMetadata(pkg: FusedPackage, meta?: CacheMetadata | null): void {
    try {
      if (!meta) {
        const metaPath = pkg.outFile + META_SUFFIX;
        meta = JSON.parse(readFileSync(metaPath, "utf8")) as CacheMetadata;
      }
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
   * Removes stale `.tmp-{pid}-{uid}` directories from the given cache dir.
   *
   * A temp dir is stale when the PID embedded in its name is no longer alive.
   * Only directories are considered — regular files starting with `.tmp-` are
   * left untouched.
   * This handles crashes and abnormal exits that skip the `finally` cleanup.
   */
  public removeOrphaned(cacheDir: string): void {
    try {
      for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith(".tmp-")) {
          continue;
        }
        const afterPrefix = entry.name.slice(5);
        const dashIdx = afterPrefix.indexOf("-");
        const pidStr = dashIdx < 0 ? afterPrefix : afterPrefix.slice(0, dashIdx);
        const pid = Number.parseInt(pidStr, 10);
        if (Number.isNaN(pid) || _isProcessAlive(pid)) {
          continue;
        }
        try {
          rmSync(path.join(cacheDir, entry.name), { recursive: true, force: true });
        } catch {}
      }
    } catch {}
  }
}
