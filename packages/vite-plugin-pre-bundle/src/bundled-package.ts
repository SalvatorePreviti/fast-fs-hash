import path from "node:path";
import type { PreBundlePackageConfig, PreBundlePackageInfo, SourceMapInput } from "./types";

/** Minimal interface for Rollup's watcher object. */
export interface RollupWatcher {
  on(event: string, handler: (event: unknown) => void): void;
  close(): void;
}

// Forward-declare to avoid circular imports.
// The actual type is imported lazily at runtime via the `owner` reference.
interface VitePreBundleRef {
  readonly server: import("vite").ViteDevServer | null;
}

/** Internal state for a resolved, buildable package. */
export class BundledPackage implements PreBundlePackageInfo {
  // ── Private fields ─────────────────────────────────────────────────

  private _watchChangeHandler: ((path: string) => void) | null = null;
  private _watchUnlinkHandler: ((path: string) => void) | null = null;
  private _needsInvalidation = false;

  // ── Public readonly ────────────────────────────────────────────────

  public readonly name: string;
  public readonly specifiers: string[];
  public readonly config: PreBundlePackageConfig;

  /**
   * Back-reference to the owning VitePreBundle instance.
   * Gives the package access to the server, logger, and configuration
   * without passing them through every method call.
   */
  public readonly owner: VitePreBundleRef;

  // ── Public mutable ─────────────────────────────────────────────────

  /** Entry point path — resolved to a full filesystem path during plugin setup. */
  public entryPoint: string;

  /** Absolute path to the output bundle — set once root is known via {@link resolveOutfile}. */
  public outfile = "";

  /** Cached bundle source code. Set after a successful build to avoid filesystem reads. */
  public bundleCode: string | null = null;

  /** Cached sourcemap from the build output. Passed through by `load()`. */
  public bundleMap: SourceMapInput | null = null;

  /** Size of the output bundle in bytes. Set after a successful build. */
  public bundleSize = 0;

  /** Number of source modules included in the bundle. Set after a successful build. */
  public moduleCount = 0;

  /** Whether at least one successful build has completed. */
  public built = false;

  /** Shared promise for the in-flight build. Concurrent callers coalesce on this. */
  public buildPromise: Promise<void> | null = null;

  /** Source files being watched in watch mode. */
  public watchedFiles: Set<string> | null = null;

  /** Active Rollup watcher for incremental rebuilds. */
  public rollupWatcher: RollupWatcher | null = null;

  // ── Constructor ────────────────────────────────────────────────────

  public constructor(config: PreBundlePackageConfig, owner: VitePreBundleRef) {
    this.config = config;
    this.owner = owner;
    this.name = config.name;
    this.entryPoint = config.entryPoint ?? config.name;
    this.specifiers = this.buildSpecifiers(config);
  }

  // ── Public methods ─────────────────────────────────────────────────

  /** Resolves the output file path once the project root is known. */
  public resolveOutfile(root: string, cacheDir: string | undefined, cachePrefix?: string | undefined): void {
    const safeName = this.buildSafeName();
    const prefix = cachePrefix ?? "";
    const dir = cacheDir ?? path.join(root, "node_modules", ".cache", "vite-pre-bundle");
    this.outfile = path.join(dir, `${prefix}${safeName}.mjs`);
  }

  /**
   * Invalidates this package's module in the dev server's module graph.
   * If a build is in progress, defers invalidation until the build completes
   * (via {@link flushInvalidation}) so the server never sees stale code.
   */
  public invalidate(): void {
    if (this.buildPromise) {
      this._needsInvalidation = true;
      return;
    }
    this.doInvalidate();
  }

  /**
   * Called after a build completes to flush any deferred invalidation.
   * Should be called by the plugin after `buildPromise` resolves.
   */
  public flushInvalidation(): void {
    if (!this._needsInvalidation) {
      return;
    }
    this._needsInvalidation = false;
    this.doInvalidate();
  }

  /**
   * Registers file watchers on the dev server for this package.
   * Watched files trigger invalidation on change/unlink.
   * Safe to call multiple times — handlers are attached only once.
   */
  public registerWatchers(server: import("vite").ViteDevServer): void {
    const watcher = server.watcher;
    if (this.watchedFiles) {
      for (const file of this.watchedFiles) {
        watcher.add(file);
      }
    }

    if (!this._watchChangeHandler) {
      this._watchChangeHandler = (changedPath: string) => {
        if (!this.watchedFiles?.has(changedPath)) {
          return;
        }
        this.invalidate();
      };
      this._watchUnlinkHandler = (deletedPath: string) => {
        if (!this.watchedFiles?.has(deletedPath)) {
          return;
        }
        this.watchedFiles.delete(deletedPath);
        this.invalidate();
      };
      watcher.on("change", this._watchChangeHandler);
      watcher.on("unlink", this._watchUnlinkHandler);
    }

    this.invalidate();
  }

  /**
   * Detaches file watchers from the dev server for this package.
   * Called during {@link dispose} and by the plugin's own dispose method.
   */
  public detachWatchers(server: import("vite").ViteDevServer | null): void {
    const watcher = server?.watcher;
    if (watcher && this._watchChangeHandler) {
      watcher.off("change", this._watchChangeHandler);
      if (this._watchUnlinkHandler) {
        watcher.off("unlink", this._watchUnlinkHandler);
      }
    }
    this._watchChangeHandler = null;
    this._watchUnlinkHandler = null;
  }

  /**
   * Extracts and stores code, sourcemap, bundle size and module count from the Rollup build output.
   * Returns the list of absolute input file paths (for cache metadata).
   */
  public applyBuildResult(result: unknown): string[] {
    if (!result || typeof result !== "object" || "on" in result) {
      return [];
    }
    const inputFiles: string[] = [];
    let bundleSize = 0;
    let moduleCount = 0;
    const outputs = Array.isArray(result) ? result : [result];
    for (const rollupOutput of outputs) {
      const chunks = (
        rollupOutput as { output?: { type: string; code?: string; map?: unknown; modules?: Record<string, unknown> }[] }
      ).output;
      if (chunks) {
        const counts = this.processChunks(chunks, inputFiles);
        bundleSize += counts.size;
        moduleCount += counts.modules;
      }
    }
    this.bundleSize = bundleSize;
    this.moduleCount = moduleCount;
    return inputFiles;
  }

  /** Tears down watchers and cached state. Safe to call multiple times. */
  public dispose(): void {
    this._needsInvalidation = false;
    this.detachWatchers(null);
    if (this.rollupWatcher) {
      this.rollupWatcher.close();
      this.rollupWatcher = null;
    }
    this.bundleCode = null;
    this.bundleMap = null;
    this.bundleSize = 0;
    this.moduleCount = 0;
    this.watchedFiles = null;
  }

  /**
   * Marks this package as dirty so it will be rebuilt on next access.
   * Clears cached code and build state, then invalidates the module in the
   * dev server's module graph so any active consumers receive the new code.
   */
  public markDirty(): void {
    this.built = false;
    this.buildPromise = null;
    this.bundleCode = null;
    this.bundleMap = null;
    this.invalidate();
  }

  // ── Protected methods ──────────────────────────────────────────────

  /**
   * Builds a filesystem-safe name from the package name.
   * Override to customise output file naming.
   */
  protected buildSafeName(): string {
    return this.name.replace(/[@/]/g, "_").replace(/^_+/, "");
  }

  /**
   * Builds the list of import specifiers this package responds to.
   * Override to customise which specifiers route to this bundle.
   */
  protected buildSpecifiers(config: PreBundlePackageConfig): string[] {
    return config.aliases?.length ? [...config.aliases] : [config.name];
  }

  /** Immediately invalidates this module in the server module graph. */
  protected doInvalidate(): void {
    const server = this.owner.server;
    if (!server) {
      return;
    }
    const mod = server.moduleGraph.getModuleById(this.outfile);
    if (mod) {
      server.moduleGraph.invalidateModule(mod);
    }
  }

  /** Processes output chunks, extracting code/map and collecting input files. */
  protected processChunks(
    chunks: { type: string; code?: string; map?: unknown; modules?: Record<string, unknown> }[],
    inputFiles: string[]
  ): { size: number; modules: number } {
    let size = 0;
    let modules = 0;
    for (let i = 0, len = chunks.length; i < len; ++i) {
      const chunk = chunks[i];
      if (chunk.type !== "chunk") {
        continue;
      }
      if (chunk.code) {
        size += chunk.code.length;
        if (this.bundleCode === null) {
          this.bundleCode = chunk.code;
          this.bundleMap = (chunk.map as SourceMapInput | null) ?? null;
        }
      }
      if (chunk.modules) {
        modules += this.collectInputFiles(chunk.modules, inputFiles);
      }
    }
    return { size, modules };
  }

  /** Collects non-virtual input file paths from a chunk's module map. Returns total module count. */
  protected collectInputFiles(modules: Record<string, unknown>, inputFiles: string[]): number {
    const keys = Object.keys(modules);
    for (let i = 0, len = keys.length; i < len; ++i) {
      if (keys[i][0] !== "\0") {
        inputFiles.push(path.resolve(keys[i]));
      }
    }
    return keys.length;
  }
}
