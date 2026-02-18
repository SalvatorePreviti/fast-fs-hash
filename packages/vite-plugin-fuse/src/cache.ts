import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const CACHE_VERSION = 7;

/** Combined version key for cache validation: `"cacheVersion:packageVersion:viteVersion"`. */
const VERSION_KEY = `${CACHE_VERSION}:${PACKAGE_VERSION}:${VITE_VERSION}`;

/**
 * Manages disk caching of fused output files.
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

  /**
   * Returns `true` if the cache should be forcefully cleared on this run.
   *
   * Checks:
   * - `--clear-cache` in `process.argv`
   * - `VITE_FUSE_CLEAR_CACHE` environment variable (truthy)
   */
  public shouldClearCache(): boolean {
    if (process.argv.includes("--clear-cache")) {
      return true;
    }
    return _envTruthy("VITE_FUSE_CLEAR_CACHE");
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

  /** Returns `true` if the cached output for a package is still valid. */
  public isValid(pkg: FusedPackage, options: BuildPackageOptions): boolean {
    if (!this.enabled) {
      return false;
    }
    const { outfile } = pkg;
    if (!existsSync(outfile)) {
      return false;
    }
    const metaPath = outfile + META_SUFFIX;
    try {
      const meta: CacheMetadata = JSON.parse(readFileSync(metaPath, "utf8"));
      if (meta[0] !== VERSION_KEY) {
        return false;
      }
      if (meta[1] !== this.computeConfigHash(pkg, options)) {
        return false;
      }
      const inputFiles = meta[2];
      for (let i = 0, len = inputFiles.length; i < len; ++i) {
        try {
          if (statSync(path.resolve(options.root, inputFiles[i][0])).mtimeMs !== inputFiles[i][1]) {
            return false;
          }
        } catch {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Writes cache metadata alongside the output file. */
  public writeMetadata(pkg: FusedPackage, options: BuildPackageOptions, inputFiles: string[]): void {
    if (!this.enabled) {
      return;
    }
    const files: [string, number][] = [];
    for (let i = 0, len = inputFiles.length; i < len; ++i) {
      try {
        files.push([path.relative(options.root, inputFiles[i]), statSync(inputFiles[i]).mtimeMs]);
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
    const buildStats: [number, number] = [pkg.bundleSize, pkg.moduleCount];
    const meta: CacheMetadata = [VERSION_KEY, this.computeConfigHash(pkg, options), files, subpathEntries, buildStats];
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
   * Loads subpath export metadata from the cache metadata file.
   * Populates export names and default-export flags on the package's
   * subpath entries so proxy code can be generated without rebuilding.
   */
  public loadSubpathMetadata(pkg: FusedPackage): void {
    const metaPath = pkg.outfile + META_SUFFIX;
    try {
      const meta: CacheMetadata = JSON.parse(readFileSync(metaPath, "utf8"));
      // Restore build stats (bundleSize, moduleCount) so cache-hit logs include them.
      const stats = meta[4];
      if (stats) {
        pkg.bundleSize = stats[0];
        pkg.moduleCount = stats[1];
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
      for (const entry of readdirSync(cacheDir)) {
        if (!entry.startsWith(".tmp-")) {
          continue;
        }
        const fullPath = path.join(cacheDir, entry);
        try {
          if (!statSync(fullPath).isDirectory()) {
            continue;
          }
        } catch {
          continue;
        }
        const afterPrefix = entry.slice(5);
        const dashIdx = afterPrefix.indexOf("-");
        const pidStr = dashIdx < 0 ? afterPrefix : afterPrefix.slice(0, dashIdx);
        const pid = Number.parseInt(pidStr, 10);
        if (Number.isNaN(pid) || _isProcessAlive(pid)) {
          continue;
        }
        try {
          rmSync(fullPath, { recursive: true, force: true });
        } catch {}
      }
    } catch {}
  }

  // ── Protected helpers ──────────────────────────────────────────────────

  /**
   * Computes a stable hash of the configuration values that affect the build output.
   * Includes viteOptions (shared and per-package) via a safe JSON serialisation
   * that strips functions and handles circular references.
   */
  private computeConfigHash(pkg: FusedPackage, options: BuildPackageOptions): string {
    const hash = createHash("sha256");
    const { config } = pkg;
    hash.update(pkg.name);
    hash.update("\0");
    hash.update(pkg.entryPoint);
    hash.update("\0");
    // Sort externals for deterministic hashing regardless of declaration order.
    const externals = config.external;
    if (externals) {
      const sorted = [...externals].sort();
      for (let i = 0, len = sorted.length; i < len; ++i) {
        hash.update(sorted[i]);
        hash.update("\0");
      }
    }
    hash.update("\0");
    const resolvedConfig = options.resolvedConfig;
    hash.update(String(resolvedConfig?.build?.sourcemap ?? true));
    hash.update("\0");
    // Include mode so dev/prod builds don't collide.
    hash.update(resolvedConfig?.mode ?? "production");
    hash.update("\0");
    hash.update(config.watch === true ? "watch" : "static");
    hash.update("\0");
    hash.update(config.cjsInterop === true ? "cjsInterop" : "no-cjsInterop");
    hash.update("\0");
    hash.update(
      config.subpaths === true
        ? "subpaths"
        : Array.isArray(config.subpaths)
          ? `subpaths:${[...config.subpaths].sort().join(",")}`
          : "no-subpaths"
    );
    hash.update("\0");
    // Include viteOptions so different build configs produce different hashes.
    hash.update(safeStringify(options.sharedViteOptions));
    hash.update("\0");
    hash.update(safeStringify(config.viteOptions));
    hash.update("\0");
    // Include subpath specifiers so adding/removing subpaths invalidates the cache.
    if (pkg.subpathInfo) {
      for (const sub of pkg.subpathInfo.subpaths) {
        hash.update(`sub:${sub.specifier}:${sub.entryPoint}`);
        hash.update("\0");
      }
    }
    return hash.digest("hex").slice(0, 32);
  }
}

/**
 * Serialises a value to a stable string for hashing.
 * Strips functions and silently handles circular references.
 */
function safeStringify(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  try {
    const seen = new WeakSet();
    return JSON.stringify(value, (_key, val) => {
      if (typeof val === "function") {
        return undefined;
      }
      if (typeof val === "object" && val !== null) {
        if (seen.has(val)) {
          return "[Circular]";
        }
        seen.add(val);
      }
      return val;
    });
  } catch {
    return "";
  }
}
