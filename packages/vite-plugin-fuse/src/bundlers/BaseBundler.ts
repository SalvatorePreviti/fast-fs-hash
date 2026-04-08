/**
 * Abstract base class for fuse bundler engines.
 *
 * Provides a uniform interface for the three supported bundler backends
 * (`"vite"`, `"esbuild"`, `"rolldown"`).  Subclasses implement the
 * {@link build} method to produce a {@link ProcessChunksResult} from
 * a package's entry points and configuration.
 *
 * The base class also centralises the post-build bookkeeping that was
 * previously duplicated across each `executeBuild*` method in
 * {@link FusedPackage}: timing, `bundleResult` assignment, cache
 * writes, and event emission.
 *
 * @see ViteBundler
 * @see EsbuildBundler
 * @see RolldownBundler
 */

import type { FusedPackage } from "../core/FusedPackage";
import { eventTypes } from "../events";
import type { BuildPackageOptions, ProcessChunksResult } from "../types";

/**
 * Abstract bundler engine.
 *
 * Each concrete subclass wraps a specific build tool (Vite, esbuild, or
 * Rolldown) and exposes a single {@link build} method that produces a
 * {@link ProcessChunksResult}.
 *
 * Instances are created by {@link ViteFuse.createBundler} — one per
 * {@link FusedPackage}.  Shared resources (e.g. the lazily loaded
 * `rolldown` or `esbuild` module) are cached as static module-level
 * variables so they persist across instances.
 */
export abstract class BaseBundler {
  /**
   * Whether this bundler engine supports Rollup watch mode.
   *
   * The Vite and Rolldown bundlers return `true` — esbuild does not
   * expose a compatible watch API, so watch-mode builds fall back
   * to {@link ViteBundler}.
   */
  public abstract readonly supportsWatch: boolean;

  /**
   * Executes the build and returns the result.
   *
   * Subclasses must produce a {@link ProcessChunksResult} containing:
   * - `loadResult` — code + sourcemap for in-memory serving.
   * - `bundleSize` / `moduleCount` — build stats.
   * - `inputFiles` — sorted absolute paths for cache validation.
   *
   * @param pkg           The package being built.
   * @param options       Build options (root, resolvedConfig, sharedViteOptions).
   * @param writeOutFiles Whether to write the output to disk.
   * @returns Build result with code, sourcemap, stats, and input files.
   */
  public abstract build(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    writeOutFiles: boolean
  ): Promise<ProcessChunksResult>;

  /**
   * Executes the build: timing, result assignment, and event emission.
   * Cache write is handled by the caller via {@link FuseCache.run}.
   *
   * @param pkg      The package being built.
   * @param options  Build options.
   * @param isWatch  Whether this is a watch-mode build (only for Vite bundler).
   * @returns The input files collected during the build (for cache hashing).
   */
  public async execute(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    isWatch: boolean
  ): Promise<string[] | null> {
    const owner = pkg.owner;
    const writeOutFiles = pkg.config.writeOutFiles ?? owner.options.writeOutFiles ?? false;

    const t0 = performance.now();
    const result = await this.build(pkg, options, writeOutFiles);
    pkg.buildTime = performance.now() - t0;

    if (result.loadResult) {
      pkg.bundleResult = {
        loadResult: result.loadResult,
        bundleSize: result.bundleSize,
        moduleCount: result.moduleCount,
      };
    }

    const br = pkg.bundleResult;
    pkg.emit(
      new eventTypes.BundleLoadedEvent(
        owner,
        pkg,
        false,
        pkg.buildTime,
        br?.moduleCount ?? 0,
        br?.bundleSize ?? 0,
        isWatch
      )
    );

    return result.inputFiles ?? null;
  }
}
