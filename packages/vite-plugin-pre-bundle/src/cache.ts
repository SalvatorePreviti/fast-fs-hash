import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import type { InlineConfig, ResolvedConfig } from "vite";
import { version as VITE_VERSION } from "vite";
import { version as PACKAGE_VERSION } from "../package.json";
import type { BundledPackage } from "./bundled-package";
import { _envTruthy, _isProcessAlive } from "./utils";

// ── Cache metadata ──────────────────────────────────────────────────────────

interface CacheMetadata {
  /** Numeric cache format version, incremented manually on breaking cache changes. */
  cacheVersion: number;
  /** Plugin package version (from package.json). */
  packageVersion: string;
  /** Vite version used to produce the cached output. */
  viteVersion: string;
  configHash: string;
  inputFiles: Record<string, number>; // relative path (from root) → mtimeMs
  /** Subpath export metadata for proxy code generation on cache hit. */
  subpaths?:
    | Array<{
        specifier: string;
        exportNames: string[];
        liveBindingExports?: string[];
        hasDefaultExport: boolean;
        isMainEntry?: boolean;
      }>
    | undefined;
}

/** Options describing the current build environment, used for cache validation. */
export interface CacheOptions {
  root: string;
  sharedViteOptions: InlineConfig | undefined;
  resolvedConfig: ResolvedConfig | null;
}

const META_SUFFIX = ".meta.json";

const DEFAULT_CACHE_SUBDIR = path.join("node_modules", ".cache", "vite-pre-bundle");

/**
 * Manages disk caching of pre-bundled output files.
 *
 * All public methods are virtual — subclass and override to customise caching
 * behaviour (e.g. remote caches, custom invalidation strategies).
 *
 * Instantiate via the plugin constructor or standalone:
 * ```ts
 * const cache = new BundleCache(true);            // enabled, default dir
 * const cache = new BundleCache(false);           // disabled
 * const cache = new BundleCache(true, '/my/dir'); // enabled, custom dir
 * ```
 */
export class BundleCache {
  /** Numeric cache format version. Increment this to force cache invalidation on structural changes. */
  public static readonly CACHE_VERSION: number = 4;

  /** Plugin package version from package.json. */
  public static readonly PACKAGE_VERSION: string = PACKAGE_VERSION;

  /** Vite version detected at runtime. */
  public static readonly VITE_VERSION: string = VITE_VERSION;

  /** Whether disk caching is active. When `false`, bundles are always rebuilt. */
  public readonly enabled: boolean;

  /**
   * Custom cache directory, or `undefined` to use the default
   * (`node_modules/.cache/vite-pre-bundle` under the project root).
   */
  public readonly dir: string | undefined;

  /**
   * @param enabled Whether disk caching is active.
   * @param dir Custom cache directory, or `undefined` for the default location.
   */
  public constructor(enabled: boolean, dir?: string | undefined) {
    this.enabled = enabled;
    this.dir = dir;
  }

  /**
   * Returns `true` if the cache should be forcefully cleared on this run.
   *
   * Checks:
   * - `--clear-cache` in `process.argv`
   * - `VITE_PRE_BUNDLE_CLEAR_CACHE` environment variable (truthy)
   */
  public shouldClearCache(): boolean {
    if (process.argv.includes("--clear-cache")) {
      return true;
    }
    return _envTruthy("VITE_PRE_BUNDLE_CLEAR_CACHE");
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
  public isValid(pkg: BundledPackage, options: CacheOptions): boolean {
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
      if (
        meta.cacheVersion !== BundleCache.CACHE_VERSION ||
        meta.packageVersion !== BundleCache.PACKAGE_VERSION ||
        meta.viteVersion !== BundleCache.VITE_VERSION
      ) {
        return false;
      }
      if (meta.configHash !== this.computeConfigHash(pkg, options)) {
        return false;
      }
      for (const [relPath, mtime] of Object.entries(meta.inputFiles)) {
        try {
          if (statSync(path.resolve(options.root, relPath)).mtimeMs !== mtime) {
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
  public writeMetadata(pkg: BundledPackage, options: CacheOptions, inputFiles: string[]): void {
    if (!this.enabled) {
      return;
    }
    const files: Record<string, number> = {};
    for (let i = 0, len = inputFiles.length; i < len; ++i) {
      try {
        files[path.relative(options.root, inputFiles[i])] = statSync(inputFiles[i]).mtimeMs;
      } catch {}
    }
    const meta: CacheMetadata = {
      cacheVersion: BundleCache.CACHE_VERSION,
      packageVersion: BundleCache.PACKAGE_VERSION,
      viteVersion: BundleCache.VITE_VERSION,
      configHash: this.computeConfigHash(pkg, options),
      inputFiles: files,
      subpaths:
        pkg.subpaths.length > 0 || pkg.mainSubpath
          ? [
              ...(pkg.mainSubpath
                ? [
                    {
                      specifier: pkg.mainSubpath.specifier,
                      exportNames: pkg.mainSubpath.exportNames,
                      hasDefaultExport: pkg.mainSubpath.hasDefaultExport,
                      isMainEntry: true,
                    },
                  ]
                : []),
              ...pkg.subpaths.map((s) => ({
                specifier: s.specifier,
                exportNames: s.exportNames,
                liveBindingExports: s.liveBindingExports,
                hasDefaultExport: s.hasDefaultExport,
              })),
            ]
          : undefined,
    };
    try {
      writeFileSync(pkg.outfile + META_SUFFIX, JSON.stringify(meta), "utf8");
    } catch {}
  }

  /** Deletes the metadata file for a package (used when entering watch mode). */
  public deleteMetadata(pkg: BundledPackage): void {
    try {
      rmSync(pkg.outfile + META_SUFFIX, { force: true });
    } catch {}
  }

  /**
   * Loads subpath export metadata from the cache metadata file.
   * Populates export names and default-export flags on the package's
   * {@link BundledPackage.subpaths} and {@link BundledPackage.mainSubpath}
   * entries so proxy code can be generated without rebuilding.
   */
  public loadSubpathMetadata(pkg: BundledPackage): void {
    const metaPath = pkg.outfile + META_SUFFIX;
    try {
      const meta: CacheMetadata = JSON.parse(readFileSync(metaPath, "utf8"));
      if (meta.subpaths) {
        for (const cached of meta.subpaths) {
          if (cached.isMainEntry && pkg.mainSubpath) {
            pkg.mainSubpath.hasDefaultExport = cached.hasDefaultExport;
            continue;
          }
          const sub = pkg.subpathMap.get(cached.specifier);
          if (sub) {
            sub.exportNames = cached.exportNames;
            sub.liveBindingExports = cached.liveBindingExports ?? [];
            sub.hasDefaultExport = cached.hasDefaultExport;
          }
        }
      }
    } catch {}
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
  protected computeConfigHash(pkg: BundledPackage, options: CacheOptions): string {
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
    hash.update(config.subpaths === true ? "subpaths" : "no-subpaths");
    hash.update("\0");
    // Include viteOptions so different build configs produce different hashes.
    hash.update(safeStringify(options.sharedViteOptions));
    hash.update("\0");
    hash.update(safeStringify(config.viteOptions));
    hash.update("\0");
    // Include subpath specifiers so adding/removing subpaths invalidates the cache.
    for (const sub of pkg.subpaths) {
      hash.update(`sub:${sub.specifier}:${sub.entryPoint}`);
      hash.update("\0");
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
