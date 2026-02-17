import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import type { InlineConfig, Plugin, ResolvedConfig, Rollup, UserConfig, ViteDevServer } from "vite";
import { mergeConfig, build as viteBuild } from "vite";
import { moveOutputFiles } from "./build-files";
import { BundledPackage } from "./bundled-package";
import { BundleCache } from "./cache";
import { LOG_PREFIX, PreBundleLogHandler } from "./logger";
import {
  BuildCompleteMessage,
  BuildFailedMessage,
  CacheClearedMessage,
  CacheHitMessage,
  DebugLoadMessage,
  DebugResolveMessage,
  DuplicateSpecifierMessage,
  ResolveFailedMessage,
} from "./messages";
import type {
  BuildPackageOptions,
  LoadBundleResult,
  PreBundlePackageConfig,
  RollupWatcher,
  SubpathExportInfo,
  VitePreBundleOptions,
} from "./types";
import { _isCI } from "./utils";

/**
 * Pre-bundles specified packages into single ESM files using Vite's library mode.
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
 * Protected methods are virtual — subclass and override them to
 * customise behaviour.
 *
 * @example
 * ```ts
 * // Vite integration
 * new VitePreBundle({
 *   packages: [
 *     { name: 'my-lib', entryPoint: './src/index.ts', watch: true },
 *     { name: 'lodash' },
 *   ],
 * }).plugin
 *
 * // Standalone usage
 * const pb = new VitePreBundle({ packages: [{ name: 'lodash' }] });
 * pb.init();  // or pb.init('/my/project')
 * const resolved = await pb.resolveImport('lodash');
 * const code = resolved ? await pb.loadBundle(resolved) : null;
 * pb.dispose();
 * ```
 */
export class VitePreBundle {
  // ── Private fields ─────────────────────────────────────────────────────

  private _managedSpecifiers: ReadonlySet<string> | null = null;
  private _cache: BundleCache | null = null;
  private readonly _outfileMap: Map<string, BundledPackage> = new Map();

  private _root = "";
  private _watchMode = false;
  private _resolvedConfig: ResolvedConfig | null = null;
  private _isCI: boolean | null = null;

  // ── Public properties ──────────────────────────────────────────────────

  /** The options passed to the constructor. */
  public readonly options: Readonly<VitePreBundleOptions>;

  /** Whether the plugin is disabled (pass-through mode). */
  public readonly disabled: boolean;

  /** Logger instance. */
  public readonly logger: PreBundleLogHandler;

  /** The Vite dev server instance, if running inside `vite dev`. */
  public devServer: ViteDevServer | null = null;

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
  public get cache(): BundleCache {
    let cache = this._cache;
    if (!cache) {
      cache = this.createCache();
      this._cache = cache;
    }
    return cache;
  }

  /** Resolved package list. Populated by {@link init} or {@link applyResolvedConfig}. */
  public readonly packages: BundledPackage[] = [];

  /** Map from import specifier → package. Populated by {@link init} or {@link applyResolvedConfig}. */
  public readonly specifierMap: Map<string, BundledPackage> = new Map();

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

  public constructor(options: VitePreBundleOptions) {
    this.options = options;
    this.disabled = options.disabled ?? false;
    this.logger = this.createLogger();
    this.plugin = this.createVitePlugin();

    if (this.disabled) {
      return;
    }

    const pkgConfigs = options.packages;
    if (!pkgConfigs?.length) {
      throw new Error(`${LOG_PREFIX} "packages" must be a non-empty array.`);
    }
    for (let i = 0, len = pkgConfigs.length; i < len; ++i) {
      const pkg = pkgConfigs[i];
      if (!pkg.name || typeof pkg.name !== "string") {
        throw new Error(`${LOG_PREFIX} Every package must have a non-empty "name" string.`);
      }
    }
  }

  // ── Optional callbacks (override in subclasses or assign on instances) ─

  /** Called before a package build starts. Override to add pre-build logic. */
  public onBuildStart?(pkg: BundledPackage): void | Promise<void>;

  /**
   * Called after a package build completes successfully.
   * Build stats are available on the package: {@link BundledPackage.buildTime},
   * {@link BundledPackage.bundleSize}, {@link BundledPackage.moduleCount}.
   */
  public onBuildEnd?(pkg: BundledPackage): void | Promise<void>;

  /** Called when a package build fails. Override to add error-handling logic. */
  public onBuildError?(pkg: BundledPackage, error: Error): void | Promise<void>;

  /**
   * Called with the merged Vite config just before building a package.
   * Return a modified config to override, or `undefined` to use the default.
   * This runs after all config layering (inherited → shared → per-package).
   */
  public transformConfig?(
    config: InlineConfig,
    pkg: BundledPackage
  ): InlineConfig | undefined | Promise<InlineConfig | undefined>;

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
      this._managedSpecifiers = this.buildManagedSpecifiers();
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

    // Detect vitest --clearCache, --clear-cache argv, or VITE_PRE_BUNDLE_CLEAR_CACHE env var.
    const cfgRoot = cfg.root;
    if (testCfg?.clearCache === true || this.cache.shouldClearCache()) {
      this.clearCache(cfgRoot);
    }

    this._root = cfgRoot;
    this.logger.attachViteConfig(cfg);
    this._resolveAllPackages();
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
   * (`\0vpb:specifier`). This ensures every consumer gets the same module
   * identity regardless of which subpath they import.
   *
   * Returns synchronously when packages are already built (hot path).
   *
   * Called by the Vite `resolveId` hook.
   */
  public resolveImport(source: string): string | null | Promise<string | null> {
    if (this.disabled) {
      return null;
    }
    const clean = this.stripQueryHash(source);
    const pkg = this.getBundledPackage(clean);
    if (!pkg) {
      return null;
    }

    // Determine the resolved ID for this import specifier.
    const resolved = this._resolveId(pkg, source, clean);
    if (pkg.built) {
      this.logger.log(new DebugResolveMessage(source, resolved));
      return resolved;
    }
    return this.ensureBuilt(pkg).then(() => {
      this.logger.log(new DebugResolveMessage(source, resolved));
      return resolved;
    });
  }

  /**
   * Computes the resolved ID for an import of a bundled package.
   *
   * - Bare imports (no query/hash) of ESM packages with subpath exports → virtual proxy ID.
   * - Imports with query/hash suffix → outfile path with suffix (for Vite's asset pipeline).
   * - CJS packages without subpath map → outfile path directly.
   */
  private _resolveId(pkg: BundledPackage, source: string, clean: string): string {
    // Only use virtual proxy for bare imports (no query/hash suffix).
    // Imports with ?raw, ?url, ?worker etc. go to the outfile path
    // so Vite's asset pipeline can handle them correctly.
    if (source.length === clean.length) {
      const subpath = pkg.subpathMap.get(clean);
      if (subpath) {
        // Use the canonical specifier (pkg.name-based, not alias-based)
        return `\0vpb:${subpath.specifier}`;
      }
      // Unknown subpath falls back to main entry proxy (if available).
      // CJS packages without subpath map entries fall through to the outfile path.
      if (pkg.subpathMap.has(pkg.name)) {
        return `\0vpb:${pkg.name}`;
      }
      return pkg.outfile;
    }
    // Preserve ?query / #hash suffix (e.g. ?raw, ?inline, ?url) for downstream Vite plugins.
    return pkg.outfile + source.slice(clean.length);
  }

  /**
   * Returns the in-memory bundle code and sourcemap, or `null` to let Vite read from disk.
   * Returns synchronously unless a watch-mode rebuild is in progress.
   *
   * Called by the Vite `load` hook.
   */
  public loadBundle(id: string): LoadBundleResult | null | Promise<LoadBundleResult | null> {
    if (this.disabled) {
      return null;
    }

    // Handle virtual subpath proxy modules (e.g., "\0vpb:react/jsx-runtime").
    if (id.charCodeAt(0) === 0 && id.startsWith("\0vpb:")) {
      this.logger.log(new DebugLoadMessage(id, "proxy"));
      return this.loadSubpathProxy(id.slice(5));
    }

    const pkg = this._outfileMap.get(id);
    if (!pkg) {
      return null;
    }
    this.logger.log(new DebugLoadMessage(id, "bundle"));
    if (pkg.buildPromise) {
      return pkg.buildPromise.then(() => {
        const code = pkg.bundleCode;
        return code ? { code, map: pkg.bundleMap } : null;
      });
    }
    const code = pkg.bundleCode;
    return code ? { code, map: pkg.bundleMap } : null;
  }

  /** Matches an import source to a bundled package, handling subpath imports. */
  public getBundledPackage(source: string): BundledPackage | undefined {
    const map = this.specifierMap;
    const exact = map.get(source);
    if (exact) {
      return exact;
    }

    // Extract bare package name for subpath imports (`@scope/pkg/...` or `pkg/...`).
    if (!source) {
      return undefined;
    }
    const firstChar = source[0];
    if (firstChar === "." || firstChar === "/" || firstChar === "\0") {
      return undefined;
    }
    let end: number;
    if (firstChar === "@") {
      const firstSlash = source.indexOf("/");
      if (firstSlash < 0) {
        return undefined;
      }
      end = source.indexOf("/", firstSlash + 1);
    } else {
      end = source.indexOf("/");
    }
    if (end < 0) {
      // No subpath — already tried exact match above
      return undefined;
    }
    return map.get(source.slice(0, end));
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
   * - `VITE_PRE_BUNDLE_CLEAR_CACHE` environment variable set to a truthy value
   * @param root Project root directory. Defaults to `this.root` or `process.cwd()`.
   */
  public clearCache(root?: string): void {
    const r = root ?? (this._root || process.cwd());
    const cache = this.cache;
    cache.clear(r);
    this.logger.log(new CacheClearedMessage(cache.resolveDir(r)));
  }

  // ── Protected methods ──────────────────────────────────────────────────

  /**
   * Ensures a package is built exactly once. Concurrent callers share the same promise.
   * Handles cycles: if package A triggers a build that imports package B, and B
   * also imports A, the second `ensureBuilt(A)` call returns the in-flight promise.
   */
  protected async ensureBuilt(pkg: BundledPackage): Promise<void> {
    if (pkg.built) {
      return;
    }

    pkg.buildPromise ??= this.buildPackage(pkg).then(
      () => {
        pkg.markBuilt();
      },
      async (err) => {
        pkg.markBuildFailed();
        const error = err instanceof Error ? err : new Error(String(err));
        this.logger.log(new BuildFailedMessage(pkg.name, error));
        try {
          await this.onBuildError?.(pkg, error);
        } catch {}
        throw err;
      }
    );

    await pkg.buildPromise;
  }

  /** Builds a single package using Vite's build API. Sets up watch mode if applicable. */
  protected async buildPackage(pkg: BundledPackage): Promise<void> {
    const options: BuildPackageOptions = {
      root: this.root,
      sharedViteOptions: this.options.viteOptions,
      resolvedConfig: this.resolvedConfig,
    };

    const useWatch = pkg.config.watch === true && this.watchMode;
    const cache = this.cache;

    if (!useWatch && cache.isValid(pkg, options)) {
      this.logger.log(new CacheHitMessage(pkg.name));
      cache.loadSubpathMetadata(pkg);
      return;
    }

    const pkgName = pkg.name;
    const outfile = pkg.outfile;
    const cacheDir = path.dirname(outfile);
    if (!useWatch) {
      cache.removeOrphaned(cacheDir);
    }

    await this.onBuildStart?.(pkg);

    const t0 = performance.now();
    const uid = randomUUID().replace(/-/g, "").slice(0, 12);
    const tmpDir = useWatch ? null : path.join(cacheDir, `.tmp-${process.pid}-${uid}`);
    const config = await this.buildPackageConfig(pkg, options, useWatch, tmpDir);
    let result: unknown;
    try {
      result = await viteBuild(config);
      if (tmpDir) {
        moveOutputFiles(tmpDir, cacheDir, path.basename(outfile));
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
      pkg.setupWatcher(result as RollupWatcher);
    }
    const inputFiles = pkg.applyBuildResult(result);
    if (useWatch) {
      cache.deleteMetadata(pkg);
    } else {
      cache.writeMetadata(pkg, options, inputFiles);
    }

    this.logger.log(new BuildCompleteMessage(pkgName, pkg.buildTime, pkg.moduleCount, pkg.bundleSize, useWatch));

    await this.onBuildEnd?.(pkg);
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
    const resolved = this.resolvePackages(this.options.packages ?? []);
    for (let i = 0, len = resolved.length; i < len; ++i) {
      const pkg = resolved[i];
      packages.push(pkg);
      outfileMap.set(pkg.outfile, pkg);
    }
    const specMap = this.buildSpecifierMap(resolved);
    for (const [key, value] of specMap) {
      specifierMap.set(key, value);
    }
  }

  // ── Protected factory methods ──────────────────────────────────────────

  /**
   * Creates the logger instance used by this plugin.
   * Called once from the constructor — override to provide a custom log handler.
   */
  protected createLogger(): PreBundleLogHandler {
    return new PreBundleLogHandler();
  }

  /**
   * Creates the thin Vite `Plugin` adapter whose hooks delegate to this instance.
   * Called once from the constructor — override to add custom hooks or metadata.
   */
  protected createVitePlugin(): Plugin {
    const self = this;
    return {
      name: "vite-pre-bundle",
      enforce: "pre",
      config(config: UserConfig): void {
        self.applyUserConfig(config);
      },
      configResolved(cfg: ResolvedConfig): void {
        self.applyResolvedConfig(cfg);
      },
      configureServer(srv: ViteDevServer): void {
        self.attachServer(srv);
      },
      resolveId(source: string) {
        return self.resolveImport(source);
      },
      load(id: string) {
        return self.loadBundle(id);
      },
      closeBundle(): void {
        self.dispose();
      },
    };
  }

  /**
   * Creates the {@link BundleCache} instance.
   * Called lazily on first access — override to provide a custom cache implementation.
   */
  protected createCache(): BundleCache {
    const cacheDir = this.options.cacheDir;
    if (typeof cacheDir === "string") {
      return new BundleCache(!this.CI, cacheDir);
    }
    if (cacheDir === undefined) {
      return new BundleCache(!this.CI);
    }
    return new BundleCache(cacheDir === true);
  }

  /**
   * Factory method for creating `BundledPackage` instances.
   * Override in subclasses to provide custom package implementations.
   */
  protected createBundledPackage(config: PreBundlePackageConfig): BundledPackage {
    return new BundledPackage(this, config);
  }

  /**
   * Resolves package configs into `BundledPackage` instances.
   * Uses Node's `require.resolve` (Vite's resolver isn't available at config time).
   * Unresolvable packages are logged and skipped.
   * @returns The resolved packages.
   */
  protected resolvePackages(configs: PreBundlePackageConfig[]): BundledPackage[] {
    const root = this.root;
    const req = createRequire(path.join(root, "_.js"));
    const resolved: BundledPackage[] = [];

    for (let i = 0, len = configs.length; i < len; ++i) {
      const cfg = configs[i];
      const pkg = this.createBundledPackage(cfg);
      const { name } = cfg;

      if (!cfg.entryPoint) {
        try {
          pkg.entryPoint = req.resolve(name);
        } catch {
          this.logger.log(new ResolveFailedMessage(name));
          continue;
        }
      }

      pkg.resolveOutfile(root, this.cache.dir, this.options.cachePrefix);
      resolved.push(pkg);
    }

    // Discover subpath exports for packages with subpaths enabled (from package.json exports).
    for (let i = 0, len = resolved.length; i < len; ++i) {
      if (resolved[i].subpathsEnabled) {
        this.resolveSubpathExports(resolved[i]);
      }
    }

    return resolved;
  }

  /** Populates a specifier → package lookup map from the given package list. */
  protected buildSpecifierMap(packages: BundledPackage[]): Map<string, BundledPackage> {
    const map = new Map<string, BundledPackage>();
    for (let i = 0, len = packages.length; i < len; ++i) {
      const pkg = packages[i];
      const specifiers = pkg.specifiers;
      for (let j = 0, slen = specifiers.length; j < slen; ++j) {
        const specifier = specifiers[j];
        if (map.has(specifier)) {
          this.logger.log(new DuplicateSpecifierMessage(specifier));
          continue;
        }
        map.set(specifier, pkg);
      }
    }
    return map;
  }

  /** Builds the final Vite config for a package: merges layers, then applies {@link transformConfig}. */
  protected async buildPackageConfig(
    pkg: BundledPackage,
    options: BuildPackageOptions,
    useWatch: boolean,
    tmpDir: string | null
  ): Promise<InlineConfig> {
    let config = await this.mergeViteConfigs(pkg, options, useWatch, tmpDir);
    if (this.transformConfig) {
      config = (await this.transformConfig(config, pkg)) ?? config;
    }
    // Inject subpath bundling plugin when the package has subpath exports or uses a main proxy.
    // Runs AFTER transformConfig so user customisation is preserved.
    if (pkg.subpaths.length > 0 || pkg.mainSubpath) {
      config = this.applySubpathBundling(config, pkg, options.root);
    }
    return config;
  }

  /** Layers base → inherited → shared → per-package into a final InlineConfig. Override to customise config layering. */
  protected mergeViteConfigs(
    pkg: BundledPackage,
    options: BuildPackageOptions,
    useWatch: boolean,
    tmpDir: string | null
  ): InlineConfig {
    let config = this.buildBaseConfig(pkg, options, useWatch, tmpDir);
    if (options.resolvedConfig) {
      config = mergeConfig(config, this.buildInheritedConfig(options.resolvedConfig));
    }
    if (options.sharedViteOptions) {
      config = mergeConfig(config, options.sharedViteOptions);
    }
    if (pkg.config.viteOptions) {
      config = mergeConfig(config, pkg.config.viteOptions);
    }
    return config;
  }

  /** Builds the base Vite config for a package build. Override to customise the base layer. */
  protected buildBaseConfig(
    pkg: BundledPackage,
    options: BuildPackageOptions,
    useWatch: boolean,
    tmpDir: string | null
  ): InlineConfig {
    const outfile = pkg.outfile;
    const basename = path.basename(outfile);
    const outDir = tmpDir ?? path.dirname(outfile);
    return {
      root: options.root,
      logLevel: "warn",
      esbuild: {
        keepNames: true,
        minifyIdentifiers: false,
      },
      build: {
        lib: {
          entry: pkg.entryPoint,
          formats: ["es"],
          fileName: () => basename,
        },
        outDir,
        emptyOutDir: false,
        sourcemap: true,
        minify: "esbuild",
        rollupOptions: {
          treeshake: false,
          external: pkg.config.external ?? [],
          output: { entryFileNames: basename },
        },
        watch: useWatch ? {} : null,
      },
    };
  }

  /**
   * Extracts safe, non-conflicting options from the host Vite resolved config
   * to inherit in the internal library-mode build. Override to customise inherited settings.
   */
  protected buildInheritedConfig(rc: ResolvedConfig): InlineConfig {
    const inherited: InlineConfig = { mode: rc.mode };
    if (rc.define) {
      inherited.define = rc.define;
    }
    const { resolve } = rc;
    inherited.resolve = {
      conditions: resolve.conditions,
      extensions: resolve.extensions,
      mainFields: resolve.mainFields,
    };
    return inherited;
  }

  /**
   * Strips query string (`?...`) and/or hash (`#...`) suffixes from an import specifier.
   * Returns the bare module path. Override to customise specifier normalisation.
   */
  protected stripQueryHash(source: string): string {
    const qIdx = source.indexOf("?");
    const hIdx = source.indexOf("#");
    if (qIdx < 0 && hIdx < 0) {
      return source;
    }
    if (qIdx >= 0 && (hIdx < 0 || qIdx < hIdx)) {
      return source.slice(0, qIdx);
    }
    return source.slice(0, hIdx);
  }

  // ── Subpath export support ─────────────────────────────────────────────

  /**
   * Discovers subpath exports for a package by reading its `package.json` `exports` field.
   * Populates {@link BundledPackage.subpaths}, {@link BundledPackage.subpathMap},
   * and {@link BundledPackage.mainSubpath}.
   *
   * The main entry (\".\") is also added as a `SubpathExportInfo` with `isMainEntry: true`
   * so that all imports (including the main specifier) go through virtual proxies.
   *
   * Errors during discovery are silently ignored — the package will still build
   * without subpath support. Subpath bundling is skipped when `treeshake` is not `false`.
   *
   * Override to customise subpath discovery (e.g. add directory scanning for local packages).
   */
  protected resolveSubpathExports(pkg: BundledPackage): void {
    try {
      this._resolveSubpathExportsCore(pkg);
    } catch {
      // Be forgiving — if anything goes wrong, just skip subpath discovery.
      pkg.subpaths = [];
      pkg.subpathMap = new Map();
      pkg.mainSubpath = null;
    }
  }

  /** Core implementation of subpath discovery, wrapped by {@link resolveSubpathExports} for error safety. */
  private _resolveSubpathExportsCore(pkg: BundledPackage): void {
    const entryPoint = path.isAbsolute(pkg.entryPoint) ? pkg.entryPoint : path.resolve(this.root, pkg.entryPoint);

    // Check if treeshake is explicitly enabled — skip subpath bundling when it is.
    // Default treeshake is false in our config, so this only triggers when the user
    // or per-package viteOptions explicitly set treeshake to a truthy value.
    if (this._isTreeShakeEnabled(pkg)) {
      return;
    }

    const pkgJsonPath = this.findPackageJson(entryPoint);
    if (!pkgJsonPath) {
      // No package.json found — still create the main entry proxy for consistency.
      this._addMainEntryOnly(pkg, entryPoint);
      return;
    }

    let pkgJson: Record<string, unknown>;
    try {
      pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    } catch {
      this._addMainEntryOnly(pkg, entryPoint);
      return;
    }

    const exportsField = pkgJson.exports;

    // Only discover subpath exports for ESM packages.
    // CJS packages (no "type" or "type": "commonjs") can't be reliably
    // namespace-imported (export * as) due to CJS-to-ESM conversion issues.
    if (pkgJson.type !== "module") {
      return;
    }

    // If no exports field (or not an object), just set up the main entry proxy.
    if (!exportsField || typeof exportsField !== "object" || Array.isArray(exportsField)) {
      this._addMainEntryOnly(pkg, entryPoint);
      return;
    }

    const result = this.parseSubpathExports(pkg, exportsField as Record<string, unknown>, entryPoint, pkgJsonPath);
    pkg.subpaths = result.subpaths;
    pkg.subpathMap = result.subpathMap;
    pkg.mainSubpath = result.mainSubpath;
  }

  /** Adds only the main entry proxy without any subpath exports. */
  private _addMainEntryOnly(pkg: BundledPackage, entryPoint: string): void {
    const mainInfo: SubpathExportInfo = {
      specifier: pkg.name,
      entryPoint,
      namespaceKey: "",
      isMainEntry: true,
      exportNames: [],
      hasDefaultExport: false,
      liveBindingExports: [],
    };
    pkg.mainSubpath = mainInfo;
    pkg.subpathMap = new Map();
    // Register main entry for all specifiers
    for (const spec of pkg.specifiers) {
      pkg.subpathMap.set(spec, mainInfo);
    }
  }

  /**
   * Returns `true` if tree-shaking is explicitly enabled for this package.
   * Checks per-package viteOptions, shared viteOptions, and the resolved Vite config.
   */
  private _isTreeShakeEnabled(pkg: BundledPackage): boolean {
    // Check per-package rollupOptions
    const pkgTreeshake =
      (pkg.config.viteOptions?.build as Record<string, unknown> | undefined)?.rollupOptions &&
      ((pkg.config.viteOptions?.build as Record<string, unknown>)?.rollupOptions as Record<string, unknown>)?.treeshake;
    if (pkgTreeshake !== undefined && pkgTreeshake !== null && pkgTreeshake !== false) {
      return true;
    }
    // Check shared viteOptions
    const sharedTreeshake =
      (this.options.viteOptions?.build as Record<string, unknown> | undefined)?.rollupOptions &&
      ((this.options.viteOptions?.build as Record<string, unknown>)?.rollupOptions as Record<string, unknown>)
        ?.treeshake;
    if (sharedTreeshake !== undefined && sharedTreeshake !== null && sharedTreeshake !== false) {
      return true;
    }
    return false;
  }

  /**
   * Parses subpath export entries from a `package.json` `exports` object.
   * Returns the subpath list, lookup map, and main entry subpath info.
   * Also adds the main entry (".") as a SubpathExportInfo with `isMainEntry: true`.
   *
   * Errors during individual subpath resolution are silently ignored (forgiving mode).
   */
  protected parseSubpathExports(
    pkg: BundledPackage,
    exportsField: Record<string, unknown>,
    entryPoint: string,
    pkgJsonPath: string
  ): { subpaths: SubpathExportInfo[]; subpathMap: Map<string, SubpathExportInfo>; mainSubpath: SubpathExportInfo } {
    const subpaths: SubpathExportInfo[] = [];
    const subpathMap = new Map<string, SubpathExportInfo>();
    const pkgDir = path.dirname(pkgJsonPath);
    const specifierBases = pkg.specifiers;
    let index = 0;

    // Create the main entry subpath info.
    const mainSubpath: SubpathExportInfo = {
      specifier: pkg.name,
      entryPoint,
      namespaceKey: "",
      isMainEntry: true,
      exportNames: [],
      hasDefaultExport: false,
      liveBindingExports: [],
    };

    // Register the main entry for all base specifiers.
    for (let j = 0, slen = specifierBases.length; j < slen; ++j) {
      subpathMap.set(specifierBases[j], mainSubpath);
    }

    for (const [key, value] of Object.entries(exportsField)) {
      // Skip the main entry "." and "./" — already handled above.
      if (key === "." || key === "./" || !key.startsWith("./")) {
        continue;
      }

      // Skip wildcard patterns — not yet supported.
      if (key.includes("*")) {
        continue;
      }

      try {
        const target = this.resolveExportTarget(value);
        if (!target) {
          continue;
        }

        const resolvedEntry = path.resolve(pkgDir, target);
        if (!existsSync(resolvedEntry) || resolvedEntry === entryPoint) {
          continue;
        }

        const subpathSuffix = key.slice(2);
        const info: SubpathExportInfo = {
          specifier: `${pkg.name}/${subpathSuffix}`,
          entryPoint: resolvedEntry,
          namespaceKey: `__vpb$${index++}`,
          isMainEntry: false,
          exportNames: [],
          hasDefaultExport: false,
          liveBindingExports: [],
        };

        subpaths.push(info);
        for (let j = 0, slen = specifierBases.length; j < slen; ++j) {
          subpathMap.set(`${specifierBases[j]}/${subpathSuffix}`, info);
        }
      } catch {}
    }

    return { subpaths, subpathMap, mainSubpath };
  }

  /**
   * Finds the nearest `package.json` by walking up from the given file path.
   * Override to customise package root detection.
   */
  protected findPackageJson(startPath: string): string | null {
    let dir = path.dirname(startPath);
    const root = path.parse(dir).root;
    while (dir.length > root.length) {
      const candidate = path.join(dir, "package.json");
      if (existsSync(candidate)) {
        return candidate;
      }
      dir = path.dirname(dir);
    }
    return null;
  }

  /**
   * Resolves the target path from a `package.json` `exports` field value.
   * Handles conditional exports by preferring `import` → `default` conditions.
   * Override to customise condition resolution.
   */
  protected resolveExportTarget(value: unknown): string | null {
    if (typeof value === "string") {
      return value;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      return this.resolveExportTarget(obj.import) ?? this.resolveExportTarget(obj.default) ?? null;
    }
    return null;
  }

  /**
   * Returns the in-memory proxy module for a subpath import specifier.
   * For the main entry (`isMainEntry: true`), generates a `export *` proxy.
   * For subpaths, generates a namespace-destructuring proxy.
   */
  protected loadSubpathProxy(specifier: string): LoadBundleResult | null {
    const pkg = this.getBundledPackage(specifier);
    if (!pkg) {
      return null;
    }
    const subpath = pkg.subpathMap.get(specifier);
    if (!subpath) {
      return null;
    }
    let code = pkg.proxyCache.get(specifier);
    if (code === undefined) {
      code = this.generateSubpathProxy(pkg, subpath);
      pkg.proxyCache.set(specifier, code);
    }
    return { code };
  }

  /**
   * Generates the proxy module code for a subpath or main entry export.
   *
   * For the main entry (`isMainEntry: true`):
   * Uses `export * from "bundle.mjs"` to re-export all named exports,
   * and `export { default }` if the entry has a default export. This avoids
   * needing to track named exports for the main entry.
   *
   * For subpath entries:
   * Uses individual prefixed re-exports (`export { __vpb$N$name as name } from "bundle"`) to
   * preserve ESM live bindings for mutable exports (`export let`, reassigned `export function`).
   * Falls back to namespace destructuring for any exports discovered only in buildEnd
   * (e.g. from `export *` chains not resolved during the transform phase).
   *
   * Override to customise proxy generation.
   */
  protected generateSubpathProxy(pkg: BundledPackage, subpath: SubpathExportInfo): string {
    const outfile = JSON.stringify(pkg.outfile);

    if (subpath.isMainEntry) {
      // Main entry proxy: re-export everything from the bundle.
      // The bundle's top-level exports ARE the main entry's exports (plus __vpb$ namespaces).
      const lines: string[] = [];
      lines.push(`export * from ${outfile};`);
      if (subpath.hasDefaultExport) {
        lines.push(`export { default } from ${outfile};`);
      }
      return `${lines.join("\n")}\n`;
    }

    // Subpath proxy: prefer individual prefixed re-exports for live ESM bindings.
    const lines: string[] = [];
    const liveSet = new Set(subpath.liveBindingExports);
    const allNamedExports = subpath.exportNames.filter((n) => n !== "default");

    // Live-binding re-exports: these have individual prefixed exports in the bundle.
    const liveNamed = allNamedExports.filter((n) => liveSet.has(n));
    if (liveNamed.length > 0) {
      lines.push(
        `export { ${liveNamed.map((n) => `${subpath.namespaceKey}$${n} as ${n}`).join(", ")} } from ${outfile};`
      );
    }

    // Default export: live re-export if available, otherwise namespace fallback.
    if (subpath.hasDefaultExport) {
      if (liveSet.has("default")) {
        lines.push(`export { ${subpath.namespaceKey}$default as default } from ${outfile};`);
      } else {
        if (!lines.some((l) => l.includes("__ns"))) {
          lines.push(`import { ${subpath.namespaceKey} as __ns } from ${outfile};`);
        }
        lines.push("export default __ns.default;");
      }
    }

    // Dead-binding fallback: exports discovered only in buildEnd (e.g. from export * chains)
    // that were not pre-discovered during transform and thus lack individual prefixed exports.
    const deadNamed = allNamedExports.filter((n) => !liveSet.has(n));
    if (deadNamed.length > 0) {
      if (!lines.some((l) => l.includes("__ns"))) {
        lines.push(`import { ${subpath.namespaceKey} as __ns } from ${outfile};`);
      }
      lines.push(`export const { ${deadNamed.join(", ")} } = __ns;`);
    }

    return `${lines.join("\n")}\n`;
  }

  /**
   * Injects a Rollup plugin into the build config that:
   * 1. Pre-discovers each subpath's exports via `this.load()` for live-binding support.
   * 2. Appends individual prefixed re-exports AND `export * as __vpb$N` to the entry.
   * 3. Collects the authoritative export list in `buildEnd`.
   *
   * Individual prefixed re-exports (`export { x as __vpb$N$x }`) create ESM live
   * bindings — mutable exports (`export let`, reassigned functions) stay in sync.
   * The namespace `export * as __vpb$N` acts as a fallback for any exports not
   * discovered during transform (e.g. from `export *` chains).
   */
  protected applySubpathBundling(config: InlineConfig, pkg: BundledPackage, root: string): InlineConfig {
    const entryPoint = path.isAbsolute(pkg.entryPoint) ? pkg.entryPoint : path.resolve(root, pkg.entryPoint);
    const mainSubpath = pkg.mainSubpath;

    const subpathPlugin: Plugin = {
      name: "vpb-subpath-bundling",

      // Async transform: pre-discover exports via `this.load()`, then append
      // individual prefixed re-exports + namespace fallback to the entry code.
      async transform(this: Rollup.PluginContext, code: string, id: string) {
        if (id !== entryPoint || pkg.subpaths.length === 0) {
          return undefined;
        }

        // Phase 1: eagerly load each subpath module so Rollup parses it
        // and populates ModuleInfo.exports with directly-declared exports
        // and named re-exports (export { x } from). Star re-exports
        // (export * from) may not be fully resolved yet — the namespace
        // fallback covers those.
        for (const sub of pkg.subpaths) {
          try {
            const loaded = await this.load({ id: sub.entryPoint });
            if (loaded.exports) {
              sub.liveBindingExports = [...loaded.exports];
              if (loaded.hasDefaultExport && !loaded.exports.includes("default")) {
                sub.liveBindingExports.push("default");
              }
            }
          } catch {
            // Forgiving — this subpath will use namespace destructuring fallback.
          }
        }

        // Phase 2: build the re-export suffix for the entry.
        const suffixLines: string[] = [];
        for (const sub of pkg.subpaths) {
          const entryRef = JSON.stringify(sub.entryPoint);

          // Individual prefixed re-exports for live ESM bindings.
          const liveNamed = sub.liveBindingExports.filter((n) => n !== "default");
          if (liveNamed.length > 0) {
            suffixLines.push(
              `export { ${liveNamed.map((n) => `${n} as ${sub.namespaceKey}$${n}`).join(", ")} } from ${entryRef};`
            );
          }
          if (sub.liveBindingExports.includes("default")) {
            suffixLines.push(`export { default as ${sub.namespaceKey}$default } from ${entryRef};`);
          }

          // Namespace fallback for exports discovered later (export * chains).
          suffixLines.push(`export * as ${sub.namespaceKey} from ${entryRef};`);
        }

        if (suffixLines.length === 0) {
          return undefined;
        }
        return { code: `${code}\n${suffixLines.join("\n")}\n`, map: null };
      },

      // Collect the authoritative export names for all subpaths and the main entry.
      buildEnd(this: Rollup.PluginContext, error?: Error) {
        if (error) {
          return;
        }
        for (const sub of pkg.subpaths) {
          try {
            const info = this.getModuleInfo(sub.entryPoint);
            if (info) {
              sub.exportNames = info.exports ? [...info.exports] : [];
              sub.hasDefaultExport = info.hasDefaultExport ?? false;
            }
          } catch {
            // Forgiving — skip this entry on error.
          }
        }
        // Collect the main entry's export metadata for its proxy.
        if (mainSubpath) {
          try {
            const info = this.getModuleInfo(entryPoint);
            if (info) {
              mainSubpath.hasDefaultExport = info.hasDefaultExport ?? false;
            }
          } catch {
            // Forgiving — proxy will still work, just won't re-export default.
          }
        }
      },
    };

    const result = { ...config };
    const plugins: Plugin[] = Array.isArray(config.plugins) ? [...(config.plugins as Plugin[])] : [];
    plugins.push(subpathPlugin);
    result.plugins = plugins;
    return result;
  }

  /**
   * Builds the set of import specifiers managed by this plugin.
   * Called lazily on first access — override to customise which specifiers are intercepted.
   */
  protected buildManagedSpecifiers(): ReadonlySet<string> {
    const managed = new Set<string>();
    const configs = this.options.packages ?? [];
    for (let i = 0, len = configs.length; i < len; ++i) {
      const cfg = configs[i];
      const aliases = cfg.aliases;
      if (aliases?.length) {
        for (let j = 0, alen = aliases.length; j < alen; ++j) {
          managed.add(aliases[j]);
        }
      } else {
        managed.add(cfg.name);
      }
    }
    return managed;
  }
}
