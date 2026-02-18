import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import type { InlineConfig, Plugin, Rollup } from "vite";
import { mergeConfig, build as viteBuild } from "vite";
import type { FusePackageEvent } from "./events";
import { eventTypes } from "./events";
import { _moveOutputFiles } from "./fs-helpers";
import { FusedPackageSubpaths } from "./fused-package-subpaths";
import { _stableStringify } from "./serialize";
import { findNearestPackageJson, generateSubpathProxyCode, hasTreeShake, resolveExportTarget } from "./subpath-exports";
import { parseExportsField, populateMainEntryOnly } from "./subpath-resolution";
import type {
  BuildPackageOptions,
  FusedBundleData,
  FusePackageConfig,
  FusePackageInfo,
  ProcessChunksResult,
} from "./types";
import type { ViteFuse } from "./vite-fuse";
import { _VIRTUAL_PREFIX } from "./vite-fuse";

const _MULTI_ENTRY_ID = `${_VIRTUAL_PREFIX}multi-entry`;

/** Monotonic counter, combined with timestamp for unique temp directory names. @internal */
let _tmpCounter = 0;

/** Pre-resolved void promise shared across hot paths to avoid allocating new ones. @internal */
const _resolved: Promise<void> = Promise.resolve();

/** Internal state for a resolved, buildable package. */
export class FusedPackage implements FusePackageInfo {
  // ── Private fields ─────────────────────────────────────────────────

  private _boundWatchChange: ((path: string) => void) | null = null;
  private _boundWatchUnlink: ((path: string) => void) | null = null;
  private _watcherEventHandler: ((event: unknown) => void) | null = null;
  private _needsInvalidation = false;
  private _resolvedEntryPoint: string | null = null;
  private _resolvedEntryPoints: string[] | null = null;

  /** Cached config hash. Computed once per lifecycle and reused across cache validations. */
  private _configHash: string | null = null;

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
    return (this._resolvedEntryPoint ??= path.isAbsolute(this.entryPoint)
      ? this.entryPoint
      : path.resolve(this.owner.root, this.entryPoint));
  }

  /** Returns all entry points as absolute paths. Cached after first call. */
  public get resolvedEntryPoints(): string[] {
    return (this._resolvedEntryPoints ??= (() => {
      const root = this.owner.root;
      return this.entryPoints.map((ep) => (path.isAbsolute(ep) ? ep : path.resolve(root, ep)));
    })());
  }

  /**
   * Absolute path to the output bundle file.
   * Also serves as the stable module identifier in Vite's module graph,
   * even when caching is disabled and no file exists on disk.
   * Set during {@link resolve} after the project root is known.
   */
  public outFile = "";

  /**
   * Cached bundle result: code, sourcemap, size, and module count.
   * Set after a successful build or cache-hit disk read; cleared on rebuild/dispose.
   * Returned directly by {@link ViteFuse.loadBundle} to avoid per-call object allocation.
   */
  public bundleResult: FusedBundleData | null = null;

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

  /** Called for every event emitted by this package. */
  public onEvent?: ((event: FusePackageEvent) => void) | undefined;

  // ── Public getters ─────────────────────────────────────────────────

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
   * Emits a package event through the per-package handler,
   * then propagates to the owner's event pipeline (logger + onEvent).
   *
   * All events that carry a `pkg` reference must be emitted via this
   * method rather than via {@link ViteFuse.emit} so that per-package
   * handlers are consistently invoked.
   */
  public emit(event: FusePackageEvent): void {
    this.onEvent?.(event);
    const owner = this.owner;
    if (event.level) {
      owner.logger.log(event);
    }
    owner.onEvent?.(event);
  }

  /**
   * Returns the config hash, computing and caching it on first access.
   * Hashes per-package config, resolved entry points, subpath entries,
   * and global Vite options in a single MD5 pass.
   */
  public resolveConfigHash(): string {
    return (this._configHash ??= this.computeConfigHash());
  }

  /**
   * Resolves entry points using Node's `require.resolve`.
   * For bare package names (no entryPoint configured), resolves via the package name.
   * For arrays, resolves each entry. Absolute paths are kept as-is.
   * @returns `true` if resolution succeeded, `false` if the package should be skipped.
   */
  public resolveEntryPoints(req: NodeJS.Require): boolean {
    const cfg = this.config;
    if (!cfg.entryPoint) {
      const resolved = this.resolvePackageEntry(req, cfg.name);
      if (!resolved) {
        this.emit(new eventTypes.ResolveFailedEvent(this.owner, this));
        return false;
      }
      this.entryPoint = resolved;
      this.entryPoints = [resolved];
    } else if (Array.isArray(cfg.entryPoint)) {
      const entries: string[] = [];
      for (let j = 0, elen = cfg.entryPoint.length; j < elen; ++j) {
        const ep = cfg.entryPoint[j];
        if (path.isAbsolute(ep)) {
          entries.push(ep);
        } else {
          const resolved = this.resolvePackageEntry(req, ep);
          if (!resolved) {
            this.emit(new eventTypes.ResolveFailedEvent(this.owner, this));
            return false;
          }
          entries.push(resolved);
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
   * Resolves the output file path and discovers subpath exports.
   * Computes `outFile` from the owner's cache directory and discovers
   * subpath exports — always invoked together during package initialization.
   */
  public resolve(): void {
    const cacheDir = this.owner.cache.resolveDir(this.owner.root);
    const safeName = this.name.replace(/[@/]/g, "_").replace(/^_+/, "");
    this.outFile = path.join(cacheDir, `${this.owner.cache.cachePrefix}${safeName}.mjs`);
    try {
      this._resolveSubpathsCore();
    } catch (err) {
      this.emit(new eventTypes.SubpathDiscoveryFailedEvent(this.owner, this, err));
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
      populateMainEntryOnly(this, si, entryPoint);
      return;
    }

    const pkgJsonPath = findNearestPackageJson(entryPoint);
    if (!pkgJsonPath) {
      populateMainEntryOnly(this, si, entryPoint);
      return;
    }

    let pkgJson: Record<string, unknown>;
    try {
      pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    } catch (err) {
      this.emit(new eventTypes.PackageJsonParseFailedEvent(this.owner, this, pkgJsonPath, err));
      populateMainEntryOnly(this, si, entryPoint);
      return;
    }

    // Only discover subpath exports for ESM packages.
    if (pkgJson.type !== "module") {
      return;
    }

    const exportsField = pkgJson.exports;
    if (!exportsField || typeof exportsField !== "object" || Array.isArray(exportsField)) {
      populateMainEntryOnly(this, si, entryPoint);
      return;
    }

    parseExportsField(this, si, exportsField as Record<string, unknown>, entryPoint, path.dirname(pkgJsonPath));
  }

  /**
   * Computes the resolved ID for an import of this package.
   *
   * - Bare imports of ESM packages with subpath exports → virtual proxy ID (`\0vite-fuse:specifier`).
   * - Imports with query/hash suffix → outFile path with suffix.
   * - CJS packages without subpath map → outFile path directly.
   */
  public resolveId(source: string, clean: string): string {
    if (source.length === clean.length) {
      const si = this.subpathInfo;
      if (si) {
        const subpath = si.subpathMap.get(clean);
        if (subpath) {
          return subpath.virtualId;
        }
        // Unknown subpath (e.g. "pkg/deep/path" not in exports field):
        // fall back to the main entry proxy so it still resolves through the bundle.
        const first = si.subpaths[0];
        if (first) {
          return first.virtualId;
        }
      }
      return this.outFile;
    }
    return this.outFile + source.slice(clean.length);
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
      return cached;
    }
    const code = generateSubpathProxyCode(this.outFile, subpath, subpath === si.subpaths[0]);
    const result = { code };
    si.proxyCache.set(specifier, result);
    return result;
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
   * Sets {@link built} to `true`, clears the in-flight {@link buildPromise},
   * and flushes any deferred invalidation.
   * Called by the plugin after a build completes.
   */
  public markBuilt(): void {
    this.built = true;
    this.buildPromise = null;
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

    const boundChange = (this._boundWatchChange ??= this.handleWatchChange.bind(this));
    const boundUnlink = (this._boundWatchUnlink ??= this.handleWatchUnlink.bind(this));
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

    const watcherEventHandler = (this._watcherEventHandler ??= this.handleWatcherEvent.bind(this));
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
   * Reads the bundle code (and sourcemap, if present) from the outFile on disk
   * into in-memory fields so that subsequent `loadBundle()` calls avoid disk I/O.
   * Called after a cache hit to populate {@link bundleResult}.
   *
   * @param bundleSize Size of the bundle in bytes (from cache metadata). Defaults to 0.
   * @param moduleCount Number of modules in the bundle (from cache metadata). Defaults to 0.
   */
  public async loadBundleFromDisk(bundleSize = 0, moduleCount = 0): Promise<void> {
    if (this.bundleResult !== null) {
      return; // already in memory
    }
    try {
      // Read code and sourcemap in parallel to minimise I/O wait.
      const [code, map] = await Promise.all([
        readFile(this.outFile, "utf8"),
        readFile(`${this.outFile}.map`, "utf8").catch(() => null),
      ]);
      this.bundleResult = { code, map, bundleSize, moduleCount, inputFiles: null };
    } catch {
      // If we can't read, leave null — Vite will fall back to disk read via load hook
    }
  }

  // ── Protected methods ──────────────────────────────────────────────────

  /**
   * Computes the MD5 hash of this package's build-affecting configuration.
   * Override to include additional fields or customise how the per-package
   * hash is computed.
   * @see {@link resolveConfigHash}
   */
  protected computeConfigHash(): string {
    const hash = createHash("md5");
    hash.update(_stableStringify(this.config));
    hash.update("\0");
    hash.update(this.entryPoint);
    hash.update("\0");
    const si = this.subpathInfo;
    if (si) {
      const subs = si.subpaths;
      for (let i = 0, len = subs.length; i < len; ++i) {
        hash.update(subs[i].specifier);
        hash.update(":");
        hash.update(subs[i].entryPoint);
        hash.update("\0");
      }
    }
    hash.update(this.owner.optionsHash);
    return hash.digest("hex");
  }

  /**
   * Resolves a package specifier to its filesystem entry path.
   * Uses `require.resolve` first (CJS resolution), then falls back to
   * manually reading `package.json` for ESM-only packages whose `exports`
   * field lacks a `require` condition.
   * Override to customise package resolution logic.
   *
   * @param req Node require function scoped to the project root.
   * @param specifier Package name or subpath specifier to resolve.
   * @returns Absolute path to the resolved entry file, or `null` if unresolvable.
   */
  protected resolvePackageEntry(req: NodeRequire, specifier: string): string | null {
    // Fast path: CJS resolution works for most packages.
    try {
      return req.resolve(specifier);
    } catch {
      // ESM-only packages may not expose a `require` condition.
    }

    // Fallback: locate the package.json and read exports/module/main fields.
    try {
      let pkgJsonPath: string | null = null;
      // Try require.resolve for package.json — works if exports includes ./package.json.
      try {
        pkgJsonPath = req.resolve(`${specifier}/package.json`);
      } catch {
        // If package.json is not in exports, look in node_modules directly.
        const candidate = path.join(this.owner.root, "node_modules", specifier, "package.json");
        if (existsSync(candidate)) {
          pkgJsonPath = candidate;
        }
      }
      if (!pkgJsonPath) {
        return null;
      }
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      const pkgDir = path.dirname(pkgJsonPath);

      // Try exports["."] first (prefers import → default via resolveExportTarget).
      const exportsField = pkgJson.exports;
      if (exportsField) {
        const target =
          typeof exportsField === "string"
            ? exportsField
            : (resolveExportTarget(exportsField["."]) ?? resolveExportTarget(exportsField));
        if (target) {
          return path.resolve(pkgDir, target);
        }
      }
      // Fall back to module → main.
      if (typeof pkgJson.module === "string") {
        return path.resolve(pkgDir, pkgJson.module);
      }
      if (typeof pkgJson.main === "string") {
        return path.resolve(pkgDir, pkgJson.main);
      }
      // Last resort: index.js
      const indexPath = path.resolve(pkgDir, "index.js");
      if (existsSync(indexPath)) {
        return indexPath;
      }
    } catch {
      // Resolution failed completely.
    }
    return null;
  }

  // ── Build pipeline ──────────────────────────────────────────────────

  /**
   * Ensures this package is built exactly once. Concurrent callers share the same promise.
   * Handles cycles: if package A triggers a build that imports package B, and B
   * also imports A, the second call returns the in-flight promise.
   * Returns immediately (pre-resolved) when the package is already built.
   */
  public ensureBuilt(): Promise<void> {
    if (this.built) {
      return _resolved;
    }

    let promise = this.buildPromise;
    if (!promise) {
      const owner = this.owner;
      promise = this.buildPackage().then(
        () => {
          this.markBuilt();
        },
        async (err) => {
          this.markBuildFailed();
          const error = err instanceof Error ? err : new Error(String(err));
          this.emit(new eventTypes.BuildFailedEvent(owner, this, error));
          try {
            const cb = owner.onBuildError;
            if (cb) {
              await cb.call(owner, this, error);
            }
          } catch (callbackErr) {
            this.emit(new eventTypes.CallbackErrorEvent(owner, this, "onBuildError", callbackErr));
          }
          throw err;
        }
      );
      this.buildPromise = promise;
    }
    return promise;
  }

  /**
   * Builds this package using Vite's build API. Sets up watch mode if applicable.
   *
   * When caching is enabled, builds are serialised via {@link FuseCache.runWithLock}
   * so that concurrent ViteFuse instances in the same process share the same
   * outFile safely. After the prior build completes, the cache is (re-)validated
   * — if another instance already produced a valid output the build is skipped.
   *
   * When caching is disabled, the build runs without serialisation and
   * `build.write` is set to `false` so no disk I/O occurs — the output is
   * captured in-memory via a `generateBundle` plugin hook.
   *
   * Override (via {@link ViteFuse.createFusedPackage}) to customise the build
   * pipeline — for example to add pre/post-processing steps, instrument builds,
   * or replace Vite's build entirely.
   */
  protected async buildPackage(): Promise<void> {
    const owner = this.owner;
    const options: BuildPackageOptions = {
      root: owner.root,
      sharedViteOptions: owner.options.viteOptions,
      resolvedConfig: owner.resolvedConfig,
    };

    const useWatch = this.config.watch === true && owner.watchMode;
    const cache = owner.cache;
    const cacheEnabled = cache.enabled && !useWatch;

    // Fast path: cache is already valid (no lock needed).
    if (cacheEnabled && (await this._tryLoadFromCache(options, cache))) {
      return;
    }

    // Serialise builds targeting the same outFile across ViteFuse instances.
    // When cache is enabled, re-check after waiting — a prior build may have
    // produced valid output. When cache is disabled, skip serialisation entirely.
    await cache.runWithLock(
      this.outFile,
      () => this._doBuild(options, useWatch, cache, this.outFile),
      cacheEnabled ? () => this._tryLoadFromCache(options, cache) : undefined
    );
  }

  /**
   * Validates the cache and, on hit, loads subpath metadata + bundle into memory.
   * Returns `true` if a valid cached build was loaded, `false` otherwise.
   */
  private _tryLoadFromCache(
    options: BuildPackageOptions,
    cache: import("./cache").FuseCache
  ): boolean | Promise<boolean> {
    const meta = cache.validate(this, options);
    if (!meta) {
      return false;
    }
    const owner = this.owner;
    return this.loadBundleFromDisk(meta.bundleSize, meta.moduleCount).then(() => {
      cache.loadSubpathMetadata(this, meta);
      const br = this.bundleResult;
      this.emit(new eventTypes.BundleLoadedEvent(owner, this, true, 0, br?.moduleCount ?? 0, br?.bundleSize ?? 0));
      return true;
    });
  }

  /** Executes the actual Vite build. When caching is enabled, writes output to disk and stores metadata;
   * otherwise captures everything in-memory via the `generateBundle` plugin. */
  private async _doBuild(
    options: BuildPackageOptions,
    useWatch: boolean,
    cache: import("./cache").FuseCache,
    outFile: string
  ): Promise<void> {
    const owner = this.owner;
    const cacheDir = path.dirname(outFile);
    const cacheEnabled = cache.enabled && !useWatch;

    if (cacheEnabled) {
      cache.removeOrphaned(cacheDir);
    }

    const startCb = owner.onBuildStart;
    if (startCb) {
      await startCb.call(owner, this);
    }

    const t0 = performance.now();
    const tmpDir = cacheEnabled
      ? path.join(
          cacheDir,
          `.tmp-${process.pid}-${Date.now().toString(36)}-${++_tmpCounter}-${((Math.random() * 0x100000000) >>> 0).toString(36)}`
        )
      : null;
    const config = this.buildPackageConfig(options, useWatch, tmpDir);

    // When cache is disabled for non-watch builds, skip disk I/O entirely.
    if (!cache.enabled && !useWatch) {
      (config.build as Record<string, unknown>).write = false;
    }

    let result: unknown;
    try {
      result = await viteBuild(config);
      if (tmpDir) {
        _moveOutputFiles(tmpDir, cacheDir, path.basename(outFile));
      }
    } finally {
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
    }

    this.buildTime = performance.now() - t0;

    if (useWatch && result && typeof result === "object" && "on" in result) {
      this.setupWatcher(result as Rollup.RollupWatcher);
    }

    // bundleResult is already populated by the generateBundle plugin.
    if (cacheEnabled) {
      cache.writeMetadata(this, options, this.bundleResult?.inputFiles ?? []);
    } else if (useWatch) {
      cache.deleteMetadata(this);
    }

    this.emit(
      new eventTypes.BundleLoadedEvent(
        owner,
        this,
        false,
        this.buildTime,
        this.bundleResult?.moduleCount ?? 0,
        this.bundleResult?.bundleSize ?? 0,
        useWatch
      )
    );

    const endCb = owner.onBuildEnd;
    if (endCb) {
      await endCb.call(owner, this);
    }
  }

  /**
   * Resets build-related state so the package appears unbuilt.
   * Called by {@link forceRebuild} and {@link dispose}.
   */
  private resetBuildState(): void {
    this.built = false;
    this.buildPromise = null;
    this.bundleResult = null;
    this.buildTime = 0;
    this._configHash = null;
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
      // bundleResult is already populated by the generateBundle plugin — no need to clear it.
      if (this.subpathInfo) {
        this.subpathInfo.proxyCache.clear();
      }
      this.watchedFiles = this.collectWatchedFiles();
      const srv = owner.devServer;
      if (srv) {
        this.registerWatchers(srv);
      }
      this.emit(new eventTypes.WatchRebuildEvent(owner, this));
    } else if (event.code === "ERROR" && event.error) {
      this.emit(new eventTypes.WatchRebuildFailedEvent(owner, this, event.error));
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
      const mod = moduleGraph.getModuleById(this.outFile);
      if (mod) {
        moduleGraph.invalidateModule(mod);
      }
    }
  }

  /**
   * Captures code, sourcemap, bundle stats, and input file paths from the
   * Rollup output bundle. Called by the internal `generateBundle` hook on
   * every build (including watch rebuilds).
   *
   * Override to post-process or instrument the captured output before it is
   * stored in {@link bundleResult}.
   *
   * @param bundle The Rollup output bundle object.
   * @param pluginContext The Rollup plugin context (`this` inside `generateBundle`).
   * @param isMultiEntry Whether the build uses multiple entry points.
   *   When `true`, runs conflict detection via {@link detectConflictingExports}.
   */
  protected captureBuildOutput(
    bundle: Record<string, Rollup.OutputChunk | Rollup.OutputAsset>,
    pluginContext: Rollup.PluginContext,
    isMultiEntry: boolean
  ): void {
    const chunks = Object.values(bundle) as (Rollup.OutputChunk | Rollup.OutputAsset)[];
    const result = this.processChunks(chunks, this.owner.cache.enabled);
    if (result.code !== null) {
      this.bundleResult = {
        code: result.code,
        map: result.map,
        bundleSize: result.size,
        moduleCount: result.modules,
        inputFiles: result.inputFiles,
      };
    }

    // Detect conflicting exports across multi-entry points.
    if (isMultiEntry) {
      this.detectConflictingExports(pluginContext);
    }
  }

  /**
   * Checks for conflicting named exports across multi-entry points and
   * emits a {@link ConflictingExportEvent} for each duplicate.
   */
  protected detectConflictingExports(pluginContext: Rollup.PluginContext): void {
    const owner = this.owner;
    const entries = this.entryPoints;
    const exportSources = new Map<string, string>();
    for (let i = 0, len = entries.length; i < len; ++i) {
      const entry = entries[i];
      const moduleExports = pluginContext.getModuleInfo(entry)?.exports;
      if (!moduleExports) {
        continue;
      }
      for (const exp of moduleExports) {
        if (exp === "default") {
          continue;
        }
        const existing = exportSources.get(exp);
        if (existing !== undefined) {
          this.emit(new eventTypes.ConflictingExportEvent(owner, this, exp, existing, entry));
        } else {
          exportSources.set(exp, entry);
        }
      }
    }
  }

  /** Processes output chunks, extracting code/map, bundle stats, and input file paths.
   * @param chunks Output chunks from Rollup.
   * @param collectInputFiles When `true`, collects and sorts non-virtual input file paths for cache validation.
   */
  protected processChunks(
    chunks: (Rollup.OutputChunk | Rollup.OutputAsset)[],
    collectInputFiles: boolean
  ): ProcessChunksResult {
    let size = 0;
    let modules = 0;
    let firstCode: string | null = null;
    let firstMap: Rollup.SourceMapInput | null = null;
    const inputFiles: string[] | null = collectInputFiles ? [] : null;
    for (let i = 0, len = chunks.length; i < len; ++i) {
      const outputChunk = chunks[i];
      if (outputChunk.type !== "chunk") {
        continue;
      }
      const { code, map, modules: chunkModules } = outputChunk;
      if (code) {
        size += code.length;
        if (firstCode === null) {
          firstCode = code;
          firstMap = (map as Rollup.SourceMapInput | null) ?? null;
        }
      }
      if (chunkModules) {
        const keys = Object.keys(chunkModules);
        modules += keys.length;
        if (inputFiles) {
          for (let j = 0, klen = keys.length; j < klen; ++j) {
            const key = keys[j];
            if (key[0] !== "\0") {
              inputFiles.push(path.resolve(key));
            }
          }
        }
      }
    }
    if (inputFiles) {
      inputFiles.sort();
    }
    return { code: firstCode, map: firstMap, size, modules, inputFiles };
  }

  // ── Build config ────────────────────────────────────────────────────

  /**
   * Builds the final Vite config for this package.
   * Layers base → inherited → shared → per-package, then injects the subpath
   * bundling plugin when needed.
   * Override (via {@link ViteFuse.createFusedPackage}) to alter the config
   * composition order, inject additional plugins, or apply project-wide overrides.
   */
  public buildPackageConfig(options: BuildPackageOptions, useWatch: boolean, tmpDir: string | null): InlineConfig {
    let config = this.buildBaseConfig(options, useWatch, tmpDir);
    if (options.resolvedConfig) {
      const rc = options.resolvedConfig;
      const inherited: InlineConfig = { mode: rc.mode };
      if (rc.define) {
        inherited.define = rc.define;
      }
      const { resolve } = rc;
      inherited.resolve = {
        alias: resolve.alias as never,
        conditions: resolve.conditions,
        dedupe: resolve.dedupe,
        extensions: resolve.extensions,
        mainFields: resolve.mainFields,
        preserveSymlinks: resolve.preserveSymlinks,
      };
      // Inherit build target so the fused bundle matches the parent's transpilation level.
      const rcBuild = rc.build;
      if (rcBuild?.target) {
        inherited.build = { target: rcBuild.target };
      }
      // Inherit parent's external dependencies so fused sub-builds respect them.
      // Function externals are skipped — use per-package viteOptions for those.
      const parentExternal = rcBuild?.rollupOptions?.external;
      if (parentExternal != null && typeof parentExternal !== "function") {
        const arr = Array.isArray(parentExternal) ? parentExternal : [parentExternal];
        inherited.build = { ...inherited.build, rollupOptions: { external: arr } };
      }
      // Inherit CSS target for consistent CSS processing across fused bundles.
      if (rcBuild?.cssTarget) {
        inherited.build = { ...inherited.build, cssTarget: rcBuild.cssTarget };
      }
      // Inherit esbuild options (JSX factory/fragment, target, etc.).
      if (rc.esbuild) {
        inherited.esbuild = rc.esbuild;
      }
      // Inherit JSON import settings.
      if (rc.json) {
        inherited.json = rc.json;
      }
      config = mergeConfig(config, inherited);
    }
    if (options.sharedViteOptions) {
      config = mergeConfig(config, options.sharedViteOptions);
    }
    if (this.config.viteOptions) {
      config = mergeConfig(config, this.config.viteOptions);
    }

    // Inject subpath bundling plugin when the package has subpath exports or a main proxy.
    const si = this.subpathInfo;
    if (si && si.subpaths.length > 0) {
      const plugins: Plugin[] = Array.isArray(config.plugins) ? [...(config.plugins as Plugin[])] : [];
      plugins.push(si.plugin);
      config = { ...config, plugins };
    }

    return config;
  }

  /**
   * Builds the base Vite config for this package build.
   * Override to change the default Rollup options, output format, minification
   * settings, or esbuild configuration.
   */
  protected buildBaseConfig(options: BuildPackageOptions, useWatch: boolean, tmpDir: string | null): InlineConfig {
    const outFile = this.outFile;
    const basename = path.basename(outFile);
    const outDir = tmpDir ?? path.dirname(outFile);
    const entries = this.entryPoints;
    const isMultiEntry = entries.length > 1;

    const plugins: Plugin[] = [];
    let resolvedEntry: string;
    if (isMultiEntry) {
      resolvedEntry = _MULTI_ENTRY_ID;
      plugins.push({
        name: "vf-multi-entry",
        enforce: "pre",
        resolveId(id) {
          return id === _MULTI_ENTRY_ID ? _MULTI_ENTRY_ID : null;
        },
        load(id) {
          return id === _MULTI_ENTRY_ID ? entries.map((e) => `export * from ${JSON.stringify(e)};`).join("\n") : null;
        },
      });
    } else {
      resolvedEntry = this.entryPoint;
    }

    const output: Record<string, unknown> = {
      entryFileNames: basename,
      inlineDynamicImports: true,
      freeze: false,
    };

    const rollupOptions: Record<string, unknown> = {
      treeshake: false,
      external: this.config.external ?? [],
      output,
    };

    const buildConfig: Record<string, unknown> = {
      outDir,
      emptyOutDir: false,
      copyPublicDir: false,
      reportCompressedSize: false,
      sourcemap: true,
      minify: "esbuild",
      rollupOptions,
      watch: useWatch ? {} : null,
    };

    if (isMultiEntry) {
      rollupOptions.input = resolvedEntry;
      rollupOptions.preserveEntrySignatures = "exports-only";
      output.format = "es";
    } else {
      buildConfig.lib = { entry: resolvedEntry, formats: ["es"], fileName: () => basename };
    }

    // platform: "node" → use Vite's SSR build mode which automatically
    // externalizes Node.js builtins and uses node resolve conditions.
    // noExternal: true ensures the package itself is still fully bundled.
    const isNodePlatform = this.config.platform === "node";
    if (isNodePlatform) {
      buildConfig.ssr = true;
    }

    // Captures code/map, bundle stats, and input file paths from the build
    // output. Also detects conflicting exports for multi-entry builds.
    // Fires on every build (including watch rebuilds), populating
    // `bundleResult` before any disk write occurs.
    const captureTarget = this;
    plugins.push({
      name: "vf-build",
      generateBundle(_, bundle) {
        captureTarget.captureBuildOutput(
          bundle as Record<string, Rollup.OutputChunk | Rollup.OutputAsset>,
          this as unknown as Rollup.PluginContext,
          isMultiEntry
        );
      },
    });

    return {
      configFile: false,
      root: options.root,
      logLevel: "warn",
      publicDir: false,
      plugins,
      ssr: isNodePlatform ? { noExternal: true } : undefined,
      esbuild: { minifyIdentifiers: false, minifyWhitespace: true, minifySyntax: true },
      build: buildConfig,
    } as InlineConfig;
  }
}
