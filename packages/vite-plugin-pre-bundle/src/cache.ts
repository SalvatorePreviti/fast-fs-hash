import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { type ResolvedConfig, version as VITE_VERSION } from "vite";
import { version as PACKAGE_VERSION } from "../package.json";
import type { BundledPackage } from "./bundled-package";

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
}

/** Options describing the current build environment, used for cache validation. */
export interface CacheOptions {
  root: string;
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
  public static readonly CACHE_VERSION: number = 1;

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
    return BundleCache._envTruthy("VITE_PRE_BUNDLE_CLEAR_CACHE");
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
    if (!existsSync(pkg.outfile)) {
      return false;
    }
    const metaPath = pkg.outfile + META_SUFFIX;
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

  // ── Protected helpers ──────────────────────────────────────────────────

  /**
   * Computes a stable hash of the configuration values that affect the build output.
   * Only hashes reliably serializable primitives — complex objects like InlineConfig
   * are intentionally excluded because JSON.stringify is fragile for objects
   * that may contain circular references, Maps, Sets, or functions.
   * Changes to viteOptions require clearing the cache manually or via `--clear-cache`.
   */
  protected computeConfigHash(pkg: BundledPackage, options: CacheOptions): string {
    const hash = createHash("sha256");
    hash.update(pkg.name);
    hash.update("\0");
    hash.update(pkg.entryPoint);
    hash.update("\0");
    // Sort externals for deterministic hashing regardless of declaration order.
    const externals = pkg.config.external;
    if (externals) {
      const sorted = [...externals].sort();
      for (let i = 0, len = sorted.length; i < len; ++i) {
        hash.update(sorted[i]);
        hash.update("\0");
      }
    }
    hash.update("\0");
    hash.update(String(options.resolvedConfig?.build?.sourcemap ?? true));
    hash.update("\0");
    // Include mode so dev/prod builds don't collide.
    hash.update(options.resolvedConfig?.mode ?? "production");
    hash.update("\0");
    hash.update(pkg.config.watch === true ? "watch" : "static");
    return hash.digest("hex").slice(0, 32);
  }

  // ── Private helpers ─────────────────────────────────────────────────

  private static _envTruthy(name: string): boolean {
    const val = process.env[name];
    return val !== undefined && val !== "" && val !== "0" && val !== "false";
  }
}
