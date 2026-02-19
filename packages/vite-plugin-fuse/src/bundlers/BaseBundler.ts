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

import type { Rollup } from "vite";
import type { FuseCache } from "../cache/FuseCache";
import { buildExternalFn } from "../core/build-config";
import type { FusedPackage } from "../core/FusedPackage";
import { eventTypes } from "../events";
import type { BuildPackageOptions, FuseBundler, ProcessChunksResult } from "../types";

/**
 * Abstract bundler engine.
 *
 * Each concrete subclass wraps a specific build tool (Vite, esbuild, or
 * Rolldown) and exposes a single {@link build} method that produces a
 * {@link ProcessChunksResult}.
 *
 * Instances are created by {@link ViteFuse.createBundler} and stored on
 * each {@link FusedPackage} for its lifetime.
 */
export abstract class BaseBundler {
  /**
   * The bundler engine identifier.
   *
   * - `"vite"` — full Vite/Rollup pipeline (default).
   * - `"esbuild"` — esbuild direct build, ~1.5× faster than Vite.
   * - `"rolldown"` — Rolldown's Rollup-compatible API, ~1.5× faster than Vite.
   */
  abstract readonly name: FuseBundler;

  /**
   * Whether this bundler engine supports Rollup watch mode.
   *
   * Only the Vite bundler returns `true` — esbuild and Rolldown do not
   * expose a compatible watch API, so watch-mode builds always fall back
   * to {@link ViteBundler}.
   */
  abstract readonly supportsWatch: boolean;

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
  abstract build(pkg: FusedPackage, options: BuildPackageOptions, writeOutFiles: boolean): Promise<ProcessChunksResult>;

  /**
   * Compiles the layered external callback for a package build.
   *
   * Merges per-package → global → default-external. Shared across all
   * bundler engines; subclasses may cast the return type as needed.
   */
  protected buildExternalFn(pkg: FusedPackage): Rollup.ExternalOption {
    return buildExternalFn(pkg.config.external, pkg.owner.options.external);
  }

  /**
   * Executes the full build lifecycle: timing, build, result assignment,
   * cache write, and event emission.
   *
   * Called by {@link FusedPackage.executeBuild} after resolving the bundler
   * instance.  This centralises the post-build bookkeeping that was
   * previously duplicated across each `executeBuild*` method.
   *
   * @param pkg           The package being built.
   * @param options       Build options.
   * @param cache         Cache instance, or `null` when caching is disabled.
   * @param isWatch       Whether this is a watch-mode build (only for Vite bundler).
   */
  async execute(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    cache: FuseCache | null,
    isWatch: boolean
  ): Promise<void> {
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

    if (cache) {
      await cache.writeBundle(pkg, options, result.inputFiles);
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
  }
}
