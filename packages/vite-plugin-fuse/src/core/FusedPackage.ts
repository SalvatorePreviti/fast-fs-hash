import path from "node:path";
import type { Rollup } from "vite";
import { loadSubpathMetadata } from "../cache/cache-helpers";
import type { FuseCache } from "../cache/FuseCache";
import type { FuseFileContents } from "../cache/fuse-format";
import type { FusePackageEvent } from "../events";
import { eventTypes } from "../events";
import { resolvePackageEntry } from "../resolve/package-resolver";
import type { NearestPackageJson } from "../resolve/subpath-exports";
import { generateSubpathProxyCode, readNearestPackageJson } from "../resolve/subpath-exports";
import { resolveSubpathsCore } from "../resolve/subpath-resolution";
import type {
  BuildPackageOptions,
  FusedBundleData,
  FusePackageConfig,
  FusePackageInfo,
  LoadBundleResult,
} from "../types";
import { runWithLock } from "../utils/async-lock";
import { collectWatchedFiles, removeOrphanedTempFiles } from "../utils/fs-utils";
import { BUNDLE_VIRTUAL_PREFIX } from "../utils/utils";
import { ViteBundler } from "../bundlers";
import type { BaseBundler } from "../bundlers";
import { isCjsEntry } from "./build-config";
import { computeConfigHash } from "./config-hash";
import { compileExternalRegexFromInternal, flattenExternalPatterns } from "./externals";
import type { FuseFilterPattern } from "./externals";
import type { FusedPackageSubpaths } from "./FusedPackageSubpaths";
import type { ViteFuse } from "./ViteFuse";

/** Pre-resolved void promise shared across hot paths to avoid allocating new ones. @internal */
const RESOLVED: Promise<void> = Promise.resolve();

/** Internal state for a resolved, buildable package. */
export class FusedPackage implements FusePackageInfo {
  private _boundWatchChange: ((path: string) => void) | null = null;
  private _boundWatchUnlink: ((path: string) => void) | null = null;
  private _watcherEventHandler: ((event: unknown) => void) | null = null;
  private _needsInvalidation = false;
  private _resolvedEntryPoint: string | null = null;
  private _resolvedEntryPoints: string[] | null = null;

  /** Cached config hash. Computed once per lifecycle and reused across cache validations. */
  private _configHash: string | null = null;

  /** Lazily compiled external list: [internalRegex, ...externalPatterns]. */
  private _externalList: readonly RegExp[] | null = null;

  /** Logical name of the package (e.g. `"react"`, `"@scope/pkg"`). Matches the user's config. */
  public readonly name: string;

  /** Import specifiers that resolve to this bundle (includes the package name and any aliases). */
  public readonly specifiers: string[];

  /** The original package configuration supplied by the user. */
  public readonly config: FusePackageConfig;

  /**
   * Back-reference to the owning ViteFuse instance.
   * Gives the package access to the server, logger, and configuration
   * without passing them through every method call.
   */
  public readonly owner: ViteFuse;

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
    if (this._resolvedEntryPoints !== null) {
      return this._resolvedEntryPoints;
    }
    const root = this.owner.root;
    return (this._resolvedEntryPoints = this.entryPoints.map((ep) =>
      path.isAbsolute(ep) ? ep : path.resolve(root, ep)
    ));
  }

  /**
   * Absolute path to the output bundle file.
   * Used as the Rollup build output target and for disk I/O.
   * Set during {@link resolve} after the project root is known.
   */
  public outFile = "";

  /**
   * Whether the bundle output uses CommonJS format (`format: "cjs"`).
   *
   * Set during {@link resolve} based on the entry point file extension and
   * the nearest `package.json` `type` field.  When `true`, proxy modules
   * must also use CJS so that vitest's SSR runtime provides correct
   * module/exports/require interop.
   */
  public isCjsBundle = false;

  /**
   * Resolved path-preservation setting for this package.
   *
   * Controls whether `__dirname`, `__filename`, and `import.meta.*` path
   * intrinsics are replaced with their original source-file values in the
   * bundle transform.  Resolved during {@link resolve} from per-package >
   * global > default (`false`).  Disabled by default because the per-file
   * esbuild transform adds measurable overhead.
   */
  public preservePaths = false;

  /**
   * Whether this package uses persisted bundle mode (`true`) or in-memory
   * virtualize mode (`false`).
   *
   * Both modes run the same Vite build pipeline.  The difference is that
   * persisted bundles (`bundled = true`) may write `.fuse` cache files to
   * disk and support watch mode, while virtualised packages
   * (`bundled = false`) keep everything in-memory — no cache, no watcher.
   *
   * Both modes support {@link writeOutFiles} for writing `.mjs` output
   * to disk when needed by external tooling.
   *
   * Set during {@link resolve} from the resolved
   * {@link FusePackageConfig.mode | mode} option.
   */
  public bundled = true;

  /**
   * Module identifier used in Vite's `resolveId` / `load` pipeline.
   *
   * - When `writeOutFiles` is `false` (default), this is a virtual ID
   *   (`\0` + outFile) so vitest / vite-node serves the code via IPC
   *   instead of trying to read a file from disk.
   * - When `writeOutFiles` is `true`, this equals {@link outFile} so imports
   *   resolve to the real file on disk.
   */
  public moduleId = "";

  /**
   * Absolute path to the `.fuse` binary cache file, or `null` when caching
   * is disabled. Computed from {@link outFile} via {@link ViteFuse.resolveCacheDir}.
   */
  public cacheFile: string | null = null;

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
    const aliases = config.aliases ?? owner.options.aliases;
    this.specifiers = aliases?.length ? [...aliases] : [config.name];
  }

  /**
   * Per-package external list for bundler configuration.
   *
   * Returns `[internalRegex, ...sortedExternalPatterns]` where:
   * - `internalRegex` (index 0) matches bare specifiers as external UNLESS
   *   they are in the internal list (which auto-includes this package's
   *   name/aliases).  **Always first** — it handles the most imports so
   *   bundlers can short-circuit quickly.
   * - Remaining entries are force-external regexes from global and
   *   per-package {@link FusePackageConfig.external}, sorted by `.source`
   *   for deterministic order and stable config hashing.
   *
   * Lazily compiled on first access. Passed directly to bundlers:
   * - rollup/rolldown: `{ external: pkg.externalList }`
   * - esbuild: plugin iterates the list, tests each regex.
   */
  public get externalList(): readonly RegExp[] {
    if (this._externalList !== null) {
      return this._externalList;
    }

    // Merge self specifiers (name + aliases) with user internal config.
    const cfg = this.config;
    const userInternal = cfg.internal;
    let mergedInternal: FuseFilterPattern | null | undefined;

    const selfSpecifiers = this.specifiers;
    if (userInternal == null) {
      mergedInternal = selfSpecifiers;
    } else if (typeof userInternal === "string") {
      mergedInternal = [...selfSpecifiers, userInternal];
    } else if (userInternal instanceof RegExp) {
      mergedInternal = [...selfSpecifiers, userInternal];
    } else if (Array.isArray(userInternal)) {
      mergedInternal = [...selfSpecifiers, ...userInternal];
    } else {
      // Record<string, boolean>
      const entries: string[] = [];
      for (const [key, val] of Object.entries(userInternal)) {
        if (val) entries.push(key);
      }
      mergedInternal = [...selfSpecifiers, ...entries];
    }

    const list: RegExp[] = [compileExternalRegexFromInternal(mergedInternal)];

    // Merge global external patterns (ViteFuseOptions.external) first,
    // then per-package external patterns on top.  Both are flattened into
    // the same regex array with deduplication.
    const root = this.owner.root || undefined;
    const seen = new Set<string>();
    const globalExternal = this.owner.options.external;
    if (globalExternal != null) {
      flattenExternalPatterns(globalExternal, root, list, seen);
    }
    const external = cfg.external;
    if (external != null) {
      flattenExternalPatterns(external, root, list, seen);
    }

    // Sort external patterns (indices 1+) by source for deterministic order
    // and stable config hashing.  The internal regex at index 0 must stay
    // first — it matches the most imports (all bare specifiers minus internals)
    // so the bundler can short-circuit quickly.
    if (list.length > 2) {
      const tail = list.slice(1).sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
      for (let i = 0; i < tail.length; ++i) {
        list[i + 1] = tail[i];
      }
    }

    this._externalList = list;
    return list;
  }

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
    return (this._configHash ??= computeConfigHash(this));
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
      const resolved = resolvePackageEntry(this.owner.root, req, cfg.name);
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
          const resolved = resolvePackageEntry(this.owner.root, req, ep);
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
   *
   * Override to customise output file naming, cache path layout, or
   * subpath discovery logic.
   */
  public resolve(): void {
    const owner = this.owner;

    // Determine mode: per-package > global > default ("bundle").
    const mode = this.config.mode ?? owner.options.mode ?? "bundle";
    this.bundled = mode !== "virtualize";

    const outDir = owner.resolveOutDir();
    const safeName = this.name.replace(/[@/]/g, "_").replace(/^_+/, "");
    const outFile = path.join(outDir, `${safeName}.mjs`);
    this.outFile = outFile;

    // Determine bundle format: per-package > global > auto-detect.
    // Normalise aliases: "esm" → "es", "commonjs" → "cjs".
    const rawFormat = this.config.format ?? this.owner.options.format;
    const explicitFormat = rawFormat === "esm" ? "es" : rawFormat === "commonjs" ? "cjs" : rawFormat;

    // Lazy-load the nearest package.json: only read when auto-detecting format
    // or when subpath resolution needs it. The getter ensures we read at most once.
    let _nearestPkg: NearestPackageJson | null | undefined;
    const getNearestPkg = (): NearestPackageJson | null => {
      if (_nearestPkg === undefined) {
        _nearestPkg = readNearestPackageJson(this.resolvedEntryPoint);
      }
      return _nearestPkg;
    };

    if (explicitFormat === "cjs") {
      this.isCjsBundle = true;
    } else if (explicitFormat === "es") {
      this.isCjsBundle = false;
    } else {
      // Auto-detect: reads the nearest package.json to check "type" field.
      const nearestPkg = getNearestPkg();
      this.isCjsBundle = isCjsEntry(this.resolvedEntryPoint, nearestPkg?.json?.type as string | undefined);
    }

    // Resolve writeOutFiles: per-package > global > default (false).
    const writeOutFiles = this.config.writeOutFiles ?? owner.options.writeOutFiles ?? false;
    this.moduleId = writeOutFiles ? outFile : `${BUNDLE_VIRTUAL_PREFIX}${this.name}`;

    // Resolve preservePaths: per-package > global > default.
    // Virtualized (non-bundled) packages default to true; bundle mode defaults to false.
    this.preservePaths = this.config.preservePaths ?? owner.options.preservePaths ?? !this.bundled;

    // Virtualized packages never use the disk cache.
    const cache = this.bundled ? owner.cache : null;
    this.cacheFile = cache ? path.join(owner.resolveCacheDir(), `${safeName}.mjs.fuse`) : null;
    try {
      resolveSubpathsCore(this, getNearestPkg());
    } catch (err) {
      this.emit(new eventTypes.SubpathDiscoveryFailedEvent(this.owner, this, err));
      this.subpathInfo = null;
    }
  }

  /**
   * Computes the resolved ID for an import of this package.
   *
   * - Bare imports of ESM packages with subpath exports → virtual proxy ID (`\0vite-fuse:specifier`).
   * - Imports with query/hash suffix → outFile path with suffix.
   * - CJS packages without subpath map → outFile path directly.
   *
   * Override (via subclassing through {@link ViteFuse.createFusedPackage})
   * to customise specifier resolution, e.g. to add custom query handling
   * or rewrite import paths.
   */
  public resolveId(source: string, clean: string): string {
    if (source.length === clean.length) {
      const si = this.subpathInfo;
      if (si) {
        const subpath = si.subpathMap.get(clean);
        if (subpath) {
          return subpath.virtualId;
        }
        // Unknown subpath: fall back to main entry proxy.
        const first = si.subpaths[0];
        if (first) {
          return first.virtualId;
        }
      }
      return this.moduleId;
    }
    return this.moduleId + source.slice(clean.length);
  }

  /**
   * Returns the proxy module code for a subpath import specifier, or `null` if not found.
   * Results are cached in {@link subpathInfo}.proxyCache for the lifetime of the build.
   *
   * Override (via subclassing through {@link ViteFuse.createFusedPackage})
   * to customise proxy module content — e.g. to inject wrappers, add
   * instrumentation, or transform re-export patterns.
   */
  public loadSubpathProxy(specifier: string): LoadBundleResult | null {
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
    const code = generateSubpathProxyCode(this.moduleId, subpath, subpath === si.subpaths[0], this.isCjsBundle);
    const result: LoadBundleResult = { code, map: null };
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
   */
  private markBuilt(): void {
    this.built = true;
    this.buildPromise = null;
    this.flushInvalidation();
  }

  /**
   * Marks a build as failed, allowing a retry on next access.
   * Clears the in-flight {@link buildPromise} and flushes deferred invalidation.
   */
  private markBuildFailed(): void {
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
   * @internal Called by {@link ViteBundler} during watch-mode builds.
   */
  public setupWatcher(watcher: Rollup.RollupWatcher): void {
    this.watcher = watcher;
    this.watchedFiles = collectWatchedFiles(this.resolvedEntryPoints);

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
    // Preserve bundleResult so consumers can still read the output after
    // dispose (e.g. Vite's closeBundle fires dispose before tests inspect
    // the result). Reset only the build-promise and transient state.
    this.built = false;
    this.buildPromise = null;
    this.buildTime = 0;
    this._configHash = null;
    this._resolvedEntryPoint = null;
    this._resolvedEntryPoints = null;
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
   * Ensures this package is built exactly once. Concurrent callers share the same promise.
   * Handles cycles: if package A triggers a build that imports package B, and B
   * also imports A, the second call returns the in-flight promise.
   * Returns immediately (pre-resolved) when the package is already built.
   */
  public ensureBuilt(): Promise<void> {
    if (this.built) {
      return RESOLVED;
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
   * When the build writes to disk — caching, `writeOutFiles`, or watch mode —
   * builds are serialised via {@link runWithLock} so that concurrent ViteFuse
   * instances in the same process share the same outFile safely.
   *
   * When caching is disabled, `writeOutFiles` is `false`, and watch is off,
   * the build runs without serialisation and `build.write` is set to `false`
   * so no disk I/O occurs — the output is captured in-memory via a
   * `generateBundle` plugin hook.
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

    // Non-bundled (virtualized) packages: never watch, never cache — pure in-memory build.
    const useWatch = this.bundled && (this.config.watch ?? owner.options.watch) === true && owner.watchMode;
    const cache = this.bundled ? (!useWatch ? owner.cache : null) : null;
    const outFile = this.outFile;

    // Fast path: cache is already valid (no lock needed).
    if (cache && (await this.tryLoadFromCache(options, cache))) {
      return;
    }

    // Lock whenever the build writes to disk: cache, writeOutFiles, or
    // watch mode (Rollup watcher always writes). The only lock-free path
    // is a pure in-memory build with no disk interaction.
    const writeOutFiles = this.config.writeOutFiles ?? owner.options.writeOutFiles ?? false;
    const needsLock = cache != null || writeOutFiles || useWatch;
    if (needsLock) {
      await runWithLock(outFile, async () => {
        // Re-check cache after acquiring lock — a prior build may have
        // produced valid output while we were waiting.
        if (cache && (await this.tryLoadFromCache(options, cache))) {
          return;
        }
        await this.executeBuild(options, useWatch, cache);
      });
    } else {
      // No serialisation needed: pure in-memory build.
      await this.executeBuild(options, useWatch, null);
    }
  }

  /**
   * Validates the cache and, on hit, restores the bundle and subpath
   * metadata from the returned {@link FuseFileContents}.
   * Returns `true` if a valid cached build was loaded, `false` otherwise.
   */
  protected async tryLoadFromCache(options: BuildPackageOptions, cache: FuseCache): Promise<boolean> {
    if (this.bundleResult !== null) {
      return true; // already in memory
    }
    const result = await cache.tryLoad(this, options);
    if (!result) {
      return false;
    }
    this.applyCacheResult(result);
    this.emit(new eventTypes.BundleLoadedEvent(this.owner, this, true, 0, result.moduleCount, result.bundleSize));
    return true;
  }

  /**
   * Applies a cache load result to this package.
   * Sets {@link bundleResult} and restores subpath export metadata.
   * Override to add custom post-load processing.
   */
  protected applyCacheResult(result: FuseFileContents): void {
    const { loadResult, metadata, bundleSize, moduleCount } = result;
    this.bundleResult = { loadResult, bundleSize, moduleCount };
    try {
      loadSubpathMetadata(this, metadata);
    } catch (err) {
      this.emit(new eventTypes.CacheLoadFailedEvent(this.owner, this, err));
    }
  }

  /**
   * Executes the actual Vite build. All non-watch builds use `write: false` so
   * output is captured in-memory via the `generateBundle` plugin. When caching
   * is enabled, the bundle is written as a single binary `.fuse` file.
   *
   * The bundler engine is resolved from per-package > global > default
   * (`"vite"`).  When watch mode is active, non-watch-capable bundlers
   * (currently only esbuild) fall back to the Vite bundler automatically.
   */
  protected async executeBuild(
    options: BuildPackageOptions,
    useWatch: boolean,
    cache: FuseCache | null
  ): Promise<void> {
    const owner = this.owner;

    if (cache) {
      const cacheFile = this.cacheFile;
      if (cacheFile) {
        await removeOrphanedTempFiles(path.dirname(cacheFile));
      }
    }

    const startCb = owner.onBuildStart;
    if (startCb) {
      await startCb.call(owner, this);
    }

    // Resolve bundler: per-package > global > default ("vite").
    const bundlerName = this.config.bundler ?? owner.options.bundler ?? "vite";
    let bundler: BaseBundler = owner.resolveBundler(bundlerName);

    // Non-watch-capable bundlers fall back to Vite for watch mode.
    if (useWatch && !bundler.supportsWatch) {
      bundler = owner.resolveBundler("vite");
    }

    await bundler.execute(this, options, cache, useWatch);

    const endCb = owner.onBuildEnd;
    if (endCb) {
      await endCb.call(owner, this);
    }
  }

  /**
   * Resets build-related state so the package appears unbuilt.
   * Called by {@link forceRebuild}.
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

  /** Handles Rollup watcher events during watch mode. */
  private handleWatcherEvent(rawEvent: unknown): void {
    const event = rawEvent as { code: string; error?: Error };
    const owner = this.owner;
    if (event.code === "END") {
      // bundleResult is already populated by the generateBundle plugin — no need to clear it.
      if (this.subpathInfo) {
        this.subpathInfo.proxyCache.clear();
      }
      this.watchedFiles = collectWatchedFiles(this.resolvedEntryPoints);
      const srv = owner.devServer;
      if (srv) {
        this.registerWatchers(srv);
      }
      this.emit(new eventTypes.WatchRebuildEvent(owner, this));
    } else if (event.code === "ERROR" && event.error) {
      this.emit(new eventTypes.WatchRebuildFailedEvent(owner, this, event.error));
    }
  }

  /** Immediately invalidates this module in the server module graph. */
  private doInvalidate(): void {
    const moduleGraph = this.owner.devServer?.moduleGraph;
    if (moduleGraph) {
      const mod = moduleGraph.getModuleById(this.moduleId);
      if (mod) {
        moduleGraph.invalidateModule(mod);
      }
    }
  }
}
