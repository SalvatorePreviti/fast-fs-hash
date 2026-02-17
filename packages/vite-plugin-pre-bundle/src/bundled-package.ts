import { existsSync } from "node:fs";
import path from "node:path";
import { WatchRebuildFailedMessage, WatchRebuildMessage } from "./messages";
import type {
  OutputAsset,
  OutputChunk,
  PreBundlePackageConfig,
  PreBundlePackageInfo,
  ProcessChunksResult,
  RollupOutput,
  RollupWatcher,
  SourceMapInput,
  SubpathExportInfo,
} from "./types";
import type { VitePreBundle } from "./vite-pre-bundle";

/** Internal state for a resolved, buildable package. */
export class BundledPackage implements PreBundlePackageInfo {
  // ── Private fields ─────────────────────────────────────────────────

  private _boundWatchChange: ((path: string) => void) | null = null;
  private _boundWatchUnlink: ((path: string) => void) | null = null;
  private _watcherEventHandler: ((event: unknown) => void) | null = null;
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
  public readonly owner: VitePreBundle;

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

  /** Duration of the last build in milliseconds. Set after a successful build. */
  public buildTime = 0;

  /** Whether at least one successful build has completed. */
  public built = false;

  /** Shared promise for the in-flight build. Concurrent callers coalesce on this. */
  public buildPromise: Promise<void> | null = null;

  /** Source files being watched in watch mode. */
  public watchedFiles: Set<string> | null = null;

  /** Active Rollup watcher for incremental rebuilds. */
  public watcher: RollupWatcher | null = null;

  /** Resolved subpath exports (populated during package resolution). */
  public subpaths: SubpathExportInfo[] = [];

  /** Map from subpath import specifier → SubpathExportInfo. */
  public subpathMap: Map<string, SubpathExportInfo> = new Map();

  /** The main entry SubpathExportInfo — present when subpath bundling is active. */
  public mainSubpath: SubpathExportInfo | null = null;

  /** Whether subpath export support is enabled for this package. @see PreBundlePackageConfig.subpaths */
  public readonly subpathsEnabled: boolean;

  /**
   * In-memory cache of generated proxy module code keyed by import specifier.
   * Avoids re-generating the same proxy string on every `loadBundle()` call.
   * Invalidated (cleared) whenever a rebuild completes.
   */
  public proxyCache: Map<string, string> = new Map();

  // ── Constructor ────────────────────────────────────────────────────

  public constructor(owner: VitePreBundle, config: PreBundlePackageConfig) {
    this.owner = owner;
    this.config = config;
    this.name = config.name;
    this.entryPoint = config.entryPoint ?? config.name;
    this.subpathsEnabled = config.subpaths === true;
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
   * Marks this package as successfully built.
   * Sets {@link built} to `true` and flushes any deferred invalidation.
   * Called by the plugin after a build completes.
   */
  public markBuilt(): void {
    this.built = true;
    this.flushInvalidation();
  }

  /**
   * Marks a build as failed, allowing a retry on next access.
   * Clears the in-flight {@link buildPromise} and flushes deferred invalidation.
   * Called by the plugin when a build errors.
   */
  public markBuildFailed(): void {
    this.buildPromise = null;
    this.flushInvalidation();
  }

  /**
   * Registers file watchers on the dev server for this package.
   * Watched files trigger invalidation on change/unlink.
   * Safe to call multiple times — handlers are attached only once.
   */
  public registerWatchers(server: import("vite").ViteDevServer): void {
    const watcher = server.watcher;
    const { watchedFiles } = this;
    if (watchedFiles) {
      for (const file of watchedFiles) {
        watcher.add(file);
      }
    }

    let boundChange = this._boundWatchChange;
    if (!boundChange) {
      boundChange = this.handleWatchChange.bind(this);
      this._boundWatchChange = boundChange;
    }
    let boundUnlink = this._boundWatchUnlink;
    if (!boundUnlink) {
      boundUnlink = this.handleWatchUnlink.bind(this);
      this._boundWatchUnlink = boundUnlink;
    }
    watcher.on("change", boundChange);
    watcher.on("unlink", boundUnlink);

    this.invalidate();
  }

  /**
   * Detaches all watchers: dev server file watchers, Rollup watcher event
   * handler, and closes the Rollup watcher itself.
   * Called during {@link dispose} and safe to call multiple times.
   */
  public detachWatchers(): void {
    const devWatcher = this.owner.devServer?.watcher;
    if (devWatcher) {
      const { _boundWatchChange, _boundWatchUnlink } = this;
      if (_boundWatchChange) {
        devWatcher.off("change", _boundWatchChange);
      }
      if (_boundWatchUnlink) {
        devWatcher.off("unlink", _boundWatchUnlink);
      }
    }
    const rollupWatcher = this.watcher;
    if (rollupWatcher) {
      this.watcher = null;
      const eventHandler = this._watcherEventHandler;
      if (eventHandler) {
        this._watcherEventHandler = null;
        rollupWatcher.off("event", eventHandler);
      }
      rollupWatcher.close();
    }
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
      const chunks = (rollupOutput as RollupOutput).output;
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

  /**
   * Attaches a Rollup watcher to this package and forwards rebuild events.
   * On each successful rebuild, clears cached code/map and re-registers
   * file watchers with the dev server.
   */
  public setupWatcher(watcher: RollupWatcher): void {
    this.watcher = watcher;
    this.watchedFiles = this.collectWatchedFiles();

    const server = this.owner.devServer;
    if (server) {
      this.registerWatchers(server);
    }

    let watcherEventHandler = this._watcherEventHandler;
    if (!watcherEventHandler) {
      watcherEventHandler = this.handleWatcherEvent.bind(this);
      this._watcherEventHandler = watcherEventHandler;
    }
    watcher.on("event", watcherEventHandler);
  }

  /** Tears down watchers and cached state. Safe to call multiple times. */
  public dispose(): void {
    this._needsInvalidation = false;
    this.detachWatchers();
    this.resetBuildState();
    this.watchedFiles = null;
  }

  /**
   * Forces a full rebuild on next access.
   * Clears cached code, build state, and metrics, then invalidates the module
   * in the dev server's module graph so any active consumers receive the new code.
   */
  public forceRebuild(): void {
    this.resetBuildState();
    this.invalidate();
  }

  /**
   * Resets build-related state so the package appears unbuilt.
   * Called by {@link forceRebuild} and {@link dispose}.
   * Override to clear additional custom state.
   */
  protected resetBuildState(): void {
    this.built = false;
    this.buildPromise = null;
    this.bundleCode = null;
    this.bundleMap = null;
    this.bundleSize = 0;
    this.moduleCount = 0;
    this.buildTime = 0;
    // Clear subpath export metadata so it's re-collected on next build
    for (const sub of this.subpaths) {
      sub.exportNames = [];
      sub.hasDefaultExport = false;
      sub.liveBindingExports = [];
    }
    this.proxyCache.clear();
    const main = this.mainSubpath;
    if (main) {
      main.exportNames = [];
      main.hasDefaultExport = false;
    }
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

  /**
   * Handles a file change event from the dev server watcher.
   * Invalidates the package if the changed file is in the watched set.
   * Override to add custom change handling.
   */
  protected handleWatchChange(changedPath: string): void {
    if (this.watchedFiles?.has(changedPath)) {
      this.invalidate();
    }
  }

  /**
   * Handles a file unlink event from the dev server watcher.
   * Removes the file from the watched set and invalidates the package.
   * Override to add custom unlink handling.
   */
  protected handleWatchUnlink(deletedPath: string): void {
    if (this.watchedFiles?.delete(deletedPath)) {
      this.invalidate();
    }
  }

  /**
   * Handles Rollup watcher events during watch mode.
   * Called on each watcher event — clears cached code on successful rebuild
   * and re-registers file watchers with the dev server.
   * Override to add custom rebuild behaviour.
   */
  protected handleWatcherEvent(rawEvent: unknown): void {
    const event = rawEvent as { code: string; error?: Error };
    const owner = this.owner;
    if (event.code === "END") {
      // Clear cached code/map so load() re-reads the rebuilt file from disk
      this.bundleCode = null;
      this.bundleMap = null;
      this.proxyCache.clear();
      this.watchedFiles = this.collectWatchedFiles();
      const srv = owner.devServer;
      if (srv) {
        this.registerWatchers(srv);
      }
      owner.logger.log(new WatchRebuildMessage(this.name));
    } else if (event.code === "ERROR" && event.error) {
      owner.logger.log(new WatchRebuildFailedMessage(this.name, event.error));
    }
  }

  /**
   * Resolves the entry point to an absolute path and collects all files
   * that should be watched for changes. Override to add custom watched files.
   */
  protected collectWatchedFiles(): Set<string> {
    const files = new Set<string>();
    const entryAbs = path.resolve(this.owner.root, this.entryPoint);
    if (existsSync(entryAbs)) {
      files.add(entryAbs);
    }
    return files;
  }

  /** Immediately invalidates this module in the server module graph. */
  protected doInvalidate(): void {
    const moduleGraph = this.owner.devServer?.moduleGraph;
    if (moduleGraph) {
      const mod = moduleGraph.getModuleById(this.outfile);
      if (mod) {
        moduleGraph.invalidateModule(mod);
      }
    }
  }

  /** Processes output chunks, extracting code/map and collecting input files. */
  protected processChunks(chunks: (OutputChunk | OutputAsset)[], inputFiles: string[]): ProcessChunksResult {
    let size = 0;
    let modules = 0;
    for (let i = 0, len = chunks.length; i < len; ++i) {
      const outputChunk = chunks[i];
      if (outputChunk.type !== "chunk") {
        continue;
      }
      const { code, map, modules: chunkModules } = outputChunk;
      if (code) {
        size += code.length;
        if (this.bundleCode === null) {
          this.bundleCode = code;
          this.bundleMap = (map as SourceMapInput | null) ?? null;
        }
      }
      if (chunkModules) {
        modules += this.collectInputFiles(chunkModules, inputFiles);
      }
    }
    return { size, modules };
  }

  /** Collects non-virtual input file paths from a chunk's module map. Returns total module count. */
  protected collectInputFiles(modules: Record<string, unknown>, inputFiles: string[]): number {
    const keys = Object.keys(modules);
    for (let i = 0, len = keys.length; i < len; ++i) {
      const key = keys[i];
      if (key[0] !== "\0") {
        inputFiles.push(path.resolve(key));
      }
    }
    return keys.length;
  }
}
