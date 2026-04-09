/**
 * A single fused-bundle definition, backed by Rolldown.
 *
 * Users construct `FusedPackage` instances directly and pass them to
 * {@link ViteFuse} via `new ViteFuse({ bundles: [...] })`. The instance
 * is bound to its owning {@link ViteFuse} by {@link attach} during
 * `init()`; until that call the `owner` field is `null` and most methods
 * must not be invoked.
 */

import fs from "node:fs";
import path from "node:path";
import type { Rollup } from "vite";
import type { CacheSubpathExportEntry } from "../cache/cache-helpers";
import type { FuseFileContents } from "../cache/FuseCache";
import { resolvePackageEntry } from "../resolve/package-resolver";
import type { NearestPackageJson } from "../resolve/subpath-exports";
import { generateSubpathProxyCode, readNearestPackageJson } from "../resolve/subpath-exports";
import { resolveSubpathsCore } from "../resolve/subpath-resolution";
import type { FusedBundleData, FusedPackageOptions, FusePackageInfo, LoadBundleResult } from "../types";
import { formatBytes } from "../utils/format";
import { collectWatchedFiles } from "../utils/fs-utils";
import { BUNDLE_VIRTUAL_PREFIX, errorMessage } from "../utils/utils";
import { isCjsEntry, processChunks } from "./build-helpers";
import { computeConfigHash } from "./config-hash";
import type { FuseFilterPattern } from "./externals";
import { compileExternalRegexFromInternal, flattenExternalPatterns } from "./externals";
import type { FusedPackageSubpaths } from "./FusedPackageSubpaths";
import { buildIntrinsicsBanner, buildIntrinsicsRuntime, INTRINSICS_DEFINE, INTRINSICS_RUNTIME_ID } from "./intrinsics";
import type { ViteFuse } from "./ViteFuse";

/** Pre-resolved void promise shared across hot paths to avoid allocating new ones. @internal */
const RESOLVED: Promise<void> = Promise.resolve();

/** Default resolve extensions for rolldown. */
const DEFAULT_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".cts", ".cjs"];

/** Default resolve main fields for rolldown. */
const DEFAULT_MAIN_FIELDS = ["module", "main"];

/** Virtual module id used when multiple entry points are merged into one bundle. */
const MULTI_ENTRY_ID = "virtual:vite-fuse:rolldown-multi-entry";
/** Pre-compiled exact-match regex for {@link MULTI_ENTRY_ID}, used as a hook filter. */
const MULTI_ENTRY_ID_RE = /^virtual:vite-fuse:rolldown-multi-entry$/;

// ---------------------------------------------------------------------------
// Lazy rolldown import (static, shared across all instances)
// ---------------------------------------------------------------------------

let _rolldown: typeof import("rolldown") | null = null;

async function getRolldown(): Promise<typeof import("rolldown")> {
  if (_rolldown) {
    return _rolldown;
  }
  try {
    _rolldown = await import("rolldown");
  } catch {
    throw new Error(
      'vite-plugin-fuse: FusedPackage requires the "rolldown" package. ' + "Install it with: npm install -D rolldown"
    );
  }
  return _rolldown;
}

// ---------------------------------------------------------------------------
// Rolldown plugins
// ---------------------------------------------------------------------------

/**
 * Plugin that preserves per-file path intrinsics (`__dirname`,
 * `__filename`, `import.meta.*`).
 *
 * Works in tandem with {@link mergeIntrinsicsDefine}: Rolldown's
 * `transform.define` pass AST-aware replaces the intrinsics with
 * placeholder identifiers (`__vf_dirname`, `__vf_filename`, etc.), and
 * this `load` hook prepends a single-line banner per file that shadows
 * those placeholders with the file's actual on-disk values.
 *
 * The banner is a single line with no newlines, so all source line
 * numbers for lines 2+ are preserved literally. We still emit a proper
 * sourcemap via `RolldownMagicString` so that line 1 maps back to
 * column 0 of the original line 1, and so the minifier's sourcemap
 * chain stays correct end-to-end.
 */
function buildIntrinsicsPlugin(
  rd: typeof import("rolldown"),
  platform: "node" | "browser",
  isCjsOutput: boolean
): Rollup.Plugin {
  const MagicString = rd.RolldownMagicString;
  // The runtime virtual module is emitted once per bundle, so it must
  // match the bundle's output format: ESM output gets an ESM runtime
  // (with `import` and host-meta forwarding via `import.meta`), CJS
  // output gets a CJS runtime (with `require` and plain-object instances
  // because CJS has no `import.meta` analogue).
  const runtimeSource = buildIntrinsicsRuntime({ isCjsOutput, platform });
  return {
    name: "vf-intrinsics",
    // The per-file banner imports from the runtime's virtual id —
    // intercept it so the runtime source is emitted once per bundle
    // (Rolldown dedupes the single import across every file that uses it).
    resolveId(id: string) {
      if (id === INTRINSICS_RUNTIME_ID) {
        return id;
      }
      return null;
    },
    async load(id: string) {
      // 1. Serve the runtime virtual module.
      if (id === INTRINSICS_RUNTIME_ID) {
        return { code: runtimeSource, map: null };
      }
      // 2. Skip every other virtual / null-byte id — they are owned by
      //    other plugins and must not be read from disk.
      if (id.startsWith("virtual:") || id.charCodeAt(0) === 0) {
        return null;
      }
      // 3. On-disk file: read it and prepend the banner when it
      //    references any path intrinsic.
      let code: string;
      try {
        code = await fs.promises.readFile(id, "utf8");
      } catch {
        return null;
      }
      // Decide banner flavor: .cjs/.cts are always CJS, .mjs/.mts are
      // always ESM, and ambiguous .js/.ts inherit the enclosing package's
      // module type. This avoids a per-file package.json walk on every
      // transform, at the cost of being wrong in the (rare) case of a
      // nested package with a different type.
      const isCjs = isCjsEntry(id, isCjsOutput ? "commonjs" : "module");
      const banner = buildIntrinsicsBanner(code, id, isCjs);
      if (banner === null) {
        return null;
      }
      const ms = new MagicString(code);
      ms.prepend(banner);
      const rawMap = ms.generateMap({ source: id, includeContent: true, hires: true });
      // Convert to a plain object — rolldown's returned map uses getter-only
      // accessors that later mutation steps (minifier chain) cannot assign to.
      return {
        code: ms.toString(),
        map: {
          version: rawMap.version,
          file: rawMap.file,
          sources: [...rawMap.sources],
          sourcesContent: rawMap.sourcesContent ? [...rawMap.sourcesContent] : undefined,
          names: [...rawMap.names],
          mappings: rawMap.mappings,
        } as Rollup.SourceMapInput,
      };
    },
  } as Rollup.Plugin;
}

/** Detects conflicting named exports across multi-entry points. */
function buildConflictingExportsPlugin(pkg: FusedPackage): Rollup.Plugin {
  return {
    name: "vf-conflicting-exports",
    buildEnd(this: Rollup.PluginContext, error?: Error) {
      if (error) {
        return;
      }
      const entries = pkg.entryPoints;
      if (entries.length <= 1) {
        return;
      }
      const exportSources = new Map<string, string>();
      for (const entry of entries) {
        const info = this.getModuleInfo(entry);
        if (!info?.exports) {
          continue;
        }
        for (const exp of info.exports) {
          if (exp === "default") {
            continue;
          }
          const existing = exportSources.get(exp);
          if (existing !== undefined) {
            pkg.onConflictingExport(exp, existing, entry);
          } else {
            exportSources.set(exp, entry);
          }
        }
      }
    },
  };
}

/**
 * Collects export names for the main entry point (subpath 0) from the
 * module graph in the `buildEnd` hook.
 */
function buildMainExportsPlugin(pkg: FusedPackage): Rollup.Plugin {
  return {
    name: "vf-main-exports",
    buildEnd(this: Rollup.PluginContext, error?: Error) {
      if (error) {
        return;
      }
      const si = pkg.subpathInfo;
      if (!si || si.subpaths.length === 0) {
        return;
      }
      const mainEntry = si.subpaths[0];
      if (mainEntry) {
        try {
          const info = this.getModuleInfo(mainEntry.entryPoint);
          if (info) {
            const exportNames = info.exports ? info.exports.slice() : [];
            mainEntry.exportNames = exportNames;
            mainEntry.hasDefaultExport =
              ((info as { hasDefaultExport?: boolean }).hasDefaultExport ?? false) || exportNames.includes("default");
          }
        } catch {
          // Ignore — export metadata is best-effort
        }
      }
    },
  };
}

/** Virtual module plugin that merges multiple entry points via `export * from`. */
function buildMultiEntryPlugin(entries: readonly string[]): Rollup.Plugin {
  return {
    name: "vf-multi-entry",
    resolveId: {
      filter: { id: MULTI_ENTRY_ID_RE },
      handler(source: string) {
        return source;
      },
    },
    load: {
      filter: { id: MULTI_ENTRY_ID_RE },
      handler() {
        return entries.map((e) => `export * from ${JSON.stringify(e)};`).join("\n");
      },
    },
  } as Rollup.Plugin;
}

// ---------------------------------------------------------------------------
// FusedPackage
// ---------------------------------------------------------------------------

/**
 * A single fused-bundle definition, backed by Rolldown.
 *
 * Construct instances directly and pass them to {@link ViteFuse}:
 *
 * ```ts
 * new ViteFuse({
 *   bundles: [
 *     new FusedPackage({ name: "react" }),
 *     new FusedPackage({ name: "lodash-es", platform: "browser" }),
 *   ],
 * });
 * ```
 *
 * Each instance is fully self-contained — nothing is inherited from the
 * host Vite config. Options live on {@link options} and are hashed into
 * the cache key so changes invalidate the disk cache automatically.
 */
export class FusedPackage implements FusePackageInfo {
  private _boundWatchChange: ((path: string) => void) | null = null;
  private _boundWatchUnlink: ((path: string) => void) | null = null;
  private _watcherEventHandler: ((event: unknown) => void) | null = null;
  private _needsInvalidation = false;

  /** Cached config hash. Computed once per lifecycle and reused across cache validations. */
  private _configHash: string | null = null;

  /** Lazily compiled external list: [internalRegex, ...externalPatterns]. */
  private _externalList: readonly RegExp[] | null = null;

  /** Logical name of the package (e.g. `"react"`, `"@scope/pkg"`). */
  public readonly name: string;

  /** Import specifiers that resolve to this bundle (includes the package name and any aliases). */
  public readonly specifiers: string[];

  /** The per-bundle options supplied by the user. */
  public readonly options: FusedPackageOptions;

  /**
   * Back-reference to the owning ViteFuse instance.  `null` until
   * {@link attach} is called from {@link ViteFuse.init}.
   */
  public owner: ViteFuse | null = null;

  /**
   * Primary entry point path. When multiple entries are configured this is
   * the first element of {@link entryPoints}.
   */
  public entryPoint: string;

  /**
   * All entry point paths. When a single entry point is configured, this
   * is a one-element array identical to {@link entryPoint}.
   */
  public entryPoints: string[];

  /** Absolute path of the primary entry point — populated during {@link attach}. */
  public resolvedEntryPoint: string = "";

  /** Absolute paths of every entry point — populated during {@link attach}. */
  public resolvedEntryPoints: string[] = [];

  /**
   * Absolute path to the output bundle file.
   * Set during {@link attach}.
   */
  public outFile = "";

  /**
   * Whether the bundle output uses CommonJS format.
   * Resolved during {@link attach}.
   */
  public isCjsBundle = false;

  /**
   * Resolved path-preservation setting for this bundle.
   */
  public preservePaths = false;

  /**
   * Whether this bundle uses persisted mode (`true`) or in-memory
   * virtualize mode (`false`).
   */
  public bundled = true;

  /**
   * Module identifier used in the `resolveId` / `load` pipeline.
   *
   * - When `writeOutFiles` is `false`, this is a virtual ID.
   * - When `writeOutFiles` is `true`, this equals {@link outFile}.
   */
  public moduleId = "";

  /**
   * Absolute path to the `.fsh` binary cache file, or `null` when caching
   * is disabled.
   */
  public cacheFile: string | null = null;

  /**
   * Cached bundle result: code, sourcemap, size, and module count.
   * Set after a successful build or cache-hit disk read; cleared on rebuild/dispose.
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

  /**
   * When `true`, every default logging method on this package is a no-op.
   * Override individual methods (e.g. {@link onBundleLoaded},
   * {@link onBuildFailed}) in a subclass to customise behaviour; flip this
   * flag to silence the default console output (used by tests).
   */
  public silent: boolean;

  public constructor(options: FusedPackageOptions) {
    this.options = options;
    this.name = options.name;
    const ep = options.entryPoint;
    if (Array.isArray(ep)) {
      this.entryPoint = ep[0] ?? options.name;
      this.entryPoints = ep.length > 0 ? [...ep] : [options.name];
    } else {
      this.entryPoint = ep ?? options.name;
      this.entryPoints = [this.entryPoint];
    }
    // Aliases are per-bundle only — no global aliases anywhere.
    this.specifiers = options.aliases?.length ? [...options.aliases] : [options.name];
    this.silent = options.silent ?? false;
  }

  /**
   * Per-package external list for bundler configuration.
   *
   * Returns `[internalRegex, ...sortedExternalPatterns]`.
   */
  public get externalList(): readonly RegExp[] {
    if (this._externalList !== null) {
      return this._externalList;
    }

    const opts = this.options;
    const userInternal = opts.internal;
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
        if (val) {
          entries.push(key);
        }
      }
      mergedInternal = [...selfSpecifiers, ...entries];
    }

    const list: RegExp[] = [compileExternalRegexFromInternal(mergedInternal)];

    // Only per-bundle external patterns are consulted — there is no global
    // `external` on ViteFuse any more.
    const root = this.owner?.root || undefined;
    const seen = new Set<string>();
    const external = opts.external;
    if (external != null) {
      flattenExternalPatterns(external, root, list, seen);
    }

    if (list.length > 2) {
      const tail = list.slice(1).sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
      for (let i = 0; i < tail.length; ++i) {
        list[i + 1] = tail[i];
      }
    }

    this._externalList = list;
    return list;
  }

  // ── Overridable logging hooks ────────────────────────────────────────
  // Each method has a default implementation that writes to the console
  // prefixed with `[fuse]`. Subclasses override to customise behaviour;
  // set `silent = true` to suppress every default method at once.

  /** Called after a one-shot or watch build succeeds. */
  public onBundleLoaded(
    fromCache: boolean,
    buildTimeMs: number,
    moduleCount: number,
    bundleSize: number,
    watching: boolean
  ): void {
    if (this.silent) {
      return;
    }
    const verb = fromCache ? "Loaded" : "Built";
    const timing = fromCache ? "from cache" : `in ${buildTimeMs.toFixed(0)}ms`;
    const suffix = watching ? " (watching)" : "";
    console.log(`[fuse] ${verb} ${this.name} ${timing} — ${moduleCount} modules, ${formatBytes(bundleSize)}${suffix}`);
  }

  /** Called when the rolldown build throws. */
  public onBuildFailed(error: Error): void {
    if (this.silent) {
      return;
    }
    console.error(`[fuse] Build failed for ${this.name}: ${error.message}`);
  }

  /** Called when the entry point cannot be resolved. */
  public onResolveFailed(): void {
    if (this.silent) {
      return;
    }
    console.warn(`[fuse] Could not resolve "${this.name}". Provide an explicit "entryPoint". Skipping.`);
  }

  /** Called once an incremental watch rebuild completes successfully. */
  public onWatchRebuild(): void {
    if (this.silent) {
      return;
    }
    console.log(`[fuse] Rebuilt ${this.name}`);
  }

  /** Called when an incremental watch rebuild fails. */
  public onWatchRebuildFailed(error: Error): void {
    if (this.silent) {
      return;
    }
    console.error(`[fuse] Watch rebuild failed for ${this.name}: ${error.message}`);
  }

  /** Called when subpath discovery fails for this package. */
  public onSubpathDiscoveryFailed(error: unknown): void {
    if (this.silent) {
      return;
    }
    console.warn(
      `[fuse] Subpath export discovery failed for ${this.name}: ${errorMessage(error)}. Subpath bundling disabled for this package.`
    );
  }

  /** Called when a subpath module's exports cannot be preloaded during the build. */
  public onSubpathPreloadFailed(specifier: string, error: unknown): void {
    if (this.silent) {
      return;
    }
    console.warn(
      `[fuse] Failed to preload exports for subpath ${specifier}: ${errorMessage(error)}. Using namespace destructuring fallback.`
    );
  }

  /** Called when export metadata cannot be collected for a module. */
  public onExportMetadataFailed(moduleId: string, error: unknown): void {
    if (this.silent) {
      return;
    }
    console.warn(`[fuse] Failed to collect export metadata for module ${moduleId}: ${errorMessage(error)}`);
  }

  /** Called when a `package.json` `exports` field entry cannot be parsed. */
  public onExportsFieldParseFailed(entryKey: string, error: unknown): void {
    if (this.silent) {
      return;
    }
    console.warn(`[fuse] Failed to parse exports field entry "${entryKey}" for ${this.name}: ${errorMessage(error)}`);
  }

  /** Called when multiple entry points export the same name. */
  public onConflictingExport(exportName: string, source1: string, source2: string): void {
    if (this.silent) {
      return;
    }
    console.error(
      `[fuse] Conflicting export "${exportName}" in ${this.name}: defined in both "${source1}" and "${source2}". The first definition wins.`
    );
  }

  /** Called when cache metadata cannot be written. */
  public onCacheWriteFailed(filePath: string, error: unknown): void {
    if (this.silent) {
      return;
    }
    console.warn(`[fuse] Failed to write cache metadata for ${this.name} to ${filePath}: ${errorMessage(error)}`);
  }

  /** Called when cached subpath metadata cannot be loaded. */
  public onCacheLoadFailed(error: unknown): void {
    if (this.silent) {
      return;
    }
    console.warn(`[fuse] Failed to load cached subpath metadata for ${this.name}: ${errorMessage(error)}`);
  }

  /** Called when a user-provided callback (`onBuildError`) throws. */
  public onCallbackError(callbackName: string, error: unknown): void {
    if (this.silent) {
      return;
    }
    console.warn(`[fuse] ${callbackName} callback threw for ${this.name}: ${errorMessage(error)}`);
  }

  /**
   * Returns the config hash, computing and caching it on first access.
   */
  public resolveConfigHash(): string {
    return (this._configHash ??= computeConfigHash(this));
  }

  /**
   * Resolves entry points using Node's `require.resolve`.
   * Must be called before {@link attach}.
   * @returns `true` if resolution succeeded, `false` if the bundle should be skipped.
   */
  public resolveEntryPoints(req: NodeJS.Require, root: string): boolean {
    const opts = this.options;
    if (!opts.entryPoint) {
      const resolved = resolvePackageEntry(root, req, opts.name);
      if (!resolved) {
        this.onResolveFailed();
        return false;
      }
      this.entryPoint = resolved;
      this.entryPoints = [resolved];
    } else if (Array.isArray(opts.entryPoint)) {
      const entries: string[] = [];
      for (let j = 0, elen = opts.entryPoint.length; j < elen; ++j) {
        const ep = opts.entryPoint[j];
        if (path.isAbsolute(ep)) {
          entries.push(ep);
        } else {
          const resolved = resolvePackageEntry(root, req, ep);
          if (!resolved) {
            this.onResolveFailed();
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
   * Binds this bundle to its owning {@link ViteFuse}.  Must be called
   * exactly once, after {@link resolveEntryPoints} has returned `true`.
   *
   * Computes `outFile`, `cacheFile`, `isCjsBundle`, `moduleId`,
   * `preservePaths`, `bundled`, resolves subpath info, and attaches the
   * owner back-reference.
   */
  public attach(owner: ViteFuse): void {
    this.owner = owner;

    // Resolve absolute entry point paths against the owner's root.
    const root = owner.root;
    this.resolvedEntryPoint = path.isAbsolute(this.entryPoint) ? this.entryPoint : path.resolve(root, this.entryPoint);
    this.resolvedEntryPoints = this.entryPoints.map((ep) => (path.isAbsolute(ep) ? ep : path.resolve(root, ep)));

    // Per-bundle mode (no global default any more).
    const mode = this.options.mode ?? "bundle";
    this.bundled = mode !== "virtualize";

    const outDir = owner.resolveOutDir();
    const safeName = this.name.replace(/[@/]/g, "_").replace(/^_+/, "");
    const outFile = path.join(outDir, `${safeName}.mjs`);
    this.outFile = outFile;

    // Determine bundle format from per-bundle options only.
    // Normalise aliases: "esm" -> "es", "commonjs" -> "cjs".
    const rawFormat = this.options.format;
    const explicitFormat = rawFormat === "esm" ? "es" : rawFormat === "commonjs" ? "cjs" : rawFormat;

    // Lazy-load the nearest package.json: read only when auto-detecting format
    // or when subpath resolution needs it.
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
      const nearestPkg = getNearestPkg();
      this.isCjsBundle = isCjsEntry(this.resolvedEntryPoint, nearestPkg?.json?.type as string | undefined);
    }

    // writeOutFiles and preservePaths are per-bundle only.
    const writeOutFiles = this.options.writeOutFiles ?? false;
    this.moduleId = writeOutFiles ? outFile : `${BUNDLE_VIRTUAL_PREFIX}${this.name}`;

    // Default preservePaths: false in bundle mode, true in virtualize mode.
    this.preservePaths = this.options.preservePaths ?? !this.bundled;

    // Virtualized packages never use the disk cache.
    const cache = this.bundled ? owner.cache : null;
    this.cacheFile = cache ? path.join(owner.resolveCacheDir(), `${safeName}.mjs.fuse`) : null;

    try {
      resolveSubpathsCore(this, getNearestPkg());
    } catch (err) {
      this.onSubpathDiscoveryFailed(err);
      this.subpathInfo = null;
    }
  }

  /**
   * Computes the resolved ID for an import of this package.
   */
  public resolveId(source: string, clean: string): string {
    if (source.length === clean.length) {
      const si = this.subpathInfo;
      if (si) {
        const subpath = si.subpathMap.get(clean);
        if (subpath) {
          return subpath.virtualId;
        }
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

  /** Marks this package as successfully built. */
  private markBuilt(): void {
    this.built = true;
    this.buildPromise = null;
    this.flushInvalidation();
  }

  /** Marks a build as failed, allowing a retry on next access. */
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
    const devWatcher = this.owner?.devServer?.watcher;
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
   * Called from {@link buildBundle} after starting a watcher.
   */
  public setupWatcher(watcher: Rollup.RollupWatcher): void {
    this.watcher = watcher;
    this.watchedFiles = collectWatchedFiles(this.resolvedEntryPoints);

    const server = this.owner?.devServer;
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
    // Preserve bundleResult so consumers can still read the output after dispose.
    this.built = false;
    this.buildPromise = null;
    this.buildTime = 0;
    this._configHash = null;
    this.watchedFiles = null;
  }

  /**
   * Forces a full rebuild on next access.
   */
  public forceRebuild(): void {
    this.resetBuildState();
    this.invalidate();
  }

  /**
   * Ensures this package is built exactly once. Concurrent callers share the same promise.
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
          this.onBuildFailed(error);
          if (owner) {
            try {
              const cb = owner.onBuildError;
              if (cb) {
                await cb.call(owner, this, error);
              }
            } catch (callbackErr) {
              this.onCallbackError("onBuildError", callbackErr);
            }
          }
          throw err;
        }
      );
      this.buildPromise = promise;
    }
    return promise;
  }

  /**
   * Builds this package. On a cache hit the cached payload is restored;
   * on a cache miss {@link buildBundle} runs the rolldown pipeline.
   *
   * Centralises the `onBuildStart` / `onBuildEnd` bookkeeping and emits a
   * single `BundleLoadedEvent` for the one-shot path. The watch-mode path
   * emits its own `BundleLoadedEvent` from {@link buildBundle}.
   */
  protected async buildPackage(): Promise<void> {
    const owner = this.owner;
    if (!owner) {
      throw new Error(`FusedPackage "${this.name}" was built before attach() was called.`);
    }

    // Non-bundled (virtualized) packages: never watch, never cache — pure in-memory build.
    const useWatch = this.bundled && this.options.watch === true && owner.watchMode;
    const cache = this.bundled ? (!useWatch ? owner.cache : null) : null;

    if (cache) {
      const result = await cache.run(this, owner.root, () => this.runBuild(useWatch));
      if (result) {
        // Cache hit: restore bundle and subpath metadata from cached payload.
        this.applyCacheResult(result);
        this.onBundleLoaded(true, 0, result.moduleCount, result.bundleSize, false);
      }
      return;
    }

    await this.runBuild(useWatch);
  }

  /**
   * Runs {@link buildBundle} with timing, callbacks, and the one-shot
   * `BundleLoadedEvent`. Returns the collected input-file list for cache
   * hashing.
   */
  private async runBuild(useWatch: boolean): Promise<string[] | null> {
    const owner = this.owner as ViteFuse;

    const startCb = owner.onBuildStart;
    if (startCb) {
      await startCb.call(owner, this);
    }

    const t0 = performance.now();
    const inputFiles = await this.buildBundle(useWatch);
    this.buildTime = performance.now() - t0;

    // Watch mode notifies its own onBundleLoaded (with watching=true) from
    // inside buildBundle(). For one-shot builds we notify here, once
    // bundleResult is populated.
    if (!useWatch) {
      const br = this.bundleResult;
      this.onBundleLoaded(false, this.buildTime, br?.moduleCount ?? 0, br?.bundleSize ?? 0, false);
    }

    if (owner.onBuildEnd) {
      await owner.onBuildEnd(this, inputFiles);
    }

    return inputFiles;
  }

  /**
   * Runs the rolldown bundler (one-shot or watch mode).
   *
   * Populates `this.bundleResult` before returning, and returns the list
   * of absolute input file paths used by the build (or `null` when
   * caching is disabled).
   */
  protected async buildBundle(useWatch: boolean): Promise<string[] | null> {
    const rd = await getRolldown();
    const owner = this.owner as ViteFuse;
    const writeOutFiles = this.options.writeOutFiles ?? false;

    const { inputOptions, outputOptions } = this.buildRolldownOptions(writeOutFiles, rd);

    if (!useWatch) {
      // One-shot build via rd.build().
      const result = await rd.build({
        ...inputOptions,
        write: writeOutFiles,
        output: outputOptions,
      });
      const processed = processChunks(
        result.output as unknown as (Rollup.OutputChunk | Rollup.OutputAsset)[],
        owner.cacheEnabled
      );
      if (processed.loadResult) {
        this.bundleResult = {
          loadResult: processed.loadResult,
          bundleSize: processed.bundleSize,
          moduleCount: processed.moduleCount,
        };
      }
      return processed.inputFiles ?? null;
    }

    // Watch mode: rd.watch() follows the Rollup watcher event pattern.
    const capturedInputFiles: { value: string[] | null } = { value: null };
    const existingPlugins = (inputOptions.plugins as Rollup.Plugin[] | undefined) ?? [];
    inputOptions.plugins = [
      ...existingPlugins,
      {
        name: "vf-watch-capture",
        generateBundle: (_: unknown, bundle: Record<string, Rollup.OutputChunk | Rollup.OutputAsset>) => {
          const result = processChunks(
            Object.values(bundle) as (Rollup.OutputChunk | Rollup.OutputAsset)[],
            owner.cacheEnabled
          );
          if (result.loadResult) {
            this.bundleResult = {
              loadResult: result.loadResult,
              bundleSize: result.bundleSize,
              moduleCount: result.moduleCount,
            };
            capturedInputFiles.value = result.inputFiles;
          }
        },
      } as Rollup.Plugin,
    ];

    const watcher = rd.watch({ ...inputOptions, output: outputOptions });

    // Wait for the first build to complete before returning
    await new Promise<void>((resolve, reject) => {
      const onEvent = (event: { code: string; error?: Error }): void => {
        if (event.code === "END") {
          watcher.off("event", onEvent);
          resolve();
        } else if (event.code === "ERROR" && event.error) {
          watcher.off("event", onEvent);
          reject(event.error);
        }
      };
      watcher.on("event", onEvent as (e: unknown) => void);
    });

    this.setupWatcher(watcher as unknown as Rollup.RollupWatcher);

    // Fire the initial watch-mode bundle-loaded notification here — the
    // base class skips the one-shot notification when useWatch is true.
    const br = this.bundleResult;
    this.onBundleLoaded(false, this.buildTime, br?.moduleCount ?? 0, br?.bundleSize ?? 0, true);

    return capturedInputFiles.value;
  }

  /**
   * Assembles Rolldown input and output options from the per-bundle
   * configuration. All values come from `this.options` — nothing is
   * inherited from the host Vite config.
   */
  private buildRolldownOptions(
    writeOutFiles: boolean,
    rd: typeof import("rolldown")
  ): {
    inputOptions: Record<string, unknown>;
    outputOptions: Record<string, unknown>;
  } {
    const opts = this.options;
    const entries = this.entryPoints;
    const plugins: Rollup.Plugin[] = [];
    const useMultiEntry = entries.length > 1;

    if (useMultiEntry) {
      plugins.push(buildMultiEntryPlugin(entries));
    }

    if (this.preservePaths) {
      plugins.push(buildIntrinsicsPlugin(rd, opts.platform === "browser" ? "browser" : "node", this.isCjsBundle));
    }

    const si = this.subpathInfo;
    if (si && si.subpaths.length > 1) {
      plugins.push(si.plugin);
    } else if (si && si.subpaths.length > 0) {
      plugins.push(buildMainExportsPlugin(this));
    }

    if (entries.length > 1) {
      plugins.push(buildConflictingExportsPlugin(this));
    }

    // User-provided extra plugins are appended last so they can post-process.
    if (opts.plugins?.length) {
      plugins.push(...opts.plugins);
    }

    // Per-bundle resolve settings.
    const resolveExtensions = opts.extensions ?? DEFAULT_EXTENSIONS;
    const conditions = opts.conditions ?? [];
    const mainFields = opts.mainFields ?? DEFAULT_MAIN_FIELDS;
    const preserveSymlinks = opts.preserveSymlinks ?? false;

    // When preservePaths is active, fold the intrinsics placeholder map
    // into the user-supplied define so each reference to __dirname etc.
    // is AST-rewritten to a per-file `__vf_meta.*` access declared by the
    // intrinsics banner. User entries win — they may override an
    // intrinsic as an escape hatch.
    const define = this.preservePaths ? { ...INTRINSICS_DEFINE, ...opts.define } : opts.define;

    // Per-bundle external list.
    const external: (string | RegExp)[] = [...this.externalList];

    const input = useMultiEntry ? MULTI_ENTRY_ID : this.entryPoint;

    const inputOptions: Record<string, unknown> = {
      input,
      external,
      plugins,
      platform: opts.platform === "node" ? "node" : "neutral",
      logLevel: "warn",
      resolve: {
        extensions: resolveExtensions,
        conditionNames: conditions,
        mainFields,
        symlinks: !preserveSymlinks,
      },
      // Rolldown expects `define` under `transform`, not at top level.
      ...(define ? { transform: { define } } : {}),
      cwd: (this.owner as ViteFuse).root,
    };

    const outputOptions: Record<string, unknown> = {
      format: this.isCjsBundle ? "cjs" : "esm",
      file: this.outFile,
      sourcemap: writeOutFiles ? true : ("hidden" as const),
      // Keep compress=true to shrink the bundle but preserve per-statement
      // newlines. A single-line minified bundle confuses source-map
      // composition in downstream tools (Vite SSR transform, vitest
      // module runner) and produces inaccurate stack-trace line numbers
      // under jsdom/happy-dom environments. Multi-line output preserves
      // the one-segment-per-line mapping that those composers handle
      // correctly.
      minify: { compress: true, mangle: false, codegen: { removeWhitespace: false } },
      exports: "auto" as const,
      codeSplitting: false as const,
      externalLiveBindings: false,
      // Force all source paths in the generated sourcemap to be absolute.
      // Our bundle's "file" is a virtual module id (e.g.
      // `virtual:vite-fuse-bundle:<name>`), so Vite's module-runner, which
      // resolves each sourcemap `sources[]` entry relative to the owning
      // module's posixDirname, would otherwise compute nonsensical paths
      // like `/Users/.../fixtures/...` (missing the project segment).
      // Emitting absolute paths sidesteps `supportRelativeURL()` entirely
      // and ensures stack traces point at the real on-disk files.
      sourcemapPathTransform: (relativeSourcePath: string, sourcemapPath: string): string => {
        if (path.isAbsolute(relativeSourcePath)) {
          return relativeSourcePath;
        }
        return path.resolve(path.dirname(sourcemapPath), relativeSourcePath);
      },
    };

    // Apply user escape hatches.
    if (opts.rolldown?.input) {
      Object.assign(inputOptions, opts.rolldown.input);
    }
    if (opts.rolldown?.output) {
      Object.assign(outputOptions, opts.rolldown.output);
    }

    return { inputOptions, outputOptions };
  }

  /**
   * Applies a cache hit result to this package.
   */
  protected applyCacheResult(result: FuseFileContents): void {
    const { loadResult, subpaths, bundleSize, moduleCount } = result;
    this.bundleResult = { loadResult, bundleSize, moduleCount };
    try {
      if (subpaths && subpaths.length > 0) {
        const si = this.subpathInfo;
        if (si) {
          const mainCached = subpaths[0];
          const main = si.subpaths[0];
          if (main) {
            main.exportNames = mainCached.exportNames;
            main.hasDefaultExport = mainCached.hasDefaultExport;
          }
          for (let i = 1, len = subpaths.length; i < len; ++i) {
            const entry = subpaths[i] as CacheSubpathExportEntry;
            const sub = si.subpathMap.get(entry.specifier);
            if (sub) {
              sub.exportNames = entry.exportNames;
              sub.hasDefaultExport = entry.hasDefaultExport;
              sub.liveBindingExports = entry.liveBindingExports ?? [];
            }
          }
        }
      }
    } catch (err) {
      this.onCacheLoadFailed(err);
    }
  }

  /** Resets build-related state so the package appears unbuilt. */
  private resetBuildState(): void {
    this.built = false;
    this.buildPromise = null;
    this.bundleResult = null;
    this.buildTime = 0;
    this._configHash = null;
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
    if (!owner) {
      return;
    }
    if (event.code === "END") {
      if (this.subpathInfo) {
        this.subpathInfo.proxyCache.clear();
      }
      this.watchedFiles = collectWatchedFiles(this.resolvedEntryPoints);
      const srv = owner.devServer;
      if (srv) {
        this.registerWatchers(srv);
      }
      this.onWatchRebuild();
    } else if (event.code === "ERROR" && event.error) {
      this.onWatchRebuildFailed(event.error);
    }
  }

  /** Immediately invalidates this module in the server module graph. */
  private doInvalidate(): void {
    const moduleGraph = this.owner?.devServer?.moduleGraph;
    if (moduleGraph) {
      const mod = moduleGraph.getModuleById(this.moduleId);
      if (mod) {
        moduleGraph.invalidateModule(mod);
      }
    }
  }
}
