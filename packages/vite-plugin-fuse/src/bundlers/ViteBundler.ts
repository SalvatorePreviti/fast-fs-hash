/**
 * Vite/Rollup bundler — the default build engine.
 *
 * Uses Vite's `build()` API which delegates to Rollup under the hood.
 * Full compatibility with Vite/Rollup plugins, watch mode, subpath export
 * metadata via Rollup's `getModuleInfo`, and all `viteOptions` overrides.
 *
 * This is the most compatible but slowest bundler engine.  Choose
 * `"rolldown"` or `"esbuild"` for significantly faster builds when the
 * full Vite plugin ecosystem is not needed.
 *
 * @see BaseBundler
 * @see EsbuildBundler
 * @see RolldownBundler
 */

import type { Rollup } from "vite";
import { build as viteBuild } from "vite";
import type { FuseCache } from "../cache/FuseCache";
import { buildPackageConfig } from "../core/build-config";
import type { FusedPackage } from "../core/FusedPackage";
import { eventTypes } from "../events";
import type { BuildPackageOptions, FuseBundler, ProcessChunksResult } from "../types";
import { BaseBundler } from "./BaseBundler";

/**
 * Vite/Rollup bundler engine — the default, most compatible option.
 *
 * Uses Vite's full `build()` pipeline including all internal plugins,
 * Rollup's multi-pass optimizer, PostCSS, and the complete transform chain.
 *
 * **Strengths:**
 * - Full Vite/Rollup plugin support (`viteOptions.plugins` are honoured).
 * - Watch mode for incremental rebuilds during development.
 * - Subpath export metadata via Rollup's `getModuleInfo`.
 * - All `viteOptions` overrides are deep-merged.
 *
 * **Trade-offs:**
 * - Slowest of the three engines (~1.5× slower than esbuild/rolldown).
 *
 * @see {@link EsbuildBundler} for faster builds without Vite plugins.
 * @see {@link RolldownBundler} for faster builds with Rollup plugin compat.
 */
export class ViteBundler extends BaseBundler {
  public readonly name: FuseBundler = "vite";
  public readonly supportsWatch = true;

  public override async build(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    writeOutFiles: boolean
  ): Promise<ProcessChunksResult> {
    // buildPackageConfig assembles the full Vite config with all inherited
    // and per-package overrides, plus the capture plugin for build output.
    const useWatch = false; // watch is handled separately via execute override
    const { config, capture } = buildPackageConfig(pkg, options, useWatch);

    if (!writeOutFiles) {
      (config.build as Record<string, unknown>).write = false;
    }

    await viteBuild(config);

    // bundleResult is populated by the generateBundle capture plugin.
    // Extract inputFiles from the capture for cache validation.
    const br = pkg.bundleResult;
    return {
      bundleSize: br?.bundleSize ?? 0,
      moduleCount: br?.moduleCount ?? 0,
      loadResult: br?.loadResult ?? null,
      inputFiles: capture.inputFiles,
    };
  }

  /**
   * Override execute to handle the Vite-specific watch mode path.
   *
   * When `isWatch` is true, the Vite build returns a `RollupWatcher`
   * instead of a build result.  The watcher's `generateBundle` plugin
   * populates `bundleResult` on each rebuild cycle.
   */
  public override async execute(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    cache: FuseCache | null,
    isWatch: boolean
  ): Promise<void> {
    if (!isWatch) {
      return super.execute(pkg, options, cache, false);
    }

    // Watch mode: use the full Vite build with watch enabled.
    const owner = pkg.owner;
    const writeOutFiles = pkg.config.writeOutFiles ?? owner.options.writeOutFiles ?? false;
    const t0 = performance.now();
    const { config, capture } = buildPackageConfig(pkg, options, true);

    // Watch mode always writes to disk for the Rollup watcher lifecycle.
    // When writeOutFiles is disabled, the generateBundle capture plugin
    // still populates bundleResult in-memory.
    if (!writeOutFiles) {
      // Keep write: true for the watcher — Rollup needs disk output.
    }

    const result = await viteBuild(config);
    pkg.buildTime = performance.now() - t0;

    if (result && typeof result === "object" && "on" in result) {
      // Delegate watcher setup to FusedPackage which owns the watcher state
      // (bound handlers, detach logic, etc.)
      pkg.setupWatcher(result as Rollup.RollupWatcher);
    }

    // bundleResult is already populated by the generateBundle plugin.
    if (cache) {
      await cache.writeBundle(pkg, options, capture.inputFiles);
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
        true
      )
    );
  }
}
