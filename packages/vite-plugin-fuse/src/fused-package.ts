import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Rollup } from "vite";
import type { FuseDebugEvent, FuseEvent } from "./events";
import { eventTypes } from "./events";
import { FusedPackageSubpaths } from "./fused-package-subpaths";
import type { FuseLogLevel } from "./logger";
import { findNearestPackageJson, generateSubpathProxyCode, hasTreeShake, resolveExportTarget } from "./subpath-exports";
import type { FusePackageConfig, FusePackageInfo, ProcessChunksResult, SubpathExportInfo } from "./types";
import type { ViteFuse } from "./vite-fuse";
import { _VIRTUAL_PREFIX } from "./vite-fuse";

/** Internal state for a resolved, buildable package. */
export class FusedPackage implements FusePackageInfo {
  // ── Private fields ─────────────────────────────────────────────────

  private _boundWatchChange: ((path: string) => void) | null = null;
  private _boundWatchUnlink: ((path: string) => void) | null = null;
  private _watcherEventHandler: ((event: unknown) => void) | null = null;
  private _needsInvalidation = false;
  private _logLevel: FuseLogLevel = "info";
  private _onEvent: ((event: FuseEvent) => void) | undefined = undefined;
  private _resolvedEntryPoint: string | null = null;
  private _resolvedEntryPoints: string[] | null = null;

  // ── Public readonly ────────────────────────────────────────────────

  public readonly name: string;
  public readonly specifiers: string[];
  public readonly config: FusePackageConfig;

  /**
   * Back-reference to the owning ViteFuse instance.
   * Gives the package access to the server, logger, and configuration
   * without passing them through every method call.
   */
  public readonly owner: ViteFuse;

  // ── Public mutable ─────────────────────────────────────────────────

  /**
   * Primary entry point path. When the config specifies multiple entry
   * points, this is the first element.
   */
  public entryPoint: string;

  /**
   * All entry point paths. When a single entry point is configured, this
   * is a one-element array identical to {@link entryPoint}.
   */
  public entryPoints: string[];

  /** Returns the primary entry point as an absolute path, resolving against the project root if needed. Cached after first call. */
  public get resolvedEntryPoint(): string {
    let resolved = this._resolvedEntryPoint;
    if (resolved === null) {
      const ep = this.entryPoint;
      resolved = path.isAbsolute(ep) ? ep : path.resolve(this.owner.root, ep);
      this._resolvedEntryPoint = resolved;
    }
    return resolved;
  }

  /** Returns all entry points as absolute paths. Cached after first call. */
  public get resolvedEntryPoints(): string[] {
    let resolved = this._resolvedEntryPoints;
    if (resolved === null) {
      const root = this.owner.root;
      resolved = this.entryPoints.map((ep) => (path.isAbsolute(ep) ? ep : path.resolve(root, ep)));
      this._resolvedEntryPoints = resolved;
    }
    return resolved;
  }

  /** Absolute path to the output bundle — set once root is known via {@link resolveOutfile}. */
  public outfile = "";

  /** Cached bundle source code. Set after a successful build to avoid filesystem reads. */
  public bundleCode: string | null = null;

  /** Cached sourcemap from the build output. Passed through by `load()`. */
  public bundleMap: Rollup.SourceMapInput | null = null;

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
  public watcher: Rollup.RollupWatcher | null = null;

  /** Resolved subpath export state (subpath list, specifier map, proxy cache, bundling plugin). */
  public subpathInfo: FusedPackageSubpaths | null = null;

  /**
   * Log level for this package. Initialized from the owner's logger.
   * Changing this recomputes {@link _emitDebug}.
   */
  public get logLevel(): FuseLogLevel {
    return this._logLevel;
  }

  public set logLevel(value: FuseLogLevel) {
    this._logLevel = value;
    this._updateEmitDebug();
  }

  /**
   * Optional event handler for events related to this package.
   * Called by {@link ViteFuse.emit} when the event's {@link FuseEvent.pkg}
   * matches this package. Setting this recomputes {@link _emitDebug}.
   */
  public get onEvent(): ((event: FuseEvent) => void) | undefined {
    return this._onEvent;
  }

  public set onEvent(handler: ((event: FuseEvent) => void) | undefined) {
    this._onEvent = handler;
    this._updateEmitDebug();
  }

  /**
   * Fast path for debug-level event emission.
   * Non-null when {@link logLevel} is `"debug"` or an {@link onEvent} handler is
   * registered; `null` otherwise, so callers can skip event construction entirely.
   * @internal
   */
  public _emitDebug: ((event: FuseDebugEvent) => void) | null = null;

  // ── Constructor ────────────────────────────────────────────────────

  public constructor(owner: ViteFuse, config: FusePackageConfig) {
    this.owner = owner;
    this._logLevel = owner.logger.logLevel;
    this.config = config;
    this.name = config.name;
    const ep = config.entryPoint;
    if (Array.isArray(ep)) {
      this.entryPoint = ep[0] ?? config.name;
      this.entryPoints = ep.length > 0 ? [...ep] : [config.name];
    } else {
      this.entryPoint = ep ?? config.name;
      this.entryPoints = [this.entryPoint];
    }
    this.specifiers = this.buildSpecifiers(config);
    this._updateEmitDebug();
  }

  // ── Public methods ─────────────────────────────────────────────────

  /**
   * Resolves entry points using Node's `require.resolve`.
   * For bare package names (no entryPoint configured), resolves via the package name.
   * For arrays, resolves each entry. Absolute paths are kept as-is.
   * @returns `true` if resolution succeeded, `false` if the package should be skipped.
   */
  public resolveEntryPoints(req: NodeRequire): boolean {
    const cfg = this.config;
    if (!cfg.entryPoint) {
      try {
        this.entryPoint = req.resolve(cfg.name);
        this.entryPoints = [this.entryPoint];
      } catch {
        this.owner.emit(new eventTypes.ResolveFailedEvent(this.owner, this));
        return false;
      }
    } else if (Array.isArray(cfg.entryPoint)) {
      const entries: string[] = [];
      for (let j = 0, elen = cfg.entryPoint.length; j < elen; ++j) {
        const ep = cfg.entryPoint[j];
        if (path.isAbsolute(ep)) {
          entries.push(ep);
        } else {
          try {
            entries.push(req.resolve(ep));
          } catch {
            this.owner.emit(new eventTypes.ResolveFailedEvent(this.owner, this));
            return false;
          }
        }
      }
      if (entries.length === 0) {
        return false;
      }
      this.entryPoint = entries[0];
      this.entryPoints = entries;
    }
    return true;
  }

  /**
   * Discovers subpath exports for this package by reading its `package.json` `exports` field.
   * Sets {@link subpathInfo} with subpath list, specifier map, and bundling plugin.
   *
   * Errors are caught and logged — the package will still build without subpath support.
   * Subpath bundling is skipped entirely when treeshake is explicitly enabled.
   */
  public resolveSubpaths(): void {
    try {
      this._resolveSubpathsCore();
    } catch (err) {
      this.owner.emit(new eventTypes.SubpathDiscoveryFailedEvent(this.owner, this, err));
      this.subpathInfo = null;
    }
  }

  /** Core implementation of subpath discovery, wrapped by {@link resolveSubpaths} for error safety. */
  private _resolveSubpathsCore(): void {
    const subpathsCfg = this.config.subpaths;
    if (subpathsCfg !== true && !(Array.isArray(subpathsCfg) && subpathsCfg.length > 0)) {
      return;
    }

    const entryPoint = this.resolvedEntryPoint;

    // Skip subpath bundling when tree-shaking is explicitly enabled.
    if (hasTreeShake(this.config.viteOptions) || hasTreeShake(this.owner.options.viteOptions)) {
      return;
    }

    const subpathFilter = Array.isArray(subpathsCfg) ? new Set(subpathsCfg) : null;
    const si = new FusedPackageSubpaths(this, subpathFilter);
    this.subpathInfo = si;

    // When subpaths is true but subpathsPackageExports is not enabled,
    // only set up the main entry proxy without reading the exports field.
    if (subpathsCfg === true && !this.config.subpathsPackageExports) {
      this._setMainEntryOnly(si, entryPoint);
      return;
    }

    const pkgJsonPath = findNearestPackageJson(entryPoint);
    if (!pkgJsonPath) {
      this._setMainEntryOnly(si, entryPoint);
      return;
    }

    let pkgJson: Record<string, unknown>;
    try {
      pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    } catch (err) {
      this.owner.emit(new eventTypes.PackageJsonParseFailedEvent(this.owner, this, pkgJsonPath, err));
      this._setMainEntryOnly(si, entryPoint);
      return;
    }

    // Only discover subpath exports for ESM packages.
    if (pkgJson.type !== "module") {
      return;
    }

    const exportsField = pkgJson.exports;
    if (!exportsField || typeof exportsField !== "object" || Array.isArray(exportsField)) {
      this._setMainEntryOnly(si, entryPoint);
      return;
    }

    this._parseExportsField(si, exportsField as Record<string, unknown>, entryPoint, path.dirname(pkgJsonPath));
  }

  /**
   * Parses subpath export entries from a `package.json` `exports` object.
   * Populates the subpath list and specifier map on the given {@link FusedPackageSubpaths}.
   * The main entry (".") is always the first element.
   */
  private _parseExportsField(
    si: FusedPackageSubpaths,
    exportsField: Record<string, unknown>,
    entryPoint: string,
    pkgDir: string
  ): void {
    const { name, specifiers } = this;
    const subpathFilter = si.subpathFilter;

    // Create the main entry subpath info.
    const mainSubpath: SubpathExportInfo = {
      specifier: name,
      entryPoint,
      namespaceKey: "",
      exportNames: [],
      hasDefaultExport: false,
      liveBindingExports: [],
    };
    const subpaths: SubpathExportInfo[] = [mainSubpath];
    const subpathMap = new Map<string, SubpathExportInfo>();

    // Register the main entry for all base specifiers.
    for (let j = 0, slen = specifiers.length; j < slen; ++j) {
      subpathMap.set(specifiers[j], mainSubpath);
    }

    let index = 0;
    const keys = Object.keys(exportsField);
    for (let k = 0, klen = keys.length; k < klen; ++k) {
      const key = keys[k];
      try {
        if (key === "." || key === "./" || !key.startsWith("./") || key.includes("*")) {
          continue;
        }
        const target = resolveExportTarget(exportsField[key]);
        if (!target) {
          continue;
        }
        const resolvedEntry = path.resolve(pkgDir, target);
        if (!existsSync(resolvedEntry) || resolvedEntry === entryPoint) {
          continue;
        }
        const subpathSuffix = key.slice(2);
        if (subpathFilter && !subpathFilter.has(subpathSuffix)) {
          continue;
        }
        const info: SubpathExportInfo = {
          specifier: `${name}/${subpathSuffix}`,
          entryPoint: resolvedEntry,
          namespaceKey: `__vf$${index}`,
          exportNames: [],
          hasDefaultExport: false,
          liveBindingExports: [],
        };
        index++;
        subpaths.push(info);
        for (let j = 0, slen = specifiers.length; j < slen; ++j) {
          subpathMap.set(`${specifiers[j]}/${subpathSuffix}`, info);
        }
      } catch (err) {
        this.owner.emit(new eventTypes.ExportsFieldParseFailedEvent(this.owner, this, key, err));
      }
    }

    si.subpaths = subpaths;
    si.subpathMap = subpathMap;
  }

  /** Populates a FusedPackageSubpaths with only the main entry proxy. */
  private _setMainEntryOnly(si: FusedPackageSubpaths, entryPoint: string): void {
    const info: SubpathExportInfo = {
      specifier: this.name,
      entryPoint,
      namespaceKey: "",
      exportNames: [],
      hasDefaultExport: false,
      liveBindingExports: [],
    };
    const map = new Map<string, SubpathExportInfo>();
    const { specifiers } = this;
    for (let i = 0, len = specifiers.length; i < len; ++i) {
      map.set(specifiers[i], info);
    }
    si.subpaths = [info];
    si.subpathMap = map;
  }

  /** Resolves the output file path once the project root is known. */
  public resolveOutfile(root: string, cacheDir: string | undefined, cachePrefix?: string | undefined): void {
    const safeName = this.buildSafeName();
    const prefix = cachePrefix ?? "";
    const dir = cacheDir ?? path.join(root, "node_modules", ".cache", "vite-fuse");
    this.outfile = path.join(dir, `${prefix}${safeName}.mjs`);
  }

  /**
   * Computes the resolved ID for an import of this package.
   *
   * - Bare imports of ESM packages with subpath exports → virtual proxy ID (`\0vite-fuse:specifier`).
   * - Imports with query/hash suffix → outfile path with suffix.
   * - CJS packages without subpath map → outfile path directly.
   */
  public resolveId(source: string, clean: string): string {
    if (source.length === clean.length) {
      const si = this.subpathInfo;
      if (si) {
        const subpath = si.subpathMap.get(clean);
        if (subpath) {
          return `${_VIRTUAL_PREFIX}${subpath.specifier}`;
        }
        const first = si.subpaths[0];
        if (first) {
          return `${_VIRTUAL_PREFIX}${first.specifier}`;
        }
      }
      return this.outfile;
    }
    return this.outfile + source.slice(clean.length);
  }

  /**
   * Returns the proxy module code for a subpath import specifier, or `null` if not found.
   */
  public loadSubpathProxy(specifier: string): { code: string } | null {
    const si = this.subpathInfo;
    if (!si) {
      return null;
    }
    const subpath = si.subpathMap.get(specifier);
    if (!subpath) {
      return null;
    }
    const cached = si.proxyCache.get(specifier);
    if (cached !== undefined) {
      return { code: cached };
    }
    const code = generateSubpathProxyCode(this.outfile, subpath, subpath === si.subpaths[0]);
    si.proxyCache.set(specifier, code);
    return { code };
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

  /** Flushes any deferred invalidation after a build completes. */
  private flushInvalidation(): void {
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

  /** Registers file watchers on the dev server for this package. */
  private registerWatchers(server: import("vite").ViteDevServer): void {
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

  /** Detaches all watchers and closes the Rollup watcher. Safe to call multiple times. */
  private detachWatchers(): void {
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
      const chunks = (rollupOutput as Rollup.RollupOutput).output;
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
  public setupWatcher(watcher: Rollup.RollupWatcher): void {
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
   */
  private resetBuildState(): void {
    this.built = false;
    this.buildPromise = null;
    this.bundleCode = null;
    this.bundleMap = null;
    this.bundleSize = 0;
    this.moduleCount = 0;
    this.buildTime = 0;
    this._resolvedEntryPoint = null;
    this._resolvedEntryPoints = null;
    // Clear subpath export metadata so it's re-collected on next build
    this.subpathInfo?.resetExportMetadata();
  }

  // ── Private methods ──────────────────────────────────────────────────────

  /** Recomputes {@link _emitDebug} based on current {@link logLevel} and {@link onEvent}. */
  private _updateEmitDebug(): void {
    this._emitDebug =
      this._logLevel === "debug" || this._onEvent !== undefined ? (event) => this.owner.emit(event) : null;
  }

  /** Builds a filesystem-safe name from the package name. */
  private buildSafeName(): string {
    return this.name.replace(/[@/]/g, "_").replace(/^_+/, "");
  }

  /** Builds the list of import specifiers this package responds to. */
  private buildSpecifiers(config: FusePackageConfig): string[] {
    return config.aliases?.length ? [...config.aliases] : [config.name];
  }

  /** Handles a file change event from the dev server watcher. */
  private handleWatchChange(changedPath: string): void {
    if (this.watchedFiles?.has(changedPath)) {
      this.invalidate();
    }
  }

  /** Handles a file unlink event from the dev server watcher. */
  private handleWatchUnlink(deletedPath: string): void {
    if (this.watchedFiles?.delete(deletedPath)) {
      this.invalidate();
    }
  }

  /**
   * Handles Rollup watcher events during watch mode.
   * Clears cached code on successful rebuild and re-registers file watchers.
   */
  private handleWatcherEvent(rawEvent: unknown): void {
    const event = rawEvent as { code: string; error?: Error };
    const owner = this.owner;
    if (event.code === "END") {
      // Clear cached code/map so load() re-reads the rebuilt file from disk
      this.bundleCode = null;
      this.bundleMap = null;
      if (this.subpathInfo) {
        this.subpathInfo.proxyCache.clear();
      }
      this.watchedFiles = this.collectWatchedFiles();
      const srv = owner.devServer;
      if (srv) {
        this.registerWatchers(srv);
      }
      owner.emit(new eventTypes.WatchRebuildEvent(owner, this));
    } else if (event.code === "ERROR" && event.error) {
      owner.emit(new eventTypes.WatchRebuildFailedEvent(owner, this, event.error));
    }
  }

  /**
   * Resolves all entry points to absolute paths and collects all files
   * that should be watched for changes.
   */
  private collectWatchedFiles(): Set<string> {
    const files = new Set<string>();
    const entries = this.resolvedEntryPoints;
    for (let i = 0, len = entries.length; i < len; ++i) {
      if (existsSync(entries[i])) {
        files.add(entries[i]);
      }
    }
    return files;
  }

  /** Immediately invalidates this module in the server module graph. */
  private doInvalidate(): void {
    const moduleGraph = this.owner.devServer?.moduleGraph;
    if (moduleGraph) {
      const mod = moduleGraph.getModuleById(this.outfile);
      if (mod) {
        moduleGraph.invalidateModule(mod);
      }
    }
  }

  /** Processes output chunks, extracting code/map and collecting input files. */
  private processChunks(
    chunks: (Rollup.OutputChunk | Rollup.OutputAsset)[],
    inputFiles: string[]
  ): ProcessChunksResult {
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
          this.bundleMap = (map as Rollup.SourceMapInput | null) ?? null;
        }
      }
      if (chunkModules) {
        modules += this.collectInputFiles(chunkModules, inputFiles);
      }
    }
    return { size, modules };
  }

  /** Collects non-virtual input file paths from a chunk's module map. Returns total module count. */
  private collectInputFiles(modules: Record<string, unknown>, inputFiles: string[]): number {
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
