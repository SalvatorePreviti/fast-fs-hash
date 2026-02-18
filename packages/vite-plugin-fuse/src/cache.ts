import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { version as VITE_VERSION } from "vite";
import { version as PACKAGE_VERSION } from "../package.json";
import { eventTypes } from "./events";
import type { FusedPackage } from "./fused-package";
import type { BuildPackageOptions } from "./types";
import { _envTruthy, _isProcessAlive } from "./utils";
import type { ViteFuse } from "./vite-fuse";

// ── Cache metadata ──────────────────────────────────────────────────────────

/**
 * Compact cache metadata format using tuples to minimise JSON size and parse time.
 *
 * Shape: `[versionKey, configHash, inputFiles, subpaths]`
 * - `versionKey`: `"cacheVersion:packageVersion:viteVersion"`
 * - `inputFiles`: `[[relPath, mtimeMs], ...]`
 * - `subpaths`: `null` when no subpath exports, otherwise:
 *   - `subpaths[0]` (main entry): `[specifier, exportNames, hasDefault(1|0)]`
 *   - `subpaths[1..n]`:           `[specifier, exportNames, hasDefault(1|0), liveBindingExports]`
 */
type CacheMetadata = [
  versionKey: string,
  configHash: string,
  inputFiles: [relPath: string, mtime: number][],
  subpaths: CacheSubpathEntry[] | null,
  buildStats: [bundleSize: number, moduleCount: number] | null,
];

/** Main entry tuple: `[specifier, exportNames, hasDefaultExport(1|0)]` */
type CacheMainEntryTuple = [specifier: string, exportNames: string[], hasDefaultExport: 1 | 0];

/** Subpath tuple: `[specifier, exportNames, hasDefaultExport(1|0), liveBindingExports]` */
type CacheSubpathTuple = [
  specifier: string,
  exportNames: string[],
  hasDefaultExport: 1 | 0,
  liveBindingExports: string[],
];

type CacheSubpathEntry = CacheMainEntryTuple | CacheSubpathTuple;

/** Options describing the current build environment, used for cache validation. */
const META_SUFFIX = ".meta.json";

const DEFAULT_CACHE_SUBDIR = path.join("node_modules", ".cache", "vite-fuse");

/** Numeric cache format version. Increment to force cache invalidation on structural changes. */
const CACHE_VERSION = 1;

/** Combined version key for cache validation: `"cacheVersion:packageVersion:viteVersion"`. */
const VERSION_KEY = `${CACHE_VERSION}:${PACKAGE_VERSION}:${VITE_VERSION}`;

/** Epoch offset for compact mtime encoding (Jan 1, 2010 UTC = 1262304000000). */
const _MTIME_EPOCH = 1262304000000;

/** Encodes an mtime (ms since Unix epoch) to a compact integer (ms since Jan 1 2010). */
function _encodeMtime(mtimeMs: number): number {
  return Math.round(mtimeMs - _MTIME_EPOCH);
}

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
   * Custom cache directory, or `undefined` to use the default
   * (`node_modules/.cache/vite-fuse` under the project root).
   */
  public readonly dir: string | undefined;

  /** Back-reference to the owning ViteFuse instance. */
  public readonly owner: ViteFuse;

  /**
   * @param owner The owning ViteFuse instance. Used to read `options.cacheDir`,
   *   detect CI, and emit structured events.
   */
  public constructor(owner: ViteFuse) {
    this.owner = owner;
    const cacheDir = owner.options.cacheDir;
    if (typeof cacheDir === "string") {
      this.enabled = true;
      this.dir = cacheDir;
    } else if (cacheDir === false) {
      this.enabled = false;
      this.dir = undefined;
    } else {
      // true → forced on; undefined → auto (enabled when not CI)
      this.enabled = cacheDir === true || !owner.CI;
      this.dir = undefined;
    }
  }

  private _shouldClearCache: boolean | null = null;

  /**
   * Returns `true` if the cache should be forcefully cleared on this run.
   * The result is cached after the first call.
   *
   * Checks:
   * - `--clear-cache` in `process.argv`
   * - `VITE_FUSE_CLEAR_CACHE` environment variable (truthy)
   */
  public shouldClearCache(): boolean {
    let result = this._shouldClearCache;
    if (result === null) {
      result = process.argv.includes("--clear-cache") || _envTruthy("VITE_FUSE_CLEAR_CACHE");
      this._shouldClearCache = result;
    }
    return result;
  }

  /** Resolves the cache directory for a given project root. */
  public resolveDir(root: string): string {
    return this.dir ?? path.join(root, DEFAULT_CACHE_SUBDIR);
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
   * Validates the cache version, config hash, and modification times of all input files.
   */
  public validate(pkg: FusedPackage, options: BuildPackageOptions): CacheMetadata | null {
    if (!this.enabled) {
      return null;
    }
    const metaPath = pkg.outfile + META_SUFFIX;
    try {
      const meta: CacheMetadata = JSON.parse(readFileSync(metaPath, "utf8"));
      if (meta[0] !== VERSION_KEY) {
        return null;
      }
      let configHash = pkg.configHash;
      if (configHash === null) {
        configHash = this.computeConfigHash(pkg);
        pkg.configHash = configHash;
      }
      if (meta[1] !== configHash) {
        return null;
      }
      const inputFiles = meta[2];
      for (let i = 0, len = inputFiles.length; i < len; ++i) {
        try {
          if (_encodeMtime(statSync(path.resolve(options.root, inputFiles[i][0])).mtimeMs) !== inputFiles[i][1]) {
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
   * Returns `true` if the cached output for a package is still valid.
   * Shorthand for `validate() !== null`.
   */
  public isValid(pkg: FusedPackage, options: BuildPackageOptions): boolean {
    return this.validate(pkg, options) !== null;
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
    const files: [string, number][] = [];
    for (let i = 0, len = inputFiles.length; i < len; ++i) {
      try {
        files.push([path.relative(options.root, inputFiles[i]), _encodeMtime(statSync(inputFiles[i]).mtimeMs)]);
      } catch {
        this.owner.emit(new eventTypes.CacheStatFailedEvent(pkg.owner, pkg, inputFiles[i]));
        return;
      }
    }
    const si = pkg.subpathInfo;
    let subpathEntries: CacheSubpathEntry[] | null = null;
    if (si && si.subpaths.length > 0) {
      const subs = si.subpaths;
      subpathEntries = [];
      // First entry is always the main entry — stored as a 3-tuple (no liveBindingExports).
      const main = subs[0];
      subpathEntries.push([main.specifier, main.exportNames, main.hasDefaultExport ? 1 : 0]);
      // Remaining entries are subpaths — stored as 4-tuples.
      for (let i = 1, len = subs.length; i < len; ++i) {
        const s = subs[i];
        subpathEntries.push([s.specifier, s.exportNames, s.hasDefaultExport ? 1 : 0, s.liveBindingExports]);
      }
    }
    const br = pkg.bundleResult;
    const buildStats: [number, number] = [br?.bundleSize ?? 0, br?.moduleCount ?? 0];
    let configHash = pkg.configHash;
    if (configHash === null) {
      configHash = this.computeConfigHash(pkg);
      pkg.configHash = configHash;
    }
    const meta: CacheMetadata = [VERSION_KEY, configHash, files, subpathEntries, buildStats];
    try {
      writeFileSync(pkg.outfile + META_SUFFIX, JSON.stringify(meta), "utf8");
    } catch (err) {
      this.owner.emit(new eventTypes.CacheWriteFailedEvent(pkg.owner, pkg, pkg.outfile + META_SUFFIX, err));
    }
  }

  /** Deletes the metadata file for a package (used when entering watch mode). */
  public deleteMetadata(pkg: FusedPackage): void {
    try {
      rmSync(pkg.outfile + META_SUFFIX, { force: true });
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
        const metaPath = pkg.outfile + META_SUFFIX;
        meta = JSON.parse(readFileSync(metaPath, "utf8")) as CacheMetadata;
      }
      // Restore build stats (bundleSize, moduleCount) so cache-hit logs include them.
      const stats = meta[4];
      if (stats) {
        const br = pkg.bundleResult;
        if (br) {
          br.bundleSize = stats[0];
          br.moduleCount = stats[1];
        }
      }
      const cached = meta[3];
      if (cached && cached.length > 0) {
        const si = pkg.subpathInfo;
        if (!si) {
          return;
        }
        // First entry is the main entry — restore its metadata.
        const mainCached = cached[0];
        const main = si.subpaths[0];
        if (main) {
          main.exportNames = mainCached[1];
          main.hasDefaultExport = mainCached[2] === 1;
        }
        // Remaining entries are subpaths.
        for (let i = 1, len = cached.length; i < len; ++i) {
          const entry = cached[i] as CacheSubpathTuple;
          const sub = si.subpathMap.get(entry[0]);
          if (sub) {
            sub.exportNames = entry[1];
            sub.hasDefaultExport = entry[2] === 1;
            sub.liveBindingExports = entry[3] ?? [];
          }
        }
      }
    } catch (err) {
      this.owner.emit(new eventTypes.CacheLoadFailedEvent(pkg.owner, pkg, err));
    }
  }

  // ── Public helpers ──────────────────────────────────────────────────────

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

  // ── Hashing helpers ────────────────────────────────────────────────────

  /** Cached md5 hex of all global Vite options that affect every package build. @internal */
  private _optionsHash: string | null = null;

  /**
   * Lazily-computed hash of all global Vite options that affect the build.
   * Includes shared `viteOptions` and inherited resolved-config fields.
   * Must match what {@link ViteFuse.buildPackageConfig} merges into builds.
   * Same for every package in this ViteFuse instance — computed once.
   */
  public get optionsHash(): string {
    let h = this._optionsHash;
    if (h !== null) {
      return h;
    }
    let key = _stableStringify(this.owner.options.viteOptions);
    key += "\0";
    const rc = this.owner.resolvedConfig;
    if (rc) {
      // Hash exactly the resolved config fields that buildPackageConfig() inherits.
      // Keep in sync with ViteFuse.buildPackageConfig().
      const { resolve } = rc;
      key += _stableStringify({
        mode: rc.mode,
        define: rc.define,
        resolve: {
          alias: resolve.alias,
          conditions: resolve.conditions,
          dedupe: resolve.dedupe,
          extensions: resolve.extensions,
          mainFields: resolve.mainFields,
          preserveSymlinks: resolve.preserveSymlinks,
        },
        buildTarget: rc.build?.target,
        esbuild: rc.esbuild,
        json: rc.json,
      });
    }
    h = createHash("md5").update(key).digest("hex");
    this._optionsHash = h;
    return h;
  }

  /**
   * Computes a stable hash of the configuration values that affect the build output.
   * Hashes the entire per-package config (via stable serialisation) together with
   * resolved entry points, subpath entries, and the global {@link optionsHash}.
   * The result is cached per-package on {@link FusedPackage.configHash}.
   */
  private computeConfigHash(pkg: FusedPackage): string {
    // Per-package config: serialise the whole object so new fields are automatically included.
    // _stableStringify skips functions and undefined values, so runtime-only fields like
    // `prebuild` (undefined) won't affect the hash.
    let key = _stableStringify(pkg.config);
    key += "\0";
    // Resolved entry point(s) may differ from config.entryPoint after require.resolve.
    key += pkg.entryPoint;
    key += "\0";
    key += _hashSubpathEntries(pkg.subpathInfo);
    key += "\0";
    // Global options hash (shared viteOptions + resolved config) — computed once.
    key += this.optionsHash;

    return createHash("md5").update(key).digest("hex");
  }
}

/** Serialises subpath specifier:entryPoint pairs for hashing. */
function _hashSubpathEntries(subpathInfo: FusedPackage["subpathInfo"]): string {
  if (!subpathInfo) {
    return "";
  }
  const subs = subpathInfo.subpaths;
  let out = "";
  for (let i = 0, len = subs.length; i < len; ++i) {
    out += subs[i].specifier;
    out += ":";
    out += subs[i].entryPoint;
    out += "\0";
  }
  return out;
}

/**
 * Order-independent serialisation: object keys are sorted, functions and
 * `undefined` values are skipped, circular references produce nothing.
 * Returns "" for null/undefined so the caller can always append with `+=`.
 */
function _stableStringify(value: unknown, seen?: Set<object>): string {
  if (value == null) {
    return "";
  }
  switch (typeof value) {
    case "string":
      return value;
    case "number":
    case "boolean":
      return String(value);
    case "function":
      return "";
    case "object":
      break;
    default:
      return String(value);
  }
  if (!seen) {
    seen = new Set();
  }
  if (seen.has(value)) {
    return "";
  }
  seen.add(value);
  let out = "";
  if (Array.isArray(value)) {
    out = "[";
    for (let i = 0, len = value.length; i < len; ++i) {
      if (i > 0) {
        out += ",";
      }
      out += _stableStringify(value[i], seen);
    }
    out += "]";
    return out;
  }
  const keys = Object.keys(value).sort();
  out = "{";
  let first = true;
  for (let i = 0, len = keys.length; i < len; ++i) {
    const v = (value as Record<string, unknown>)[keys[i]];
    if (v === undefined || typeof v === "function") {
      continue;
    }
    if (!first) {
      out += ",";
    }
    first = false;
    out += keys[i];
    out += ":";
    out += _stableStringify(v, seen);
  }
  out += "}";
  return out;
}
