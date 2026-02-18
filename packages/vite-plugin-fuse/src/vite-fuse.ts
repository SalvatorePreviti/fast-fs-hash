import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import path from "node:path";
import process from "node:process";
import type { InlineConfig, Plugin, ResolvedConfig, Rollup, UserConfig, ViteDevServer } from "vite";
import { mergeConfig, build as viteBuild } from "vite";
import { FuseCache } from "./cache";
import type { FuseEvent } from "./events";
import { eventTypes } from "./events";
import { FusedPackage } from "./fused-package";
import { FuseLogHandler } from "./logger";
import {
  buildManagedSpecifierSet,
  matchFusedPackage,
  stripImportSuffix,
  validatePackageConfigs,
} from "./package-resolver";
import type { BuildPackageOptions, FusePackageConfig, LoadBundleResult, ViteFuseOptions } from "./types";
import { _isCI, _moveOutputFiles, _noop } from "./utils";

// ── Virtual module ID constants ──────────────────────────────────────────────

/** @internal Null-byte prefix for all virtual module IDs emitted by vite-fuse. */
export const _VIRTUAL_PREFIX = "\0vite-fuse:";

const _MULTI_ENTRY_ID = `${_VIRTUAL_PREFIX}multi-entry`;

/**
 * Module-level build lock map, keyed by outfile path.
 * Prevents concurrent `viteBuild()` calls targeting the same output file
 * across multiple ViteFuse instances in the same process (e.g. Vitest workspace,
 * SSR + client builds). The second instance waits for the first to finish,
 * then re-checks cache validity — if configs match it gets a cache hit,
 * otherwise it rebuilds.
 * @internal
 */
const _buildLocks = new Map<string, Promise<void>>();

/** Monotonic counter, combined with timestamp for unique temp directory names. @internal */
let _tmpCounter = 0;

/** Pre-resolved void promise shared across hot paths to avoid allocating new ones. @internal */
const _resolved: Promise<void> = Promise.resolve();

/**
 * Fuses specified packages into single ESM files using Vite's library mode.
 *
 * Bundles are built lazily on first import via {@link resolveImport}. All subpath
 * imports of a bundled package resolve to the same bundle file, preserving
 * object identity and singleton semantics across the dependency graph.
 *
 * The class is usable standalone — call {@link init} after construction, then
 * use {@link resolveImport} / {@link loadBundle} / {@link dispose} as needed.
 * For Vite integration, use the {@link plugin} field to obtain a thin `Plugin`
 * object whose hooks delegate to the class methods; packages are resolved
 * automatically by {@link applyResolvedConfig}.
 *
 * @example
 * ```ts
 * // Vite integration
 * new ViteFuse({
 *   packages: [
 *     { name: 'my-lib', subpaths: true, entryPoint: './src/index.ts', watch: true },
 *     { name: 'lodash', subpaths: false },
 *   ],
 * }).plugin
 *
 * // Standalone usage
 * const pb = new ViteFuse({
 *   packages: [{ name: 'lodash', subpaths: false }],
 * });
 * pb.init();  // or pb.init('/my/project')
 * const resolved = await pb.resolveImport('lodash');
 * const code = resolved ? await pb.loadBundle(resolved) : null;
 * pb.dispose();
 * ```
 */
export class ViteFuse {
  // ── Private fields ─────────────────────────────────────────────────────

  private _managedSpecifiers: ReadonlySet<string> | null = null;
  private _cache: FuseCache | null = null;
  private readonly _outfileMap: Map<string, FusedPackage> = new Map();

  private _root = "";
  private _watchMode = false;
  private _resolvedConfig: ResolvedConfig | null = null;
  private _isCI: boolean | null = null;

  // ── Public properties ──────────────────────────────────────────────────

  /** The options passed to the constructor. */
  public readonly options: Readonly<ViteFuseOptions>;

  /** Whether the plugin is disabled (pass-through mode). */
  public readonly disabled: boolean;

  /** Logger instance. */
  public readonly logger: FuseLogHandler;

  /** The Vite dev server instance, if running inside `vite dev`. */
  public devServer: ViteDevServer | null = null;

  /**
   * Whether debug-level events should be emitted.
   * `true` when the logger is at `"debug"` level or an {@link onEvent} handler
   * is registered; callers check this before constructing debug event objects.
   * @internal
   */
  public get _debugEnabled(): boolean {
    return this.logger.debugEnabled || this.onEvent !== undefined;
  }

  /** Whether the current environment is a CI environment. */
  public get CI(): boolean {
    let result = this._isCI;
    if (result === null) {
      result = _isCI();
      this._isCI = result;
    }
    return result;
  }

  /** Sets whether the current environment is a CI environment. */
  public set CI(value: boolean | null | undefined) {
    this._isCI = value ?? null;
  }

  /**
   * Disk cache manager. Controls cache validation, metadata I/O, and clearing.
   * Created lazily on first access via {@link createCache}.
   */
  public get cache(): FuseCache {
    let cache = this._cache;
    if (!cache) {
      cache = this.createCache();
      this._cache = cache;
    }
    return cache;
  }

  /** Resolved package list. Populated by {@link init} or {@link applyResolvedConfig}. */
  public readonly packages: FusedPackage[] = [];

  /** Map from import specifier → package. Populated by {@link init} or {@link applyResolvedConfig}. */
  public readonly specifierMap: Map<string, FusedPackage> = new Map();

  /**
   * Thin Vite `Plugin` object whose hooks delegate to the class methods.
   * Created eagerly in the constructor so the reference never changes.
   */
  public readonly plugin: Plugin;

  /** Resolved project root. Set by {@link init} or {@link applyResolvedConfig}. */
  public get root(): string {
    return this._root;
  }

  /** Whether the current environment is watch mode (dev server / vitest --watch). */
  public get watchMode(): boolean {
    return this._watchMode;
  }

  /** The resolved Vite config, if running inside a Vite build. */
  public get resolvedConfig(): ResolvedConfig | null {
    return this._resolvedConfig;
  }

  // ── Constructor ────────────────────────────────────────────────────────

  public constructor(options: ViteFuseOptions) {
    this.options = options;
    this.disabled = options.disabled ?? false;
    this.logger = this.createLogger();
    this.plugin = this.createVitePlugin();

    if (!this.disabled) {
      validatePackageConfigs(options.packages);
    }
  }

  // ── Optional callbacks (assign on instances) ─

  /** Called before a package build starts. */
  public onBuildStart?(pkg: FusedPackage): void | Promise<void>;

  /**
   * Called after a package build completes successfully.
   * Build stats are available on the package via {@link FusedPackage.bundleResult}:
   * `bundleSize`, `moduleCount`, and via {@link FusedPackage.buildTime}.
   */
  public onBuildEnd?(pkg: FusedPackage): void | Promise<void>;

  /** Called when a package build fails. */
  public onBuildError?(pkg: FusedPackage, error: Error): void | Promise<void>;

  /** Called for every event emitted by the plugin. */
  public onEvent?(event: FuseEvent): void;

  /**
   * Emits an event through the plugin's event pipeline.
   * If the event has a {@link FuseEvent.level level}, it is logged via the
   * {@link logger}. If an {@link onEvent} handler is registered, it is called
   * for every event regardless of level.
   */
  public emit(event: FuseEvent): void {
    if (event.level) {
      this.logger.log(event);
    }
    this.onEvent?.(event);
  }

  // ── Public methods ─────────────────────────────────────────────────────

  /**
   * Processes the raw user config before Vite resolves it.
   * Strips user-defined aliases that would shadow our {@link resolveImport}
   * interception — Vite's internal alias plugin runs before user plugins
   * (even `enforce:'pre'`), so conflicting aliases must be removed.
   *
   * Called by the Vite `config` hook.
   */
  public applyUserConfig(config: UserConfig): void {
    if (this.disabled) {
      return;
    }

    const raw = config?.resolve?.alias;
    if (!raw) {
      return;
    }

    // Normalise record-style aliases to array in-place.
    let aliases: Array<{ find: string | RegExp; replacement: string }>;
    if (Array.isArray(raw)) {
      aliases = raw;
    } else if (typeof raw === "object") {
      aliases = Object.entries(raw as Record<string, string>).map(([find, replacement]) => ({ find, replacement }));
    } else {
      return;
    }

    if (!this._managedSpecifiers) {
      this._managedSpecifiers = buildManagedSpecifierSet(this.options.packages ?? []);
    }
    const managed = this._managedSpecifiers;
    const filtered = aliases.filter((a) => !(typeof a.find === "string" && managed.has(a.find)));
    if (filtered.length === aliases.length) {
      return;
    }
    config.resolve = { ...config.resolve, alias: filtered };
  }

  /**
   * Initialises packages for standalone (non-Vite) usage.
   * Sets the working directory and resolves all configured packages.
   * @param root Project root directory. Defaults to `process.cwd()`.
   */
  public init(root?: string): void {
    this._root = root ?? process.cwd();
    if (this.cache.shouldClearCache()) {
      this.clearCache(this._root);
    }
    this._resolveAllPackages();
    this._startPrebuild();
  }

  /**
   * Captures the resolved Vite config, detects watch mode, and initialises packages.
   *
   * Called by the Vite `configResolved` hook.
   */
  public applyResolvedConfig(cfg: ResolvedConfig): void {
    this._resolvedConfig = cfg;

    const testCfg = (cfg as ResolvedConfig & { test?: { watch?: boolean; clearCache?: boolean } }).test;

    // Detect watch mode: Vitest sets `test.watch`, Vite uses `command === 'serve'` or `build.watch`.
    this._watchMode =
      testCfg != null && typeof testCfg === "object"
        ? testCfg.watch === true
        : cfg.command === "serve" || cfg.build.watch != null;

    // Detect vitest --clearCache, --clear-cache argv, or VITE_FUSE_CLEAR_CACHE env var.
    const cfgRoot = cfg.root;
    if (testCfg?.clearCache === true || this.cache.shouldClearCache()) {
      this.clearCache(cfgRoot);
    }

    this._root = cfgRoot;
    this.logger.attachViteConfig(cfg);
    this._resolveAllPackages();
    this._startPrebuild();
  }

  /**
   * Stores the Vite dev server reference for HMR invalidation.
   *
   * Called by the Vite `configureServer` hook.
   */
  public attachServer(srv: ViteDevServer): void {
    this.devServer = srv;
  }

  /**
   * Intercepts bare and subpath imports matching bundled packages, triggers a
   * lazy build on first access, and returns a virtual proxy module ID or the
   * bundle outfile path.
   *
   * When subpath bundling is active (ESM packages with non-false treeshake),
   * ALL imports — including the main entry — resolve to virtual proxy IDs
   * (`\0vite-fuse:specifier`). This ensures every consumer gets the same module
   * identity regardless of which subpath they import.
   *
   * Returns synchronously when packages are already built (hot path).
   *
   * Called by the Vite `resolveId` hook.
   *
   * @returns The resolved virtual module ID or outfile path, or `null` if the source
   *   does not match any fused package.
   */
  public resolveImport(source: string): string | null | Promise<string | null> {
    if (this.disabled) {
      return null;
    }
    const clean = stripImportSuffix(source);
    const pkg = this.getFusedPackage(clean);
    if (!pkg) {
      return null;
    }

    const resolved = pkg.resolveId(source, clean);
    if (pkg.built) {
      if (this._debugEnabled) {
        this.emit(new eventTypes.DebugResolveEvent(this, pkg, source, resolved));
      }
      return resolved;
    }
    return this.ensureBuilt(pkg).then(() => {
      if (this._debugEnabled) {
        this.emit(new eventTypes.DebugResolveEvent(this, pkg, source, resolved));
      }
      return resolved;
    });
  }

  /**
   * Returns the in-memory bundle code and sourcemap, or `null` to let Vite read from disk.
   * Returns synchronously unless a watch-mode rebuild is in progress.
   *
   * Called by the Vite `load` hook.
   *
   * @returns Bundle code and optional sourcemap, or `null` if the id is not managed.
   */
  public loadBundle(id: string): LoadBundleResult | null | Promise<LoadBundleResult | null> {
    if (this.disabled) {
      return null;
    }

    // Handle virtual subpath proxy modules (e.g., "\0vite-fuse:react/jsx-runtime").
    if (id.charCodeAt(0) === 0 && id.startsWith(_VIRTUAL_PREFIX)) {
      const specifier = id.slice(_VIRTUAL_PREFIX.length);
      const pkg = this.getFusedPackage(specifier);
      if (!pkg) {
        return null;
      }
      if (this._debugEnabled) {
        this.emit(new eventTypes.DebugLoadEvent(this, pkg, id, "proxy"));
      }
      return pkg.loadSubpathProxy(specifier);
    }

    const pkg = this._outfileMap.get(id);
    if (!pkg) {
      return null;
    }
    if (this._debugEnabled) {
      this.emit(new eventTypes.DebugLoadEvent(this, pkg, id, "bundle"));
    }
    if (pkg.buildPromise) {
      return pkg.buildPromise.then(() => pkg.bundleResult);
    }
    return pkg.bundleResult;
  }

  /**
   * Matches an import source to a bundled package, handling subpath imports.
   * @see matchFusedPackage for the default implementation.
   */
  public getFusedPackage(source: string): FusedPackage | undefined {
    return matchFusedPackage(source, this.specifierMap);
  }

  /**
   * Marks all packages as dirty so they will be rebuilt on next access.
   * Also invalidates their modules in the dev server's module graph.
   */
  public forceRebuild(): void {
    const pkgs = this.packages;
    for (let i = 0, len = pkgs.length; i < len; ++i) {
      pkgs[i].forceRebuild();
    }
  }

  /**
   * Returns stats for all bundles: name, outfile, size, module count, build time, and cache status.
   * Useful for diagnostics and benchmarks.
   */
  public getBundleStats(): Array<{
    name: string;
    outfile: string;
    bundleSize: number;
    moduleCount: number;
    buildTime: number;
    fromCache: boolean;
  }> {
    return this.packages.map((pkg) => {
      const br = pkg.bundleResult;
      return {
        name: pkg.name,
        outfile: pkg.outfile,
        bundleSize: br?.bundleSize ?? 0,
        moduleCount: br?.moduleCount ?? 0,
        buildTime: pkg.buildTime,
        fromCache: pkg.built && br !== null && pkg.buildTime === 0,
      };
    });
  }

  /** Tears down watchers and disposes all packages. Safe to call multiple times. */
  public dispose(): void {
    for (const pkg of this.packages) {
      pkg.dispose();
    }
  }

  /**
   * Deletes all cached bundle files and metadata.
   * Called automatically when any of these are detected:
   * - vitest `--clearCache` flag
   * - `--clear-cache` in `process.argv`
   * - `VITE_FUSE_CLEAR_CACHE` environment variable set to a truthy value
   * @param root Project root directory. Defaults to `this.root` or `process.cwd()`.
   */
  public clearCache(root?: string): void {
    const r = root ?? (this._root || process.cwd());
    const cache = this.cache;
    cache.clear(r);
    this.emit(new eventTypes.CacheClearedEvent(this, cache.resolveDir(r)));
  }

  // ── Protected methods ──────────────────────────────────────────────────

  /**
   * Ensures a package is built exactly once. Concurrent callers share the same promise.
   * Handles cycles: if package A triggers a build that imports package B, and B
   * also imports A, the second `ensureBuilt(A)` call returns the in-flight promise.
   */
  private ensureBuilt(pkg: FusedPackage): Promise<void> {
    if (pkg.built) {
      return _resolved;
    }

    let promise = pkg.buildPromise;
    if (!promise) {
      promise = this.buildPackage(pkg).then(
        () => {
          pkg.markBuilt();
        },
        async (err) => {
          pkg.markBuildFailed();
          const error = err instanceof Error ? err : new Error(String(err));
          this.emit(new eventTypes.BuildFailedEvent(this, pkg, error));
          try {
            const cb = this.onBuildError;
            if (cb) {
              await cb.call(this, pkg, error);
            }
          } catch (callbackErr) {
            this.emit(new eventTypes.CallbackErrorEvent(this, pkg, "onBuildError", callbackErr));
          }
          throw err;
        }
      );
      pkg.buildPromise = promise;
    }
    return promise;
  }

  /**
   * Builds a single package using Vite's build API. Sets up watch mode if applicable.
   *
   * Uses a module-level lock ({@link _buildLocks}) so that concurrent ViteFuse
   * instances in the same process serialise builds for the same outfile.
   * Each build is chained after the previous one for the same outfile — the
   * chain is established synchronously (before any `await`), so even when
   * multiple instances call this method in the same microtask batch (e.g. via
   * `Promise.all`), they are guaranteed to execute sequentially.
   * After the prior build completes, the cache is (re-)validated — if another
   * instance already produced a valid output the build is skipped.
   *
   * Override to customise the build pipeline — for example to add pre/post-processing
   * steps, instrument builds, or replace Vite's build entirely.
   */
  protected async buildPackage(pkg: FusedPackage): Promise<void> {
    const options: BuildPackageOptions = {
      root: this.root,
      sharedViteOptions: this.options.viteOptions,
      resolvedConfig: this.resolvedConfig,
    };

    const useWatch = pkg.config.watch === true && this.watchMode;
    const cache = this.cache;

    // Fast path: cache is already valid (no lock needed).
    if (!useWatch && (await this._tryLoadFromCache(pkg, options, cache))) {
      return;
    }

    const outfile = pkg.outfile;

    // Serialise builds targeting the same outfile across ViteFuse instances.
    // Chain after any in-flight build synchronously (before any await) so that
    // concurrent callers entering in the same microtask are properly ordered.
    const previous = _buildLocks.get(outfile);
    const work = previous
      ? previous.then(async () => {
          // Re-check cache: the prior build may have produced valid output.
          if (!useWatch && (await this._tryLoadFromCache(pkg, options, cache))) {
            return;
          }
          await this._doBuild(pkg, options, useWatch, cache, outfile);
        })
      : this._doBuild(pkg, options, useWatch, cache, outfile);

    // Store a never-rejecting sentinel; clean up when no later build has overwritten it.
    const sentinel = work.catch(_noop);
    _buildLocks.set(outfile, sentinel);
    sentinel.then(() => {
      if (_buildLocks.get(outfile) === sentinel) {
        _buildLocks.delete(outfile);
      }
    });

    await work;
  }

  /**
   * Validates the cache and, on hit, loads subpath metadata + bundle into memory.
   * Returns `true` if a valid cached build was loaded, `false` otherwise.
   */
  private _tryLoadFromCache(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    cache: FuseCache
  ): boolean | Promise<boolean> {
    const meta = cache.validate(pkg, options);
    if (!meta) {
      return false;
    }
    return pkg.loadBundleFromDisk().then(() => {
      cache.loadSubpathMetadata(pkg, meta);
      const br = pkg.bundleResult;
      this.emit(new eventTypes.BundleLoadedEvent(this, pkg, true, 0, br?.moduleCount ?? 0, br?.bundleSize ?? 0));
      return true;
    });
  }

  /** Executes the actual Vite build, moves output files, and writes cache metadata. */
  private async _doBuild(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    useWatch: boolean,
    cache: FuseCache,
    outfile: string
  ): Promise<void> {
    const cacheDir = path.dirname(outfile);
    if (!useWatch) {
      cache.removeOrphaned(cacheDir);
    }

    const startCb = this.onBuildStart;
    if (startCb) {
      await startCb.call(this, pkg);
    }

    const t0 = performance.now();
    const tmpDir = useWatch
      ? null
      : path.join(
          cacheDir,
          `.tmp-${process.pid}-${Date.now().toString(36)}-${++_tmpCounter}-${((Math.random() * 0x100000000) >>> 0).toString(36)}`
        );
    const config = this.buildPackageConfig(pkg, options, useWatch, tmpDir);
    let result: unknown;
    try {
      result = await viteBuild(config);
      if (tmpDir) {
        _moveOutputFiles(tmpDir, cacheDir, path.basename(outfile));
      }
    } finally {
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
    }

    pkg.buildTime = performance.now() - t0;

    if (useWatch && result && typeof result === "object" && "on" in result) {
      pkg.setupWatcher(result as Rollup.RollupWatcher);
    }
    const inputFiles = pkg.applyBuildResult(result);
    if (useWatch) {
      cache.deleteMetadata(pkg);
    } else {
      cache.writeMetadata(pkg, options, inputFiles);
    }

    this.emit(
      new eventTypes.BundleLoadedEvent(
        this,
        pkg,
        false,
        pkg.buildTime,
        pkg.bundleResult?.moduleCount ?? 0,
        pkg.bundleResult?.bundleSize ?? 0,
        useWatch
      )
    );

    const endCb = this.onBuildEnd;
    if (endCb) {
      await endCb.call(this, pkg);
    }
  }

  // ── Private methods ────────────────────────────────────────────────────

  /** Resolves package configs and populates packages, specifierMap, and outfileMap. */
  private _resolveAllPackages(): void {
    const { packages, specifierMap } = this;
    const outfileMap = this._outfileMap;
    packages.length = 0;
    specifierMap.clear();
    outfileMap.clear();

    if (this.disabled) {
      return;
    }

    const root = this.root;
    const req = createRequire(path.join(root, "_.js"));
    const cacheDir = this.cache.dir;
    const cachePrefix = this.options.cachePrefix;

    // Build up the list of packages to process
    const pkgs: FusedPackage[] = [];
    for (const cfg of this.options.packages ?? []) {
      const pkg = this.createFusedPackage(cfg);
      if (!pkg.resolveEntryPoints(req)) {
        continue;
      }
      pkg.resolveOutfile(root, cacheDir, cachePrefix);
      pkg.resolveSubpaths();
      pkgs.push(pkg);
    }

    // Register specifiers and outfileMap
    for (const pkg of pkgs) {
      packages.push(pkg);
      outfileMap.set(pkg.outfile, pkg);
      const specifiers = pkg.specifiers;
      for (let j = 0, slen = specifiers.length; j < slen; ++j) {
        const specifier = specifiers[j];
        if (specifierMap.has(specifier)) {
          this.emit(new eventTypes.DuplicateSpecifierEvent(this, specifier));
        } else {
          specifierMap.set(specifier, pkg);
        }
      }
    }
  }

  /**
   * Kicks off eager background builds for packages with `prebuild` enabled.
   *
   * Concurrency is capped at the number of available CPU cores. Each build
   * goes through the normal {@link ensureBuilt} path, so cache hits are instant
   * and concurrent callers share the same in-flight promise.
   *
   * Errors are silently swallowed per-package — a prebuild failure does NOT
   * prevent normal lazy building on first import.
   */
  private _startPrebuild(): void {
    const globalPrebuild = this.options.prebuildAll === true;
    const eligible = this.packages.filter((pkg) => {
      const pkgPrebuild = pkg.config.prebuild;
      return pkgPrebuild === true || (pkgPrebuild === undefined && globalPrebuild);
    });

    if (eligible.length === 0) {
      return;
    }

    const concurrency = Math.max(1, availableParallelism());
    let idx = 0;

    const run = async (): Promise<void> => {
      for (let pkg = eligible[idx++]; pkg; pkg = eligible[idx++]) {
        try {
          await this.ensureBuilt(pkg);
        } catch {}
      }
    };

    // Launch up to `concurrency` parallel build lanes
    const lanes = Math.min(concurrency, eligible.length);
    for (let i = 0; i < lanes; i++) {
      run();
    }
  }

  // ── Protected factory methods ──────────────────────────────────────────

  /**
   * Creates the logger instance used by this plugin.
   * Called once from the constructor.
   * Override to supply a custom {@link FuseLogHandler} subclass.
   */
  protected createLogger(): FuseLogHandler {
    return new FuseLogHandler();
  }

  /**
   * Creates the thin Vite `Plugin` adapter whose hooks delegate to this instance.
   * Called once from the constructor.
   * Override to add extra Vite hooks or wrap the default ones.
   */
  protected createVitePlugin(): Plugin {
    return {
      name: "vite-fuse",
      enforce: "pre",
      config: (config: UserConfig): void => {
        this.applyUserConfig(config);
      },
      configResolved: (cfg: ResolvedConfig): void => {
        this.applyResolvedConfig(cfg);
      },
      configureServer: (srv: ViteDevServer): void => {
        this.attachServer(srv);
      },
      resolveId: (source: string) => {
        return this.resolveImport(source);
      },
      load: (id: string) => {
        return this.loadBundle(id);
      },
      closeBundle: (): void => {
        this.dispose();
      },
    };
  }

  /**
   * Creates the {@link FuseCache} instance.
   * Called lazily on first access.
   * Override to supply a custom cache strategy or change construction args.
   */
  protected createCache(): FuseCache {
    return new FuseCache(this);
  }

  /**
   * Factory method for creating `FusedPackage` instances.
   * Override to return a custom {@link FusedPackage} subclass with
   * additional behaviour (e.g. custom proxy generation or build output processing).
   */
  protected createFusedPackage(config: FusePackageConfig): FusedPackage {
    return new FusedPackage(this, config);
  }

  /**
   * Builds the final Vite config for a package.
   * Layers base → inherited → shared → per-package, then injects the subpath
   * bundling plugin when needed.
   * Override to alter the config composition order, inject additional plugins,
   * or apply project-wide overrides that should not appear in per-package configs.
   */
  protected buildPackageConfig(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    useWatch: boolean,
    tmpDir: string | null
  ): InlineConfig {
    let config = this.buildBaseConfig(pkg, options, useWatch, tmpDir);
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
      if (rc.build?.target) {
        inherited.build = { target: rc.build.target };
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
    if (pkg.config.viteOptions) {
      config = mergeConfig(config, pkg.config.viteOptions);
    }

    // Inject subpath bundling plugin when the package has subpath exports or a main proxy.
    const si = pkg.subpathInfo;
    if (si && si.subpaths.length > 0) {
      const plugins: Plugin[] = Array.isArray(config.plugins) ? [...(config.plugins as Plugin[])] : [];
      plugins.push(si.plugin);
      config = { ...config, plugins };
    }

    return config;
  }

  /**
   * Builds the base Vite config for a package build.
   * Override to change the default Rollup options, output format, minification
   * settings, or esbuild configuration used for all package builds.
   */
  protected buildBaseConfig(
    pkg: FusedPackage,
    options: BuildPackageOptions,
    useWatch: boolean,
    tmpDir: string | null
  ): InlineConfig {
    const outfile = pkg.outfile;
    const basename = path.basename(outfile);
    const outDir = tmpDir ?? path.dirname(outfile);
    const entries = pkg.entryPoints;
    const isMultiEntry = entries.length > 1;

    const plugins: Plugin[] = [];
    let resolvedEntry: string;
    if (isMultiEntry) {
      resolvedEntry = _MULTI_ENTRY_ID;
      const self = this;
      plugins.push({
        name: "vf-multi-entry",
        enforce: "pre",
        resolveId(id) {
          return id === _MULTI_ENTRY_ID ? _MULTI_ENTRY_ID : null;
        },
        load(id) {
          return id === _MULTI_ENTRY_ID ? entries.map((e) => `export * from ${JSON.stringify(e)};`).join("\n") : null;
        },
        generateBundle() {
          const exportSources = new Map<string, string>();
          for (let i = 0, len = entries.length; i < len; ++i) {
            const entry = entries[i];
            const exports = this.getModuleInfo(entry)?.exports;
            if (!exports) {
              continue;
            }
            for (const exp of exports) {
              if (exp === "default") {
                continue;
              }
              const existing = exportSources.get(exp);
              if (existing !== undefined) {
                self.emit(new eventTypes.ConflictingExportEvent(self, pkg, exp, existing, entry));
              } else {
                exportSources.set(exp, entry);
              }
            }
          }
        },
      });
    } else {
      resolvedEntry = pkg.entryPoint;
    }

    const output: Record<string, unknown> = {
      entryFileNames: basename,
      inlineDynamicImports: true,
      freeze: false,
    };

    const rollupOptions: Record<string, unknown> = {
      treeshake: false,
      external: pkg.config.external ?? [],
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
    const isNodePlatform = pkg.config.platform === "node";
    if (isNodePlatform) {
      buildConfig.ssr = true;
    }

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
