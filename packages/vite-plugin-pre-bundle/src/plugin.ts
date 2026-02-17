import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import type { InlineConfig, Plugin, ResolvedConfig, UserConfig, ViteDevServer } from "vite";
import { build as viteBuild } from "vite";
import { type BuildPackageOptions, mergeViteConfigs } from "./build-config";
import { cleanStaleTempDirs, moveOutputFiles } from "./build-files";
import { BundledPackage, type RollupWatcher } from "./bundled-package";
import { BundleCache } from "./cache";
import { LOG_PREFIX, PluginLogger } from "./logger";
import type {
  LoadBundleResult,
  PreBundleBuildResult,
  PreBundlePackageConfig,
  PreBundlePackageInfo,
  VitePreBundleOptions,
} from "./types";
import { formatBytes } from "./utils";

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
  private _server: ViteDevServer | null = null;

  // ── Public properties ──────────────────────────────────────────────────

  /** The options passed to the constructor. */
  public readonly options: Readonly<VitePreBundleOptions>;

  /** Whether the plugin is disabled (pass-through mode). */
  public readonly disabled: boolean;

  /** Logger instance. */
  public readonly logger: PluginLogger;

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

  /** The Vite dev server instance, if running inside `vite dev`. */
  public get server(): ViteDevServer | null {
    return this._server;
  }

  // ── Constructor ────────────────────────────────────────────────────────

  public constructor(options: VitePreBundleOptions) {
    this.options = options;
    this.disabled = options.disabled ?? false;
    this.logger = new PluginLogger(options.logger);
    this.plugin = this.createVitePlugin();

    if (this.disabled) {
      return;
    }

    if (!options.packages?.length) {
      throw new Error(`${LOG_PREFIX} "packages" must be a non-empty array.`);
    }
    for (let i = 0, len = options.packages.length; i < len; ++i) {
      const pkg = options.packages[i];
      if (!pkg.name || typeof pkg.name !== "string") {
        throw new Error(`${LOG_PREFIX} Every package must have a non-empty "name" string.`);
      }
    }
  }

  // ── Optional callbacks (override in subclasses or assign on instances) ─

  /** Called before a package build starts. Override to add pre-build logic. */
  public onBuildStart?(pkg: PreBundlePackageInfo): void | Promise<void>;

  /** Called after a package build completes successfully. Override to add post-build logic. */
  public onBuildEnd?(pkg: PreBundlePackageInfo, result: PreBundleBuildResult): void | Promise<void>;

  /** Called when a package build fails. Override to add error-handling logic. */
  public onBuildError?(pkg: PreBundlePackageInfo, error: Error): void | Promise<void>;

  /**
   * Called with the merged Vite config just before building a package.
   * Return a modified config to override, or `undefined` to use the default.
   * This runs after all config layering (inherited → shared → per-package).
   */
  public transformConfig?(
    config: InlineConfig,
    pkg: PreBundlePackageInfo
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
    if (testCfg?.clearCache === true || this.cache.shouldClearCache()) {
      this.clearCache(cfg.root);
    }

    this._root = cfg.root;
    this.logger.attachViteConfig(cfg);
    this._resolveAllPackages();
  }

  /**
   * Stores the Vite dev server reference for HMR invalidation.
   *
   * Called by the Vite `configureServer` hook.
   */
  public attachServer(srv: ViteDevServer): void {
    this._server = srv;
  }

  /**
   * Intercepts bare and subpath imports matching bundled packages, triggers a
   * lazy build on first access, and returns the bundle's outfile path.
   * Returns synchronously when packages are already built (hot path).
   *
   * Called by the Vite `resolveId` hook.
   */
  public resolveImport(source: string): string | null | Promise<string | null> {
    if (this.disabled) {
      return null;
    }
    const qIdx = source.indexOf("?");
    const clean = qIdx < 0 ? source : source.slice(0, qIdx);
    const pkg = this.getBundledPackage(clean);
    if (!pkg) {
      return null;
    }
    // Preserve query suffix (e.g. ?raw, ?inline, ?url) so Vite's downstream plugins handle it.
    const suffix = qIdx < 0 ? "" : source.slice(qIdx);
    if (pkg.built) {
      return pkg.outfile + suffix;
    }
    return this.ensureBuilt(pkg).then(() => pkg.outfile + suffix);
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
    const pkg = this._outfileMap.get(id);
    if (!pkg) {
      return null;
    }
    if (pkg.buildPromise) {
      return pkg.buildPromise.then(() => (pkg.bundleCode ? { code: pkg.bundleCode, map: pkg.bundleMap } : null));
    }
    return pkg.bundleCode ? { code: pkg.bundleCode, map: pkg.bundleMap } : null;
  }

  /** Matches an import source to a bundled package, handling subpath imports. */
  public getBundledPackage(source: string): BundledPackage | undefined {
    const map = this.specifierMap;
    const exact = map.get(source);
    if (exact) {
      return exact;
    }

    // Extract bare package name for subpath imports (`@scope/pkg/...` or `pkg/...`).
    if (!source || source[0] === "." || source[0] === "/" || source[0] === "\0") {
      return undefined;
    }
    let end: number;
    if (source[0] === "@") {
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
  public invalidateAll(): void {
    const pkgs = this.packages;
    for (let i = 0, len = pkgs.length; i < len; ++i) {
      pkgs[i].markDirty();
    }
  }

  /** Tears down watchers and disposes all packages. Safe to call multiple times. */
  public dispose(): void {
    const pkgs = this.packages;
    const server = this._server;
    for (let i = 0, len = pkgs.length; i < len; ++i) {
      const pkg = pkgs[i];
      pkg.detachWatchers(server);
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
    this.cache.clear(r);
    this.logger.info?.(`Cache cleared: ${this.cache.resolveDir(r)}`);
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
        pkg.built = true;
        pkg.flushInvalidation();
      },
      async (err) => {
        pkg.buildPromise = null;
        pkg.flushInvalidation();
        try {
          await this.onBuildError?.(pkg, err instanceof Error ? err : new Error(String(err)));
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

    if (!useWatch && this.cache.isValid(pkg, options)) {
      this.logger.info?.(`Using cached build for ${pkg.name}`);
      return;
    }

    const cacheDir = path.dirname(pkg.outfile);
    if (!useWatch) {
      cleanStaleTempDirs(cacheDir);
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
        moveOutputFiles(tmpDir, cacheDir, path.basename(pkg.outfile));
      }
    } finally {
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
    }

    const elapsed = performance.now() - t0;

    if (useWatch && result && typeof result === "object" && "on" in result) {
      this.setupWatcher(pkg, result as RollupWatcher);
    }
    const inputFiles = pkg.applyBuildResult(result);
    if (useWatch) {
      this.cache.deleteMetadata(pkg);
    } else {
      this.cache.writeMetadata(pkg, options, inputFiles);
    }

    const suffix = useWatch ? " (watching)" : "";
    this.logger.info?.(
      `Built ${pkg.name} in ${elapsed.toFixed(0)}ms — ${pkg.moduleCount} modules, ${formatBytes(pkg.bundleSize)}${suffix}`
    );

    await this.onBuildEnd?.(pkg, {
      outfile: pkg.outfile,
      elapsed,
      bundleSize: pkg.bundleSize,
      moduleCount: pkg.moduleCount,
    });
  }

  /** Attaches a Rollup watcher to a package and forwards rebuild events. */
  protected setupWatcher(pkg: BundledPackage, watcher: RollupWatcher): void {
    pkg.rollupWatcher = watcher;
    pkg.watchedFiles = this._collectWatchedFiles(pkg);

    const server = this._server;
    if (server) {
      pkg.registerWatchers(server);
    }

    watcher.on("event", (rawEvent: unknown) => {
      const event = rawEvent as { code: string; error?: Error };
      if (event.code === "END") {
        // Clear cached code/map so load() re-reads the rebuilt file from disk
        pkg.bundleCode = null;
        pkg.bundleMap = null;
        pkg.watchedFiles = this._collectWatchedFiles(pkg);
        const srv = this._server;
        if (srv) {
          pkg.registerWatchers(srv);
        }
        this.logger.info?.(`Rebuilt ${pkg.name}`);
      } else if (event.code === "ERROR" && event.error) {
        this.logger.warn?.(`Watch rebuild failed for ${pkg.name}: ${event.error.message}`);
      }
    });
  }

  // ── Private methods ────────────────────────────────────────────────────

  /** Resolves package configs and populates packages, specifierMap, and outfileMap. */
  private _resolveAllPackages(): void {
    this.packages.length = 0;
    this.specifierMap.clear();
    this._outfileMap.clear();

    if (this.disabled) {
      return;
    }
    const resolved = this.resolvePackages(this.options.packages ?? []);
    for (let i = 0, len = resolved.length; i < len; ++i) {
      const pkg = resolved[i];
      this.packages.push(pkg);
      this._outfileMap.set(pkg.outfile, pkg);
    }
    const specMap = this.buildSpecifierMap(resolved);
    for (const [key, value] of specMap) {
      this.specifierMap.set(key, value);
    }
  }

  /** Resolves entry point to an absolute path and returns the watched file set. */
  private _collectWatchedFiles(pkg: BundledPackage): Set<string> {
    const files = new Set<string>();
    const entryAbs = path.resolve(this.root, pkg.entryPoint);
    if (existsSync(entryAbs)) {
      files.add(entryAbs);
    }
    return files;
  }

  // ── Protected factory methods ──────────────────────────────────────────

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
      return new BundleCache(true, cacheDir);
    }
    if (cacheDir === undefined) {
      return new BundleCache(!VitePreBundle.isCI());
    }
    return new BundleCache(cacheDir === true);
  }

  /**
   * Factory method for creating `BundledPackage` instances.
   * Override in subclasses to provide custom package implementations.
   */
  protected createBundledPackage(config: PreBundlePackageConfig): BundledPackage {
    return new BundledPackage(config, this);
  }

  /**
   * Resolves package configs into `BundledPackage` instances.
   * Uses Node's `require.resolve` (Vite's resolver isn't available at config time).
   * Unresolvable packages are logged and skipped.
   * @returns The resolved packages.
   */
  protected resolvePackages(configs: PreBundlePackageConfig[]): BundledPackage[] {
    const req = createRequire(path.join(this.root, "_.js"));
    const resolved: BundledPackage[] = [];

    for (let i = 0, len = configs.length; i < len; ++i) {
      const cfg = configs[i];
      const pkg = this.createBundledPackage(cfg);

      if (!cfg.entryPoint) {
        try {
          pkg.entryPoint = req.resolve(cfg.name);
        } catch {
          this.logger.warn(`Could not resolve "${cfg.name}". Provide an explicit "entryPoint". Skipping.`);
          continue;
        }
      }

      pkg.resolveOutfile(this.root, this.cache.dir, this.options.cachePrefix);
      resolved.push(pkg);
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
          this.logger.warn(`Duplicate specifier "${specifier}" — each must map to exactly one package. Skipping.`);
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
    const config = await mergeViteConfigs(pkg, options, useWatch, tmpDir);
    if (this.transformConfig) {
      return (await this.transformConfig(config, pkg)) ?? config;
    }
    return config;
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
      if (cfg.aliases?.length) {
        for (let j = 0, alen = cfg.aliases.length; j < alen; ++j) {
          managed.add(cfg.aliases[j]);
        }
      } else {
        managed.add(cfg.name);
      }
    }
    return managed;
  }

  // ── Static helpers ─────────────────────────────────────────────────────

  private static _isCI: boolean | null = null;

  /**
   * Detects common CI environments. Result is cached after the first call.
   *
   * Returns `true` when any of these environment variables are set:
   * - `CI` — standard flag used by GitHub Actions, GitLab CI, Travis, CircleCI, etc.
   * - `GITHUB_ACTIONS` — GitHub Actions specific.
   * - `TEAMCITY_VERSION` — TeamCity specific.
   *
   * Override in a subclass to customise CI detection.
   */
  protected static isCI(): boolean {
    let result = VitePreBundle._isCI;
    if (result === null) {
      result =
        VitePreBundle._envTruthy("CI") ||
        VitePreBundle._envTruthy("GITHUB_ACTIONS") ||
        process.env.TEAMCITY_VERSION !== undefined;
      VitePreBundle._isCI = result;
    }
    return result;
  }

  private static _envTruthy(name: string): boolean {
    const val = process.env[name];
    return val !== undefined && val !== "" && val !== "0" && val !== "false";
  }
}
