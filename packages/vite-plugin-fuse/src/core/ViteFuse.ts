import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { XxHash128Stream } from "fast-fs-hash";
import type { Plugin, ResolvedConfig, Rollup, UserConfig, ViteDevServer } from "vite";
import type { BaseBundler } from "../bundlers";
import { createBundler as bundlerFactory } from "../bundlers";
import { FuseCache } from "../cache/FuseCache";
import type { FuseEvent } from "../events";
import { eventTypes } from "../events";
import {
  buildManagedSpecifierSet,
  matchFusedPackage,
  stripImportSuffix,
  validateOptions,
} from "../resolve/package-resolver";
import type {
  FuseBundler,
  FuseLoadOptions,
  FusePackageConfig,
  FuseResolveOptions,
  LoadBundleResult,
  ViteFuseOptions,
} from "../types";
import { detectCI, shouldClearCache } from "../utils/env";
import { resolveDirectory } from "../utils/fs-utils";
import { hashValue } from "../utils/serialize";
import { VIRTUAL_PREFIX } from "../utils/utils";
import { FusedPackage } from "./FusedPackage";
import { FuseLogHandler } from "./FuseLogHandler";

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
 * automatically by the `configResolved` hook which calls {@link init} with
 * the resolved Vite config.
 *
 * @example
 * ```ts
 * // Vite integration
 * new ViteFuse({
 *   packages: [
 *     { name: 'my-lib', entryPoint: './src/index.ts', watch: true },
 *     { name: 'lodash' },
 *   ],
 * }).plugin
 *
 * // Standalone usage
 * const pb = new ViteFuse({
 *   packages: [{ name: 'lodash' }],
 * });
 * pb.init();  // or pb.init('/my/project')
 * const resolved = await pb.resolveImport('lodash');
 * const code = resolved ? await pb.loadBundle(resolved) : null;
 * pb.dispose();
 * ```
 */
export class ViteFuse {
  private _managedSpecifiers: ReadonlySet<string> | null = null;
  private _cache: FuseCache | null = null;
  private readonly _moduleIdMap: Map<string, FusedPackage> = new Map();

  private _root = "";
  private _watchMode = false;
  private _resolvedConfig: ResolvedConfig | null = null;
  private _optionsHash: string | null = null;
  private _isCI: boolean | null = null;
  private _resolvedOutDir: string | null = null;
  private _resolvedCacheDir: string | null = null;
  private _cacheResolved = false;

  /** The options passed to the constructor. */
  public readonly options: Readonly<ViteFuseOptions>;

  /** Whether the plugin is disabled (pass-through mode). */
  public readonly disabled: boolean;

  /** Logger instance. */
  public readonly logger: FuseLogHandler;

  /** Resolved package list. Populated by {@link init}. */
  public readonly packages: FusedPackage[] = [];

  /**
   * Map from import specifier -> package. Populated by {@link init}.
   */
  public readonly specifierMap: Map<string, FusedPackage> = new Map();

  /**
   * Thin Vite `Plugin` object whose hooks delegate to the class methods.
   * Created eagerly in the constructor so the reference never changes.
   */
  public readonly plugin: Plugin;

  /**
   * The Vite dev server instance, if running inside `vite dev`.
   */
  public devServer: ViteDevServer | null = null;

  public constructor(options: ViteFuseOptions) {
    this.options = options;
    this.disabled = options.disabled ?? false;
    this.logger = this.createLogger();
    this.plugin = this.createVitePlugin();

    if (!this.disabled) {
      validateOptions(options);
    }
  }

  // ── Callbacks ────────────────────────────────────────────────────────

  /** Called before a package build starts. */
  public onBuildStart?(pkg: FusedPackage): void | Promise<void>;

  /**
   * Called after a package build completes successfully.
   * Build stats are available on the package via {@link FusedPackage.bundleResult}:
   * `bundleSize`, `moduleCount`, and via {@link FusedPackage.buildTime}.
   */
  public onBuildEnd?(pkg: FusedPackage, inputFiles: string[] | null): void | Promise<void>;

  /** Called when a package build fails. */
  public onBuildError?(pkg: FusedPackage, error: Error): void | Promise<void>;

  /**
   * Called for every event emitted by the plugin, including those
   * routed through a {@link FusedPackage}'s {@link FusedPackage.emit emit}.
   */
  public onEvent?(event: FuseEvent): void;

  // ── Getters ──────────────────────────────────────────────────────────

  /**
   * Whether debug-level events should be emitted.
   * `true` when the logger is at `"debug"` level or an {@link onEvent} handler
   * is registered; callers check this before constructing debug event objects.
   */
  public get debugEnabled(): boolean {
    return this.logger.debugEnabled || this.onEvent !== undefined;
  }

  /** Whether the current environment is a CI environment. */
  public get CI(): boolean {
    return (this._isCI ??= detectCI());
  }

  /** Sets whether the current environment is a CI environment. */
  public set CI(value: boolean | null | undefined) {
    this._isCI = value ?? null;
  }

  /**
   * Disk cache manager, or `null` when caching is disabled.
   *
   * Caching is disabled when:
   * - `cache: false` is set in options
   * - Auto-detection decides to skip (e.g. CI environment with `cache: undefined`)
   *
   * Created lazily on first access via {@link createCache}. Once resolved,
   * the value (including `null`) is cached for the lifetime of the instance.
   */
  public get cache(): FuseCache | null {
    if (!this._cacheResolved) {
      this._cacheResolved = true;
      const { cache } = this.options;
      const enabled = cache === false ? false : cache === true || !this.CI;
      if (enabled) {
        this._cache = this.createCache();
      }
    }
    return this._cache;
  }

  /**
   * Whether the `.mjs` (and `.mjs.map`) output files are written to disk.
   *
   * When `false` (default), outFile paths are virtual and served entirely
   * through Vite's plugin hooks. When `true`, files are written to
   * {@link outDir} so they can be imported directly outside Vite.
   *
   * The `.fsh` binary cache file is written only when caching is enabled
   * (i.e. {@link cache} is not `null`).
   */
  public get writeOutFiles(): boolean {
    return this.options.writeOutFiles ?? false;
  }

  /**
   * Whether caching is enabled and a `FuseCache` instance is available.
   * Convenience shorthand for `this.cache !== null`.
   */
  public get cacheEnabled(): boolean {
    return this.cache !== null;
  }

  /** Resolved project root. Set by {@link init}. */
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

  /**
   * Lazily-computed MD5 hash of all global Vite options that affect every package build.
   * Includes shared `viteOptions` and inherited resolved-config fields.
   * Must match what {@link FusedPackage.buildPackageConfig} merges into builds.
   * Same for every package in this ViteFuse instance — computed once.
   * Consumed by {@link FusedPackage.resolveConfigHash} as part of a single MD5.
   */
  public get optionsHash(): string {
    return (this._optionsHash ??= this.computeOptionsHash());
  }

  /**
   * Resolves the output directory for `.mjs` files.
   * Defaults to {@link cacheDir} when only `cacheDir` is specified,
   * or `node_modules/.cache/vite-fuse` when neither is specified.
   */
  public resolveOutDir(root?: string): string {
    if (this._resolvedOutDir !== null) {
      return this._resolvedOutDir;
    }
    const r = root ?? this._root;
    const { outDir, cacheDir } = this.options;
    this._resolvedOutDir = resolveDirectory(r, outDir ?? cacheDir);
    return this._resolvedOutDir;
  }

  /**
   * Resolves the cache directory for `.fsh` cache files.
   * Defaults to {@link outDir} when only `outDir` is specified,
   * or `node_modules/.cache/vite-fuse` when neither is specified.
   */
  public resolveCacheDir(root?: string): string {
    if (this._resolvedCacheDir !== null) {
      return this._resolvedCacheDir;
    }
    const r = root ?? this._root;
    const { outDir, cacheDir } = this.options;
    this._resolvedCacheDir = resolveDirectory(r, cacheDir ?? outDir);
    return this._resolvedCacheDir;
  }

  /**
   * Emits an owner-level event (not associated with a specific package).
   *
   * Events that carry a `pkg` reference must be emitted via
   * {@link FusedPackage.emit} instead — TypeScript enforces this by
   * requiring `pkg` to be absent here.
   */
  public emit(event: FuseEvent & { readonly pkg?: undefined }): void {
    if (event.level) {
      this.logger.log(event);
    }
    this.onEvent?.(event);
  }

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
      this._managedSpecifiers = buildManagedSpecifierSet(this.options.packages ?? [], this.options.aliases);
    }
    const managed = this._managedSpecifiers;
    const filtered = aliases.filter((a) => !(typeof a.find === "string" && managed.has(a.find)));
    if (filtered.length === aliases.length) {
      return;
    }
    config.resolve = { ...config.resolve, alias: filtered };
  }

  /**
   * Initialises the plugin: resolves all configured packages and starts any prebuilds.
   *
   * Accepts an optional Vite `ResolvedConfig` (when running inside Vite) or a string
   * project root (for standalone usage). When a `ResolvedConfig` is provided, watch
   * mode is auto-detected and the resolved Vite settings (aliases, resolve conditions,
   * esbuild options, etc.) are folded into every package build for cache correctness.
   *
   * Called automatically by the Vite `configResolved` hook. For standalone usage,
   * call manually after construction.
   *
   * @param rootOrConfig  A Vite `ResolvedConfig` object, a string project root, or
   *   `undefined` to use `process.cwd()`.
   */
  public init(rootOrConfig?: string | ResolvedConfig): void {
    let root: string;

    if (rootOrConfig && typeof rootOrConfig === "object") {
      const cfg = rootOrConfig;
      this._resolvedConfig = cfg;

      // Invalidate cached options hash — it depends on the resolved config.
      this._optionsHash = null;

      const testCfg = (cfg as ResolvedConfig & { test?: { watch?: boolean; clearCache?: boolean } }).test;

      // Detect watch mode: Vitest sets `test.watch`, Vite uses `command === 'serve'` or `build.watch`.
      this._watchMode =
        testCfg != null && typeof testCfg === "object"
          ? testCfg.watch === true
          : cfg.command === "serve" || cfg.build.watch != null;

      // Detect vitest --clearCache, --clear-cache argv, or VITE_FUSE_CLEAR_CACHE env var.
      root = cfg.root;
      if (testCfg?.clearCache === true || shouldClearCache()) {
        this.clearCache(root);
      }

      this.logger.attachViteConfig(cfg);
    } else {
      root = rootOrConfig ?? process.cwd();
      if (shouldClearCache()) {
        this.clearCache(root);
      }
    }

    this._root = root;
    this._resolvedOutDir = null;
    this._resolvedCacheDir = null;
    this.resolvePackages();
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
   * (`virtual:vite-fuse:specifier`). This ensures every consumer gets the same module
   * identity regardless of which subpath they import.
   *
   * Returns synchronously when packages are already built (hot path).
   *
   * Called by the Vite `resolveId` hook. The signature matches Vite's hook
   * so subclasses receive the full `resolveId` context when overriding.
   *
   * @param source   Import specifier (bare, relative, or absolute).
   * @param importer Absolute path of the importing module, or `undefined`.
   * @param _options Vite resolveId hook options (attributes, custom, ssr, isEntry).
   * @param _context  Rollup plugin context.
   * @returns The resolved virtual module ID, outfile path, or `null`
   *   if the source does not match any fused package.
   */
  public resolveImport(
    source: string,
    _importer?: string | undefined,
    _options?: FuseResolveOptions,
    _context?: Rollup.PluginContext
  ): Rollup.ResolveIdResult | Promise<Rollup.ResolveIdResult> {
    if (this.disabled) {
      return null;
    }

    const clean = stripImportSuffix(source);

    const pkg = this.getFusedPackage(clean);
    if (!pkg) {
      // Handle virtual bundle IDs and real outFile paths (writeOutFiles=true).
      // Return as an object so rolldown marks them as non-external (virtual).
      if (this._moduleIdMap.has(clean)) {
        return { id: source };
      }
      return null;
    }

    const resolved = pkg.resolveId(source, clean);
    if (pkg.built) {
      if (this.debugEnabled || pkg.onEvent) {
        pkg.emit(new eventTypes.DebugResolveEvent(this, pkg, source, resolved));
      }
      return resolved;
    }
    return pkg.ensureBuilt().then(() => {
      if (this.debugEnabled || pkg.onEvent) {
        pkg.emit(new eventTypes.DebugResolveEvent(this, pkg, source, resolved));
      }
      return resolved;
    });
  }

  /**
   * Returns the in-memory bundle code and sourcemap, or `null` to let Vite read from disk.
   * Returns synchronously unless a watch-mode rebuild is in progress.
   *
   * Called by the Vite `load` hook. The signature matches Vite's hook
   * so subclasses receive the full `load` context when overriding.
   *
   * @param id       Module identifier (virtual or real outFile path).
   * @param _options Vite load hook options (ssr).
   * @returns Bundle code and optional sourcemap, or `null` if the id is not managed.
   */
  public loadBundle(
    id: string,
    _options?: FuseLoadOptions
  ): LoadBundleResult | null | Promise<LoadBundleResult | null> {
    if (this.disabled) {
      return null;
    }

    // Handle bundle module IDs (virtual "virtual:vite-fuse-bundle:name" or real outFile).
    // Must check _moduleIdMap before VIRTUAL_PREFIX: BUNDLE_VIRTUAL_PREFIX starts with VIRTUAL_PREFIX.
    const pkg = this._moduleIdMap.get(id);
    if (pkg) {
      if (this.debugEnabled || pkg.onEvent) {
        pkg.emit(new eventTypes.DebugLoadEvent(this, pkg, id, "bundle"));
      }
      // When writeOutFiles is enabled (per-package or global), return null to let Vite read from disk.
      const writeOutFiles = pkg.config.writeOutFiles ?? this.options.writeOutFiles ?? false;
      if (writeOutFiles) {
        return null;
      }
      if (pkg.buildPromise) {
        return pkg.buildPromise.then(() => pkg.bundleResult?.loadResult ?? null);
      }
      return pkg.bundleResult?.loadResult ?? null;
    }

    // Handle virtual subpath proxy modules (e.g., "virtual:vite-fuse:react/jsx-runtime").
    if (id.startsWith(VIRTUAL_PREFIX)) {
      const specifier = id.slice(VIRTUAL_PREFIX.length);
      const proxyPkg = this.getFusedPackage(specifier);
      if (!proxyPkg) {
        return null;
      }
      if (this.debugEnabled || proxyPkg.onEvent) {
        proxyPkg.emit(new eventTypes.DebugLoadEvent(this, proxyPkg, id, "proxy"));
      }
      return proxyPkg.loadSubpathProxy(specifier);
    }

    return null;
  }

  /**
   * Matches an import source to a bundled package, handling subpath imports.
   * Override to customise specifier matching logic — e.g. to support
   * custom package resolution strategies or dynamic package registration.
   * @see matchFusedPackage for the default implementation.
   */
  public getFusedPackage(source: string): FusedPackage | undefined {
    return matchFusedPackage(source, this.specifierMap);
  }

  /**
   * Eagerly builds all packages in parallel. Errors per package are caught
   * and emitted as events — the promise itself never rejects.
   *
   * Called from the `buildStart` hook so all bundles are ready before
   * rolldown starts resolving modules (rolldown cannot run a nested Vite
   * build inside an async `resolveId` without deadlocking).
   */
  public async buildAll(): Promise<void> {
    if (this.disabled) {
      return;
    }
    const pkgs = this.packages;
    if (pkgs.length === 0) {
      return;
    }
    await Promise.all(pkgs.map((pkg) => pkg.ensureBuilt()));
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
   * Returns stats for all bundles: name, outFile, size, module count, build time, and cache status.
   * Useful for diagnostics and benchmarks.
   */
  public getBundleStats(): Array<{
    name: string;
    outFile: string;
    bundleSize: number;
    moduleCount: number;
    buildTime: number;
    fromCache: boolean;
  }> {
    return this.packages.map((pkg) => {
      const br = pkg.bundleResult;
      return {
        name: pkg.name,
        outFile: pkg.outFile,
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
    this.specifierMap.clear();
    this._moduleIdMap.clear();
  }

  /**
   * Deletes all cached bundle files and metadata.
   * Works even when caching is disabled (clears the directory that *would*
   * be used if caching were enabled).
   *
   * Called automatically when any of these are detected:
   * - vitest `--clearCache` flag
   * - `--clear-cache` in `process.argv`
   * - `VITE_FUSE_CLEAR_CACHE` environment variable set to a truthy value
   * @param root Project root directory. Defaults to `this.root` or `process.cwd()`.
   */
  public clearCache(root?: string): void {
    const r = root ?? (this._root || process.cwd());
    const outDir = this.resolveOutDir(r);
    try {
      rmSync(outDir, { recursive: true, force: true });
    } catch {}
    const cacheDir = this.resolveCacheDir(r);
    if (cacheDir !== outDir) {
      try {
        rmSync(cacheDir, { recursive: true, force: true });
      } catch {}
    }
    this.emit(new eventTypes.CacheClearedEvent(this, outDir));
  }

  /**
   * Resolves package configs and populates {@link packages}, {@link specifierMap}, and the
   * internal module ID map. Called by {@link init} after the project root is set.
   * Override to customise package resolution order, filtering, or post-processing.
   */
  protected resolvePackages(): void {
    const { packages, specifierMap } = this;
    const moduleIdMap = this._moduleIdMap;
    packages.length = 0;
    specifierMap.clear();
    moduleIdMap.clear();

    if (this.disabled) {
      return;
    }

    const root = this.root;
    const req = createRequire(path.join(root, "_.js"));

    // Build up the list of packages to process
    const pkgs: FusedPackage[] = [];
    for (const cfg of this.options.packages ?? []) {
      const pkg = this.createFusedPackage(cfg);
      if (!pkg.resolveEntryPoints(req)) {
        continue;
      }
      pkg.resolve();
      pkgs.push(pkg);
    }

    // Register specifiers and moduleIdMap
    for (const pkg of pkgs) {
      packages.push(pkg);
      moduleIdMap.set(pkg.moduleId, pkg);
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
   * Computes the MD5 hash of all global Vite options that affect every package build.
   * Override to include additional fields or customise how the hash is computed.
   * @see {@link optionsHash}
   */
  protected computeOptionsHash(): string {
    const hasher = new XxHash128Stream();
    hashValue(hasher, this.options.viteOptions);
    // Hash global external patterns — changing them must invalidate all caches.
    if (this.options.external != null) {
      hasher.addString("\0ext:");
      hashValue(hasher, this.options.external);
    }
    const rc = this._resolvedConfig;
    if (rc) {
      // Hash exactly the resolved config fields that buildPackageConfig() inherits.
      // Keep in sync with FusedPackage.buildPackageConfig().
      const { resolve } = rc;
      hasher.addString("\0");
      hashValue(hasher, {
        mode: rc.mode,
        define: rc.define,
        resolve: {
          alias: resolve.alias,
          conditions: resolve.conditions,
          dedupe: resolve.dedupe,
          extensions: resolve.extensions,
          mainFields: resolve.mainFields,
          preserveSymlinks: resolve.preserveSymlinks,
        },
        buildTarget: rc.build?.target,
        buildCssTarget: rc.build?.cssTarget,
        esbuild: rc.esbuild,
        json: rc.json,
      });
    }
    return hasher.digest().toString("hex");
  }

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
    const pb = this;
    return {
      name: "vite-fuse",
      enforce: "pre",
      config: (config: UserConfig): void => {
        pb.applyUserConfig(config);
      },
      configResolved: (cfg: ResolvedConfig): void => {
        pb.init(cfg);
      },
      configureServer: (srv: ViteDevServer): void => {
        pb.attachServer(srv);
      },
      // Pre-build all packages before rolldown starts resolving modules.
      // With rolldown (Vite 8), starting a nested Vite build inside a resolveId
      // promise deadlocks — builds must complete before the outer build's
      // module graph traversal begins.
      async buildStart() {
        await pb.buildAll();
      },
      // Regular function (not arrow) so `this` is the Rollup plugin context,
      // giving access to `this.resolve()` for proper extension resolution.
      // filter.id excludes relative and absolute paths — fused packages are
      // always bare specifiers or virtual:vite-fuse* IDs.
      resolveId: {
        filter: { id: /^(?!\.\.?\/|\/)[^/]|^virtual:vite-fuse/ },
        handler(source, importer, options) {
          return pb.resolveImport(source, importer, options, this as unknown as Rollup.PluginContext);
        },
      },
      // filter.id matches virtual:vite-fuse* IDs (proxy + bundle modules).
      load: {
        filter: { id: /^virtual:vite-fuse/ },
        handler(id: string, options?) {
          return pb.loadBundle(id, options);
        },
      },
      closeBundle: (): void => {
        pb.dispose();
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
   * additional behaviour (e.g. custom build config, proxy generation,
   * or build output processing).
   */
  protected createFusedPackage(config: FusePackageConfig): FusedPackage {
    return new FusedPackage(this, config);
  }

  /**
   * Factory method for creating a bundler engine instance.
   *
   * Returns the appropriate {@link BaseBundler} subclass for the given
   * engine name.  Override to supply a custom bundler implementation or
   * modify bundler selection logic.
   *
   * Each call creates a **new instance** — bundler instances are owned
   * by a single package.  Shared state (e.g. the lazily loaded `rolldown`
   * or `esbuild` module) lives as static fields on each bundler class.
   *
   * Override this method to inject custom bundler implementations.
   *
   * @param name The bundler engine identifier (`"vite"`, `"esbuild"`, or `"rolldown"`).
   * @returns A new bundler instance to use for builds.
   *
   * @example
   * ```ts
   * class MyFuse extends ViteFuse {
   *   protected createBundler(name: FuseBundler): BaseBundler {
   *     if (name === "custom") return new MyCustomBundler();
   *     return super.createBundler(name);
   *   }
   * }
   * ```
   */
  protected createBundler(name: FuseBundler): BaseBundler {
    return bundlerFactory(name);
  }

  /**
   * Resolves a bundler instance for the given engine name.
   * Delegates to the overridable {@link createBundler} factory method.
   * @internal Used by {@link FusedPackage.executeBuild}.
   */
  public resolveBundler(name: FuseBundler): BaseBundler {
    return this.createBundler(name);
  }
}
