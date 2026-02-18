import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Rollup } from "vite";
import { eventTypes } from "./events";
import { FusedPackageSubpaths } from "./fused-package-subpaths";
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

  // ── Constructor ────────────────────────────────────────────────────

  public constructor(owner: ViteFuse, config: FusePackageConfig) {
    this.owner = owner;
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
   * Subpath bundling is skipped entirely when treeshake is explicitly enabled, as the
   * single-bundle approach conflicts with Rollup's per-module tree-shaking analysis.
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
        if (key === "." || key === "./" || !key.startsWith("./")) {
          continue;
        }
        if (key.includes("*")) {
          index = this._addWildcardSubpaths(
            key,
            exportsField[key],
            pkgDir,
            entryPoint,
            subpathFilter,
            index,
            subpaths,
            subpathMap
          );
          continue;
        }
        index = this._addDirectSubpath(
          key,
          exportsField[key],
          pkgDir,
          entryPoint,
          subpathFilter,
          index,
          subpaths,
          subpathMap
        );
      } catch (err) {
        this.owner.emit(new eventTypes.ExportsFieldParseFailedEvent(this.owner, this, key, err));
      }
    }

    si.subpaths = subpaths;
    si.subpathMap = subpathMap;
  }

  /** Resolves and registers wildcard subpath entries. Returns the updated index. */
  private _addWildcardSubpaths(
    key: string,
    value: unknown,
    pkgDir: string,
    entryPoint: string,
    subpathFilter: ReadonlySet<string> | null,
    index: number,
    subpaths: SubpathExportInfo[],
    subpathMap: Map<string, SubpathExportInfo>
  ): number {
    const wildcardResults = _resolveWildcardPattern(key, value, pkgDir, entryPoint);
    if (!wildcardResults) {
      return index;
    }
    const { name, specifiers } = this;
    for (let w = 0, wlen = wildcardResults.length; w < wlen; ++w) {
      const wc = wildcardResults[w];
      if (subpathFilter && !subpathFilter.has(wc.subpathSuffix)) {
        continue;
      }
      if (subpathMap.has(`${specifiers[0]}/${wc.subpathSuffix}`)) {
        continue;
      }
      index = _registerSubpath(name, wc.subpathSuffix, wc.resolvedEntry, specifiers, index, subpaths, subpathMap);
    }
    return index;
  }

  /** Resolves and registers a direct (non-wildcard) subpath entry. Returns the updated index. */
  private _addDirectSubpath(
    key: string,
    value: unknown,
    pkgDir: string,
    entryPoint: string,
    subpathFilter: ReadonlySet<string> | null,
    index: number,
    subpaths: SubpathExportInfo[],
    subpathMap: Map<string, SubpathExportInfo>
  ): number {
    const target = resolveExportTarget(value);
    if (!target) {
      return index;
    }
    const resolvedEntry = path.resolve(pkgDir, target);
    if (!existsSync(resolvedEntry) || resolvedEntry === entryPoint) {
      return index;
    }
    const subpathSuffix = key.slice(2);
    if (subpathFilter && !subpathFilter.has(subpathSuffix)) {
      return index;
    }
    return _registerSubpath(this.name, subpathSuffix, resolvedEntry, this.specifiers, index, subpaths, subpathMap);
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
    const safeName = this.name.replace(/[@/]/g, "_").replace(/^_+/, "");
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
        // Unknown subpath (e.g. "pkg/deep/path" not in exports field):
        // fall back to the main entry proxy so it still resolves through the bundle.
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
   * Results are cached in {@link subpathInfo}.proxyCache for the lifetime of the build.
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
   * @param result The raw build output from `viteBuild()`. May be a single `RollupOutput`,
   *   an array of outputs (multi-format builds), or a `RollupWatcher` (watch mode).
   * @returns The list of absolute input file paths included in the bundle (for cache metadata).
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
   * Reads the bundle code (and sourcemap, if present) from the outfile on disk
   * into in-memory fields so that subsequent `loadBundle()` calls avoid disk I/O.
   * Called after a cache hit to ensure the in-memory optimization is active.
   */
  public async loadBundleFromDisk(): Promise<void> {
    if (this.bundleCode !== null) {
      return; // already in memory
    }
    try {
      this.bundleCode = await readFile(this.outfile, "utf8");
      // Attempt to read the companion .map file for sourcemaps
      try {
        const mapContent = await readFile(`${this.outfile}.map`, "utf8");
        this.bundleMap = mapContent;
      } catch {
        this.bundleMap = null;
      }
    } catch {
      // If we can't read, leave null — Vite will fall back to disk read via load hook
    }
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

  /** Builds the list of import specifiers this package responds to. */
  protected buildSpecifiers(config: FusePackageConfig): string[] {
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
   */
  protected handleWatcherEvent(rawEvent: unknown): void {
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
  protected collectWatchedFiles(): Set<string> {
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
  protected processChunks(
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

// ── Subpath helpers ─────────────────────────────────────────────────────────

/** Creates a SubpathExportInfo, pushes it into subpaths, and registers it in subpathMap for all specifiers. Returns the next index. */
function _registerSubpath(
  name: string,
  subpathSuffix: string,
  resolvedEntry: string,
  specifiers: readonly string[],
  index: number,
  subpaths: SubpathExportInfo[],
  subpathMap: Map<string, SubpathExportInfo>
): number {
  const info: SubpathExportInfo = {
    specifier: `${name}/${subpathSuffix}`,
    entryPoint: resolvedEntry,
    namespaceKey: `__vf$${index}`,
    exportNames: [],
    hasDefaultExport: false,
    liveBindingExports: [],
  };
  subpaths.push(info);
  for (let j = 0, slen = specifiers.length; j < slen; ++j) {
    subpathMap.set(`${specifiers[j]}/${subpathSuffix}`, info);
  }
  return index + 1;
}

// ── Wildcard subpath resolution ─────────────────────────────────────────────

/**
 * Resolves a single filesystem entry against a wildcard target suffix.
 * Returns the matched wildcard value and resolved path, or `null`.
 */
function _matchWildcardEntry(
  name: string,
  targetAfter: string,
  scanDir: string
): { wildcard: string; path: string } | null {
  if (targetAfter.includes("/")) {
    // Directory pattern: "./locale/star/index.js" -- check name/index.js
    const remaining = targetAfter.slice(targetAfter.indexOf("/") + 1);
    const candidate = path.resolve(scanDir, name, remaining);
    return existsSync(candidate) ? { wildcard: name, path: candidate } : null;
  }
  if (targetAfter) {
    // Extension pattern: "./*.js" -- files ending with .js
    if (!name.endsWith(targetAfter)) {
      return null;
    }
    const wildcard = name.slice(0, -targetAfter.length);
    return wildcard ? { wildcard, path: path.resolve(scanDir, name) } : null;
  }
  // Bare pattern: "./*" → JS files (strip ext) and dirs with index.js/mjs
  const extIdx = name.lastIndexOf(".");
  if (extIdx > 0) {
    const ext = name.slice(extIdx);
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      return { wildcard: name.slice(0, extIdx), path: path.resolve(scanDir, name) };
    }
    return null;
  }
  const indexJs = path.join(scanDir, name, "index.js");
  if (existsSync(indexJs)) {
    return { wildcard: name, path: indexJs };
  }
  const indexMjs = path.join(scanDir, name, "index.mjs");
  return existsSync(indexMjs) ? { wildcard: name, path: indexMjs } : null;
}

/**
 * Resolves wildcard subpath export patterns by scanning the filesystem.
 *
 * Supports extension patterns (e.g. `./*.js`), directory-with-index patterns
 * (e.g. `./locale/star/index.js`), and bare identity patterns (`"./*"`).
 * Bare patterns scan for `.js`/`.mjs`/`.cjs` files and directories with
 * `index.js`/`index.mjs`.
 *
 * Only single-wildcard patterns are supported. Returns `null` when the pattern
 * is unsupported or the scan directory does not exist.
 */
function _resolveWildcardPattern(
  key: string,
  value: unknown,
  pkgDir: string,
  entryPoint: string
): { subpathSuffix: string; resolvedEntry: string }[] | null {
  if (key.indexOf("*") !== key.lastIndexOf("*")) {
    return null;
  }

  const target = resolveExportTarget(value);
  if (typeof target !== "string" || !target.includes("*") || target.indexOf("*") !== target.lastIndexOf("*")) {
    return null;
  }

  const keyStarIdx = key.indexOf("*");
  const keyPrefix = key.slice(2, keyStarIdx); // strip leading "./"
  const keySuffix = key.slice(keyStarIdx + 1);

  const targetStarIdx = target.indexOf("*");
  const targetBefore = target.slice(0, targetStarIdx);
  const targetAfter = target.slice(targetStarIdx + 1);

  const scanDir = path.resolve(pkgDir, targetBefore);
  let entries: string[];
  try {
    entries = readdirSync(scanDir).sort();
  } catch {
    return null;
  }

  const results: { subpathSuffix: string; resolvedEntry: string }[] = [];
  for (let d = 0, dlen = entries.length; d < dlen; ++d) {
    const match = _matchWildcardEntry(entries[d], targetAfter, scanDir);
    if (match && match.path !== entryPoint) {
      results.push({ subpathSuffix: keyPrefix + match.wildcard + keySuffix, resolvedEntry: match.path });
    }
  }
  return results.length > 0 ? results : null;
}
