/**
 * A single fused-bundle definition, backed by Rolldown.
 *
 * Fully self-contained: owns its disk cache, resolves paths, and runs its
 * own build pipeline independently of Vite.  Pass instances to
 * {@link ViteFuse} via `new ViteFuse({ bundles: [...] })` for Vite
 * integration, or use standalone.
 *
 * A single `FusedPackage` may be shared across multiple {@link ViteFuse}
 * plugin instances.
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { FileHashCache, XxHash128Stream } from "fast-fs-hash";
import type {
  OutputAsset,
  OutputChunk,
  Plugin as RolldownPlugin,
  PluginContext as RolldownPluginContext,
  RolldownWatcher,
  SourceMapInput,
} from "rolldown";
import * as rolldown from "rolldown";
import type { ViteDevServer } from "vite";
import { version as VITE_VERSION } from "vite";
import { version as PACKAGE_VERSION } from "../../package.json";
import { formatBytes } from "../utils/format";
import { resolveDirectory } from "../utils/fs-utils";
import { VIRTUAL_PREFIX } from "../utils/utils";
import type { CacheSubpathEntry, CacheSubpathExportEntry } from "./cache-types";
import type { FuseFilterPattern } from "./externals";
import { compileExternalRegexFromInternal, flattenExternalPatterns } from "./externals";
import { buildIntrinsicsBanner, buildIntrinsicsRuntime, INTRINSICS_DEFINE } from "./intrinsics";
import type { FusedBundleData, FusedPackageOptions, LoadBundleResult, SubpathExportInfo } from "./types";
import {
  BUNDLE_VIRTUAL_PREFIX,
  collectConfigFiles,
  collectWatchedFiles,
  detectCI,
  errorMessage,
  hashValue,
  isIdentifier,
} from "./utils";

//  - Constants

const MULTI_ENTRY_ID = "virtual:vite-fuse:rolldown-multi-entry";
const MULTI_ENTRY_ID_RE = /^virtual:vite-fuse:rolldown-multi-entry$/;
const INTRINSICS_FILE_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/;
const VERSION_KEY = `${PACKAGE_VERSION}:${VITE_VERSION}`;
const FLAG_PAYLOAD_EXTERNAL = 1;
const FLAG_MAP_IS_OBJECT = 2;
const DEFAULT_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".cts", ".cjs"];
const DEFAULT_MAIN_FIELDS = ["module", "main"];
const CJS_EXTENSIONS = new Set([".cjs", ".cts"]);
const ESM_EXTENSIONS = new Set([".mjs", ".mts", ".tsx", ".jsx"]);

/** FusedPackageOptions keys that must NOT be passed to rolldown's InputOptions. */
const FUSE_ONLY_KEYS = new Set([
  "name",
  "cwd",
  "cache",
  "outDir",
  "cacheDir",
  "entryPoint",
  "format",
  "output",
  "internal",
  "external",
  "aliases",
  "subpaths",
  "mode",
  "watch",
  "writeOutFiles",
  "preservePaths",
  "silent",
  "extraCacheFiles",
  "plugins",
  "resolve",
  "transform",
]);

//  - Package.json helpers

interface NearestPackageJson {
  readonly path: string;
  readonly dir: string;
  readonly json: Record<string, unknown>;
}

function readNearestPackageJson(startPath: string): NearestPackageJson | null {
  let dir = path.dirname(startPath);
  const root = path.parse(dir).root;
  while (dir.length > root.length) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        return { path: candidate, dir, json: JSON.parse(readFileSync(candidate, "utf8")) };
      } catch {
        return null;
      }
    }
    dir = path.dirname(dir);
  }
  return null;
}

/** Resolves a conditional exports target: `{ import, require, default }` → string. */
function resolveExportsTarget(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return (
      resolveExportsTarget(obj.import) ?? resolveExportsTarget(obj.require) ?? resolveExportsTarget(obj.default) ?? null
    );
  }
  return null;
}

//  - Chunk processing

/** Processes rolldown output chunks and stores the result on the package. */
function applyChunks(
  pkg: FusedPackage,
  chunks: (OutputChunk | OutputAsset)[],
  collectInputFiles: boolean
): string[] | null {
  let bundleSize = 0;
  let moduleCount = 0;
  let loadResult: LoadBundleResult | null = null;
  const inputFiles: string[] | null = collectInputFiles ? [] : null;
  for (let i = 0, len = chunks.length; i < len; ++i) {
    const chunk = chunks[i];
    if (chunk.type !== "chunk") {
      continue;
    }
    const { code, map, modules } = chunk;
    if (code) {
      bundleSize += Buffer.byteLength(code, "utf8");
      loadResult ??= { code, map: (map as SourceMapInput | null) ?? null };
    }
    if (modules) {
      for (const key in modules) {
        ++moduleCount;
        if (inputFiles && key.charCodeAt(0) !== 0 && !key.startsWith("virtual:")) {
          const q = key.indexOf("?");
          inputFiles.push(path.resolve(q >= 0 ? key.slice(0, q) : key));
        }
      }
    }
  }
  if (inputFiles && inputFiles.length > 1) {
    inputFiles.sort();
    let w = 1;
    for (let i = 1, len = inputFiles.length; i < len; ++i) {
      if (inputFiles[i] !== inputFiles[i - 1]) {
        inputFiles[w++] = inputFiles[i];
      }
    }
    inputFiles.length = w;
  }
  if (loadResult) {
    pkg.bundleResult = { loadResult, bundleSize, moduleCount };
  }
  return inputFiles;
}

//  - Proxy code generation helpers

function createSubpathInfo(specifier: string, entryPoint: string, namespaceKey: string): SubpathExportInfo {
  return {
    specifier,
    virtualId: VIRTUAL_PREFIX + specifier,
    entryPoint,
    namespaceKey,
    exportNames: [],
    hasDefaultExport: false,
    liveBindingExports: [],
  };
}

function buildMainEntryProxyCode(outfile: string, sub: SubpathExportInfo): string {
  const exportNames = sub.exportNames;
  let names = "";
  for (const name of exportNames) {
    if (name !== "default" && !name.startsWith("__vf$") && isIdentifier(name)) {
      if (names.length > 0) {
        names += ", ";
      }
      names += name;
    }
  }
  let code = "";
  if (names.length > 0) {
    code = `export { ${names} } from ${outfile};\n`;
  } else if (exportNames.length === 0) {
    code = `export * from ${outfile};\n`;
  }
  if (sub.hasDefaultExport) {
    code += `export { default } from ${outfile};\n`;
  }
  return code;
}

//  - FusedPackage class

export class FusedPackage {
  //  - Private state

  private _cleanupWatchers: (() => void) | null = null;
  private _needsInvalidation = false;
  private _externalList: readonly RegExp[] | null = null;
  private _fileHashCache: FileHashCache | null = null;
  private _fingerprint: Buffer | null = null;
  private _bound = false;
  private _resolvedEntryCacheKey: string | null = null;
  private _proxyCache: Map<string, LoadBundleResult> = new Map();

  //  - Build environment (populated by init())

  private _cwd = "";
  private _outDir = "";
  private _cacheDir = "";
  private _cacheEnabled = false;

  //  - Identity

  public readonly name: string;
  public readonly specifiers: string[];
  public readonly options: FusedPackageOptions;
  public entryPoints: string[];
  public silent: boolean;

  /**
   * Specifiers of sibling fused packages. Imports matching these are
   * automatically externalized so rolldown doesn't bundle them — Vite
   * resolves them to the sibling's fused bundle at runtime.
   * Set by {@link ViteFuse} during init, or manually for standalone usage.
   */
  public siblings: readonly string[] = [];

  //  - Bound state (populated by init())

  public devServer: ViteDevServer | null = null;
  public outFile = "";
  public isCjsBundle = false;
  public preservePaths = false;
  public bundled = true;
  public moduleId = "";
  public cacheFile: string | null = null;

  //  - Build state

  public bundleResult: FusedBundleData | null = null;
  public buildTime = 0;
  public built = false;
  public buildPromise: Promise<void> | null = null;

  //  - Subpath state

  public subpaths: SubpathExportInfo[] = [];
  public subpathMap: Map<string, SubpathExportInfo> = new Map();

  public constructor(options: FusedPackageOptions) {
    this.options = options;
    this.name = options.name;
    const ep = options.entryPoint;
    this.entryPoints = Array.isArray(ep) ? (ep.length > 0 ? [...ep] : [options.name]) : [ep ?? options.name];
    this.specifiers = options.aliases?.length ? [...options.aliases] : [options.name];
    this.silent = options.silent ?? false;
  }

  protected get externalList(): readonly RegExp[] {
    if (this._externalList !== null) {
      return this._externalList;
    }

    const opts = this.options;
    const selfSpecifiers = this.specifiers;
    const userInternal = opts.internal;

    let mergedInternal: FuseFilterPattern;
    if (userInternal == null) {
      mergedInternal = selfSpecifiers;
    } else if (Array.isArray(userInternal)) {
      mergedInternal = [...selfSpecifiers, ...userInternal];
    } else if (typeof userInternal === "string" || userInternal instanceof RegExp) {
      mergedInternal = [...selfSpecifiers, userInternal];
    } else {
      const enabled: string[] = [...selfSpecifiers];
      for (const [key, val] of Object.entries(userInternal)) {
        if (val) {
          enabled.push(key);
        }
      }
      mergedInternal = enabled;
    }

    const list: RegExp[] = [compileExternalRegexFromInternal(mergedInternal)];
    // Auto-externalize sibling fused packages
    for (const sib of this.siblings) {
      const escaped = sib.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      list.push(new RegExp(`^${escaped}(?:/|$)`));
    }
    if (opts.external != null) {
      flattenExternalPatterns(opts.external, this._cwd || undefined, list, new Set());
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

  //  - Logging hooks (override to customize)

  /** Override to redirect all logging. */
  public log(level: "log" | "warn" | "error", message: string): void {
    if (!this.silent) {
      console[level](`[fuse] ${message}`);
    }
  }

  public onBundleLoaded(
    fromCache: boolean,
    buildTimeMs: number,
    moduleCount: number,
    bundleSize: number,
    watching: boolean
  ): void {
    const verb = fromCache ? "Loaded" : "Built";
    const timing = fromCache ? "from cache" : `in ${buildTimeMs.toFixed(0)}ms`;
    this.log(
      "log",
      `${verb} ${this.name} ${timing} — ${moduleCount} modules, ${formatBytes(bundleSize)}${watching ? " (watching)" : ""}`
    );
  }

  //  - Initialization

  /**
   * Resolves entry points and computes all derived state from options.
   * Safe to call multiple times. Called automatically on first build.
   * @returns `true` if init succeeded, `false` if entry resolution failed.
   */
  public init(): boolean {
    this._fingerprint = null;
    this._externalList = null;

    const opts = this.options;
    const cwd = opts.cwd ?? process.cwd();
    this._cwd = cwd;

    const cacheOpt = opts.cache;
    this._cacheEnabled = cacheOpt === false ? false : cacheOpt === true || !detectCI();

    this._outDir = resolveDirectory(cwd, opts.outDir ?? opts.cacheDir);
    this._cacheDir = resolveDirectory(cwd, opts.cacheDir ?? opts.outDir);

    if (!this._resolveEntryPoints(cwd)) {
      return false;
    }
    this._bound = true;

    const primaryEntry = this.entryPoints[0];
    this.bundled = (opts.mode ?? "bundle") !== "virtualize";

    const safeName = this.name.replace(/[@/]/g, "_").replace(/^_+/, "");
    this.outFile = path.join(this._outDir, `${safeName}.mjs`);

    const rawFormat = opts.format ?? opts.output?.format;
    if (rawFormat === "cjs" || rawFormat === "commonjs") {
      this.isCjsBundle = true;
    } else if (rawFormat !== undefined) {
      this.isCjsBundle = false;
    } else {
      this.isCjsBundle = this.isCjsEntry(
        primaryEntry,
        readNearestPackageJson(primaryEntry)?.json?.type as string | undefined
      );
    }

    this.moduleId = opts.writeOutFiles ? this.outFile : `${BUNDLE_VIRTUAL_PREFIX}${this.name}`;
    this.preservePaths = opts.preservePaths ?? !this.bundled;
    this.cacheFile = this.bundled && this._cacheEnabled ? path.join(this._cacheDir, `${safeName}.mjs.fuse`) : null;

    this.resolveSubpaths();
    return true;
  }

  private _resolveEntryPoints(cwd: string): boolean {
    const cacheKey = JSON.stringify(this.options.entryPoint ?? null);
    if (this._resolvedEntryCacheKey === cacheKey) {
      this.entryPoints = this.entryPoints.map((ep) => (path.isAbsolute(ep) ? ep : path.resolve(cwd, ep)));
      return true;
    }

    const req = createRequire(path.join(cwd, "_.js"));
    const opts = this.options;
    const rawEntries = !opts.entryPoint
      ? [opts.name]
      : Array.isArray(opts.entryPoint)
        ? opts.entryPoint
        : [opts.entryPoint];

    const entries: string[] = [];
    for (const ep of rawEntries) {
      if (path.isAbsolute(ep)) {
        entries.push(ep);
        continue;
      }
      const resolved = this.resolvePackageEntry(req, ep);
      if (!resolved) {
        return false;
      }
      entries.push(resolved);
    }
    if (entries.length === 0) {
      return false;
    }
    this.entryPoints = entries;
    this._resolvedEntryCacheKey = cacheKey;
    return true;
  }

  /** Override to inject a custom resolver. */
  protected resolvePackageEntry(req: NodeJS.Require, specifier: string): string | null {
    try {
      return req.resolve(specifier);
    } catch {}

    try {
      let pkgJsonPath: string | null = null;
      try {
        pkgJsonPath = req.resolve(`${specifier}/package.json`);
      } catch {
        const searchPaths = req.resolve.paths?.(specifier);
        if (searchPaths) {
          for (const sp of searchPaths) {
            const candidate = path.join(sp, specifier, "package.json");
            if (existsSync(candidate)) {
              pkgJsonPath = candidate;
              break;
            }
          }
        }
      }
      if (!pkgJsonPath) {
        return null;
      }

      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      const pkgDir = path.dirname(pkgJsonPath);
      const exportsField = pkgJson.exports;
      if (exportsField) {
        const target = resolveExportsTarget(
          typeof exportsField === "object" && !Array.isArray(exportsField)
            ? (exportsField["."] ?? exportsField)
            : exportsField
        );
        if (target) {
          return path.resolve(pkgDir, target);
        }
      }
      if (typeof pkgJson.module === "string") {
        return path.resolve(pkgDir, pkgJson.module);
      }
      if (typeof pkgJson.main === "string") {
        return path.resolve(pkgDir, pkgJson.main);
      }
      const indexPath = path.resolve(pkgDir, "index.js");
      if (existsSync(indexPath)) {
        return indexPath;
      }
    } catch {}
    return null;
  }

  /** Override to customize CJS detection logic. */
  protected isCjsEntry(entryPoint: string, packageType?: string | undefined): boolean {
    const ext = path.extname(entryPoint).toLowerCase();
    if (CJS_EXTENSIONS.has(ext)) {
      return true;
    }
    if (ESM_EXTENSIONS.has(ext)) {
      return false;
    }
    return packageType !== "module";
  }

  //  - Subpath resolution

  /** Override to customize subpath discovery. */
  protected resolveSubpaths(): void {
    if (this.options.subpaths === false) {
      this.subpaths = [];
      this.subpathMap.clear();
      this._proxyCache.clear();
      return;
    }

    this._proxyCache = new Map();
    const mainInfo = createSubpathInfo(this.name, this.entryPoints[0], "");
    this.subpaths = [mainInfo];
    this.subpathMap = new Map<string, SubpathExportInfo>();
    for (const specifier of this.specifiers) {
      this.subpathMap.set(specifier, mainInfo);
    }
  }

  //  - Resolve / load

  public resolveId(source: string, clean: string): string {
    if (source.length !== clean.length) {
      return this.moduleId + source.slice(clean.length);
    }
    const { subpaths, subpathMap } = this;
    if (subpaths.length > 0) {
      const subpath = subpathMap.get(clean);
      if (subpath) {
        return subpath.virtualId;
      }
      return subpaths[0].virtualId;
    }
    return this.moduleId;
  }

  public loadSubpathProxy(specifier: string): LoadBundleResult | null {
    const sub = this.subpathMap.get(specifier);
    if (!sub) {
      return null;
    }
    const cached = this._proxyCache.get(specifier);
    if (cached !== undefined) {
      return cached;
    }
    const outfile = JSON.stringify(this.moduleId);
    const code = this.isCjsBundle ? `module.exports = require(${outfile});\n` : buildMainEntryProxyCode(outfile, sub);
    const result: LoadBundleResult = { code, map: null };
    this._proxyCache.set(specifier, result);
    return result;
  }

  /** Override to customize export collection. */
  protected collectSubpathExports(ctx: RolldownPluginContext): void {
    for (const sub of this.subpaths) {
      try {
        const info = ctx.getModuleInfo(sub.entryPoint);
        if (info) {
          sub.exportNames = info.exports ? info.exports.slice() : [];
          sub.hasDefaultExport =
            ((info as { hasDefaultExport?: boolean }).hasDefaultExport ?? false) || sub.exportNames.includes("default");
        }
      } catch (err) {
        this.log("warn", `Failed to collect export metadata for module ${sub.entryPoint}: ${errorMessage(err)}`);
      }
    }
  }

  //  - Subpath cache helpers

  protected applyCachedSubpathMetadata(cached: CacheSubpathEntry[]): void {
    for (let i = 0, len = cached.length; i < len; ++i) {
      const entry = cached[i];
      const sub = i === 0 ? this.subpaths[0] : this.subpathMap.get((entry as CacheSubpathExportEntry).specifier);
      if (sub) {
        sub.exportNames = entry.exportNames;
        sub.hasDefaultExport = entry.hasDefaultExport;
        if (i > 0) {
          sub.liveBindingExports = (entry as CacheSubpathExportEntry).liveBindingExports ?? [];
        }
      }
    }
  }

  protected encodeSubpathMetadata(): Buffer {
    const subs = this.subpaths;
    if (subs.length === 0) {
      return Buffer.alloc(0);
    }
    const encoded: CacheSubpathEntry[] = subs.map((s, i) => {
      const entry: CacheSubpathEntry = {
        specifier: s.specifier,
        exportNames: s.exportNames,
        hasDefaultExport: s.hasDefaultExport,
      };
      if (i > 0) {
        (entry as CacheSubpathExportEntry).liveBindingExports = s.liveBindingExports;
      }
      return entry;
    });
    return Buffer.from(JSON.stringify(encoded), "utf8");
  }

  protected resetSubpathMetadata(): void {
    for (const sub of this.subpaths) {
      sub.exportNames = [];
      sub.hasDefaultExport = false;
      sub.liveBindingExports = [];
    }
    this._proxyCache.clear();
  }

  //  - Invalidation / lifecycle

  public invalidate(): void {
    if (this.buildPromise) {
      this._needsInvalidation = true;
      return;
    }
    const mod = this.devServer?.moduleGraph?.getModuleById(this.moduleId);
    if (mod) {
      this.devServer?.moduleGraph.invalidateModule(mod);
    }
  }

  public forceRebuild(): void {
    this.built = false;
    this.buildPromise = null;
    this.bundleResult = null;
    this.buildTime = 0;
    this._fingerprint = null;
    this.resetSubpathMetadata();
    this.invalidate();
  }

  public ensureBuilt(): Promise<void> {
    if (this.built) {
      return Promise.resolve();
    }
    return (this.buildPromise ??= this._runBuild());
  }

  public dispose(): void {
    this._needsInvalidation = false;
    this._teardownWatchers();
    this.built = false;
    this.buildPromise = null;
    this.buildTime = 0;
    this._fingerprint = null;
  }

  //  - Build pipeline

  public async executeBuild(useWatch: boolean): Promise<string[] | null> {
    const t0 = performance.now();
    const inputFiles = await this.buildBundle(useWatch);
    this.buildTime = performance.now() - t0;

    if (!useWatch) {
      const br = this.bundleResult;
      this.onBundleLoaded(false, this.buildTime, br?.moduleCount ?? 0, br?.bundleSize ?? 0, false);
    }
    return inputFiles;
  }

  /** Override to customize the build strategy. */
  protected async buildBundle(useWatch: boolean): Promise<string[] | null> {
    const collectInputFiles = this._cacheEnabled && this.cacheFile !== null;
    const { inputOptions, outputOptions } = this.buildRolldownOptions();

    if (!useWatch) {
      const result = await rolldown.build({
        ...inputOptions,
        write: this.options.writeOutFiles ?? false,
        output: outputOptions,
      });
      return applyChunks(this, result.output as unknown as (OutputChunk | OutputAsset)[], collectInputFiles);
    }

    let capturedInputFiles: string[] | null = null;
    const existingPlugins = (inputOptions.plugins as RolldownPlugin[] | undefined) ?? [];
    inputOptions.plugins = [
      ...existingPlugins,
      {
        name: "vf-watch-capture",
        generateBundle: (_: unknown, bundle: Record<string, OutputChunk | OutputAsset>) => {
          capturedInputFiles = applyChunks(
            this,
            Object.values(bundle) as (OutputChunk | OutputAsset)[],
            collectInputFiles
          );
        },
      } as RolldownPlugin,
    ];

    const watchOpt = this.options.watch;
    const watchOptions: rolldown.WatcherOptions = typeof watchOpt === "object" && watchOpt !== null ? watchOpt : {};
    const watcher = rolldown.watch({ ...inputOptions, output: outputOptions, watch: watchOptions });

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

    this._setupWatcher(watcher as unknown as RolldownWatcher);

    const br = this.bundleResult;
    this.onBundleLoaded(false, this.buildTime, br?.moduleCount ?? 0, br?.bundleSize ?? 0, true);
    return capturedInputFiles;
  }

  /** Override to customize the rolldown config. */
  protected buildRolldownOptions(): {
    inputOptions: rolldown.InputOptions;
    outputOptions: rolldown.OutputOptions;
  } {
    const opts = this.options;
    const useMultiEntry = this.entryPoints.length > 1;

    // Build inputBase by picking only rolldown-compatible keys from options
    const inputBase: Record<string, unknown> = {};
    for (const key of Object.keys(opts)) {
      if (!FUSE_ONLY_KEYS.has(key)) {
        inputBase[key] = (opts as unknown as Record<string, unknown>)[key];
      }
    }

    const plugins: rolldown.RolldownPluginOption = [this.buildPlugin(useMultiEntry)];
    if (opts.plugins) {
      plugins.push(opts.plugins as rolldown.RolldownPluginOption);
    }

    let transform = opts.transform;
    if (this.preservePaths) {
      transform = { ...transform, define: { ...INTRINSICS_DEFINE, ...transform?.define } };
    }

    const inputOptions: rolldown.InputOptions = {
      ...inputBase,
      input: useMultiEntry ? MULTI_ENTRY_ID : this.entryPoints[0],
      external: [...this.externalList],
      plugins,
      resolve: { extensions: DEFAULT_EXTENSIONS, mainFields: DEFAULT_MAIN_FIELDS, ...opts.resolve },
      ...(transform ? { transform } : {}),
      logLevel: "warn",
      cwd: this._cwd,
    };

    const writeOutFiles = opts.writeOutFiles ?? false;
    const outputOptions: rolldown.OutputOptions = {
      format: this.isCjsBundle ? "cjs" : "es",
      file: this.outFile,
      sourcemap: writeOutFiles ? true : "hidden",
      minify: { compress: true, mangle: false, codegen: { removeWhitespace: false } },
      exports: "auto",
      codeSplitting: false,
      externalLiveBindings: false,
      sourcemapPathTransform: (rel: string, mapPath: string): string =>
        path.isAbsolute(rel) ? rel : path.resolve(path.dirname(mapPath), rel),
      ...(opts.format ? { format: opts.format } : {}),
      ...opts.output,
    };

    return { inputOptions, outputOptions };
  }

  //  - Private implementation

  private async _runBuild(): Promise<void> {
    try {
      if (!this._bound) {
        this.init();
      }
      const watchOpt = this.options.watch;
      const useWatch = this.bundled && watchOpt !== undefined && watchOpt !== false;
      if (this.bundled && !useWatch && this._cacheEnabled && this.cacheFile !== null) {
        await this._buildWithCache();
      } else {
        await this.executeBuild(useWatch);
      }
      this.built = true;
    } finally {
      this.buildPromise = null;
      if (this._needsInvalidation) {
        this._needsInvalidation = false;
        this.invalidate();
      }
    }
  }

  /** Override to customize the rolldown plugin hooks. */
  protected buildPlugin(useMultiEntry: boolean): RolldownPlugin {
    const plugin: RolldownPlugin = { name: "vite-fuse" };
    const hasSubpaths = this.subpaths.length > 0;
    const preservePaths = this.preservePaths;
    const pkg = this;

    if (preservePaths) {
      const isCjsOutput = this.isCjsBundle;
      const intrinsicsPackageType = isCjsOutput ? "commonjs" : "module";
      const platform = this.options.platform === "browser" ? "browser" : "node";
      const runtimeSource = buildIntrinsicsRuntime({ isCjsOutput, platform });

      plugin.transform = {
        filter: { id: INTRINSICS_FILE_RE },
        handler(this: RolldownPluginContext, code: string, id: string) {
          const banner = buildIntrinsicsBanner(code, id, pkg.isCjsEntry(id, intrinsicsPackageType));
          return banner !== null ? { code: banner + code, map: null } : null;
        },
      };

      plugin.intro = () => runtimeSource;
    }

    if (hasSubpaths) {
      plugin.buildEnd = function (this: RolldownPluginContext, error?: Error) {
        if (!error && hasSubpaths) {
          pkg.collectSubpathExports(this);
        }
      };
    }

    if (useMultiEntry) {
      const multiEntryCode = this.entryPoints.map((e) => `export * from ${JSON.stringify(e)};`).join("\n");
      plugin.resolveId = { filter: { id: MULTI_ENTRY_ID_RE }, handler: (s: string) => s };
      plugin.load = { filter: { id: MULTI_ENTRY_ID_RE }, handler: () => multiEntryCode };
    }

    return plugin;
  }

  private _setupWatcher(watcher: RolldownWatcher): void {
    let watchedFiles = collectWatchedFiles([...this.entryPoints]);

    const onChange = (p: string): void => {
      if (watchedFiles?.has(p)) {
        this.invalidate();
      }
    };
    const onUnlink = (p: string): void => {
      if (watchedFiles?.delete(p)) {
        this.invalidate();
      }
    };

    const registerDevWatchers = (): void => {
      const devWatcher = this.devServer?.watcher;
      if (!devWatcher || !watchedFiles) {
        return;
      }
      for (const file of watchedFiles) {
        devWatcher.add(file);
      }
      devWatcher.on("change", onChange);
      devWatcher.on("unlink", onUnlink);
      this.invalidate();
    };

    registerDevWatchers();

    const onWatcherEvent = (rawEvent: unknown): void => {
      const event = rawEvent as { code: string; error?: Error };
      if (event.code === "END") {
        this._proxyCache.clear();
        watchedFiles = collectWatchedFiles([...this.entryPoints]);
        registerDevWatchers();
      }
    };

    watcher.on("event", onWatcherEvent);

    this._cleanupWatchers = () => {
      const devWatcher = this.devServer?.watcher;
      if (devWatcher) {
        devWatcher.off("change", onChange);
        devWatcher.off("unlink", onUnlink);
      }
      watcher.off("event", onWatcherEvent);
      watcher.close();
    };
  }

  private _teardownWatchers(): void {
    const cleanup = this._cleanupWatchers;
    if (cleanup) {
      this._cleanupWatchers = null;
      cleanup();
    }
  }

  //  - Cache

  private async _buildWithCache(): Promise<void> {
    const cacheFile = this.cacheFile;
    if (!cacheFile) {
      return;
    }

    const fingerprint = this._computeFingerprint();
    let cache = this._fileHashCache;
    if (!cache) {
      cache = new FileHashCache({ cachePath: cacheFile, files: [], rootPath: this._cwd, fingerprint });
      this._fileHashCache = cache;
    } else {
      cache.configure({ fingerprint });
    }

    let session: Awaited<ReturnType<FileHashCache["open"]>>;
    try {
      session = await cache.open();
    } catch (openErr) {
      this.log("warn", `Failed to write cache metadata for ${this.name} to ${cacheFile}: ${errorMessage(openErr)}`);
      return;
    }

    try {
      const { status } = session;
      if (status === "upToDate" || status === "statsDirty") {
        this._applyCacheHit(session);
        return;
      }
      let inputFiles: string[] | null;
      try {
        inputFiles = await this.executeBuild(false);
      } catch (buildErr) {
        session.close();
        throw buildErr;
      }
      const br = this.bundleResult;
      if (!br) {
        session.close();
        return;
      }
      try {
        this._writeCacheEntry(cache, session, br, inputFiles, fingerprint);
      } catch (writeErr) {
        session.close();
        this.log("warn", `Failed to write cache metadata for ${this.name} to ${cacheFile}: ${errorMessage(writeErr)}`);
      }
    } catch (e) {
      session.close();
      throw e;
    }
  }

  private _applyCacheHit(session: Awaited<ReturnType<FileHashCache["open"]>>): void {
    const flags = session.payloadValue2 | 0;
    const payloadExternal = (flags & FLAG_PAYLOAD_EXTERNAL) !== 0;
    const mapIsObject = (flags & FLAG_MAP_IS_OBJECT) !== 0;
    const bundleSize = session.payloadValue0;
    const moduleCount = session.payloadValue1;
    const [codeBuf, mapBuf, subpathsBuf] = session.payloadData;

    let loadResult: LoadBundleResult | null = null;
    if (!payloadExternal) {
      const code = codeBuf?.length ? codeBuf.toString("utf8") : "";
      let map: LoadBundleResult["map"] = null;
      if (mapBuf?.length) {
        const mapStr = mapBuf.toString("utf8");
        map = mapIsObject ? JSON.parse(mapStr) : mapStr;
      }
      loadResult = { code, map };
    }
    this.bundleResult = { loadResult, bundleSize, moduleCount };

    if (subpathsBuf?.length) {
      try {
        this.applyCachedSubpathMetadata(JSON.parse(subpathsBuf.toString("utf8")) as CacheSubpathEntry[]);
      } catch (err) {
        this.log("warn", `Failed to load cached subpath metadata for ${this.name}: ${errorMessage(err)}`);
      }
    }

    if (session.status === "statsDirty") {
      session.write().catch(() => {});
    } else {
      session.close();
    }
    this.onBundleLoaded(true, 0, moduleCount, bundleSize, false);
  }

  private _writeCacheEntry(
    cache: FileHashCache,
    session: Awaited<ReturnType<FileHashCache["open"]>>,
    br: FusedBundleData,
    inputFiles: string[] | null,
    fingerprint: Buffer
  ): Promise<void> {
    const files = inputFiles ?? [];
    const configFiles = collectConfigFiles(this._cwd);
    const extraFiles = this.options.extraCacheFiles;
    const allFiles =
      configFiles.length > 0 || (extraFiles && extraFiles.length > 0)
        ? [...files, ...configFiles, ...(extraFiles ?? [])]
        : files;
    cache.configure({ files: allFiles, rootPath: this._cwd, fingerprint });

    const payloadExternal = this.options.writeOutFiles ?? false;
    let flags = payloadExternal ? FLAG_PAYLOAD_EXTERNAL : 0;
    let codeBuf = Buffer.alloc(0);
    let mapBuf = Buffer.alloc(0);
    if (!payloadExternal && br.loadResult) {
      const { code, map: rawMap } = br.loadResult;
      codeBuf = Buffer.from(code, "utf8");
      if (rawMap != null) {
        const mapIsObject = typeof rawMap !== "string";
        if (mapIsObject) {
          flags |= FLAG_MAP_IS_OBJECT;
        }
        mapBuf = Buffer.from(mapIsObject ? JSON.stringify(rawMap) : (rawMap as string), "utf8");
      }
    }

    return session
      .write({
        payloadValue0: br.bundleSize,
        payloadValue1: br.moduleCount,
        payloadValue2: flags,
        payloadData: [codeBuf, mapBuf, this.encodeSubpathMetadata()],
      })
      .then(() => undefined);
  }

  private _computeFingerprint(): Buffer {
    let fp = this._fingerprint;
    if (fp !== null) {
      return fp;
    }

    const hasher = new XxHash128Stream();
    hasher.addString(VERSION_KEY);
    hasher.addString("\0");
    hashValue(hasher, this.options);
    hasher.addString("\0");
    for (const ep of this.entryPoints) {
      hasher.addString(ep);
      hasher.addString("\0");
    }
    hasher.addString(`pp:${this.preservePaths ? "1" : "0"}\0`);
    for (const sub of this.subpaths) {
      hasher.addString(sub.specifier);
      hasher.addString(":");
      hasher.addString(sub.entryPoint);
      hasher.addString("\0");
    }
    fp = hasher.digest();
    this._fingerprint = fp;
    return fp;
  }
}
