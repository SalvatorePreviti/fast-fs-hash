import { rmSync } from "node:fs";
import process from "node:process";
import type { PluginContext as RolldownPluginContext, ResolveIdResult as RolldownResolveIdResult } from "rolldown";
import type { Plugin, ResolvedConfig, ViteDevServer } from "vite";
import type { FusedPackage } from "../fused-package/FusedPackage";
import type { LoadBundleResult } from "../fused-package/types";
import { envTruthy } from "../utils/env";
import { resolveDirectory } from "../utils/fs-utils";
import { VIRTUAL_PREFIX } from "../utils/utils";
import type { FuseLoadOptions, FuseResolveOptions, ViteFuseOptions } from "./types";

function stripImportSuffix(source: string): string {
  for (let i = 0, len = source.length; i < len; ++i) {
    const ch = source.charCodeAt(i);
    if (ch === 63 /* ? */ || ch === 35 /* # */) {
      return source.slice(0, i);
    }
  }
  return source;
}

function shouldClearCache(): boolean {
  return process.argv.includes("--clear-cache") || envTruthy("VITE_FUSE_CLEAR_CACHE");
}

/**
 * Coordinates a set of {@link FusedPackage} instances inside a Vite build.
 *
 * Each package is fully self-contained — `ViteFuse` just initializes them,
 * wires up the Vite plugin hooks, and propagates the dev server reference.
 *
 * @example
 * ```ts
 * import { ViteFuse, FusedPackage } from "vite-plugin-fuse";
 *
 * // Vite integration
 * new ViteFuse({
 *   bundles: [
 *     new FusedPackage({ name: "my-lib", entryPoint: "./src/index.ts", watch: true }),
 *     new FusedPackage({ name: "lodash" }),
 *   ],
 * }).plugin;
 * ```
 */
export class ViteFuse {
  private readonly _moduleIdMap: Map<string, FusedPackage> = new Map();

  public readonly options: Readonly<ViteFuseOptions>;
  public readonly disabled: boolean;
  public silent: boolean;

  /** Resolved package list. Populated by {@link init}. */
  public readonly packages: FusedPackage[] = [];

  /** Map from import specifier -> package. Populated by {@link init}. */
  public readonly specifierMap: Map<string, FusedPackage> = new Map();

  /** Thin Vite `Plugin` adapter. */
  public readonly plugin: Plugin;

  /** Vite dev server instance, if running inside `vite dev`. */
  public devServer: ViteDevServer | null = null;

  public onBuildStart?: (pkg: FusedPackage) => void | Promise<void>;
  public onBuildEnd?: (pkg: FusedPackage) => void | Promise<void>;
  public onBuildError?: (pkg: FusedPackage, error: Error) => void | Promise<void>;

  public constructor(options: ViteFuseOptions) {
    this.options = options;
    this.disabled = options.disabled ?? false;
    this.silent = options.silent ?? false;
    this.plugin = this.createVitePlugin();
  }

  //  - Logging hooks

  public onCacheCleared(cacheDir: string): void {
    if (!this.silent) {
      console.log(`[fuse] Cache cleared: ${cacheDir}`);
    }
  }

  public onDuplicateSpecifier(specifier: string): void {
    if (!this.silent) {
      console.warn(`[fuse] Duplicate specifier "${specifier}" — each must map to exactly one package. Skipping.`);
    }
  }

  public getPackageByModuleId(moduleId: string): FusedPackage | undefined {
    return this._moduleIdMap.get(moduleId);
  }

  /**
   * Initializes the plugin: sets `cwd` on each package from the Vite root
   * (if not already set), calls {@link FusedPackage.init} on each, and
   * populates the specifier/module-id maps.
   *
   * Called automatically by the Vite `configResolved` hook. For standalone
   * usage, call manually after construction.
   */
  public init(rootOrConfig?: string | ResolvedConfig): void {
    let root: string;

    if (rootOrConfig && typeof rootOrConfig === "object") {
      const cfg = rootOrConfig;
      const testCfg = (cfg as ResolvedConfig & { test?: { watch?: boolean; clearCache?: boolean } }).test;

      root = cfg.root;

      for (const pkg of this.options.bundles ?? []) {
        pkg.options.cwd ??= root;
      }

      if (testCfg?.clearCache === true || shouldClearCache()) {
        this.clearCache(root);
      }
    } else {
      root = rootOrConfig ?? process.cwd();
      for (const pkg of this.options.bundles ?? []) {
        pkg.options.cwd ??= root;
      }
      if (shouldClearCache()) {
        this.clearCache(root);
      }
    }

    this.resolvePackages();
  }

  /** Forwards the dev server reference to every package. */
  public attachServer(srv: ViteDevServer): void {
    this.devServer = srv;
    for (const pkg of this.packages) {
      pkg.devServer = srv;
    }
  }

  public resolveImport(
    source: string,
    _importer?: string | undefined,
    _options?: FuseResolveOptions,
    _context?: RolldownPluginContext
  ): RolldownResolveIdResult | Promise<RolldownResolveIdResult> {
    if (this.disabled) {
      return null;
    }

    const clean = stripImportSuffix(source);

    const pkg = this.getFusedPackage(clean);
    if (!pkg) {
      if (this._moduleIdMap.has(clean)) {
        return { id: source };
      }
      return null;
    }

    const resolved = pkg.resolveId(source, clean);
    if (pkg.built) {
      return resolved;
    }
    return pkg.ensureBuilt().then(() => resolved);
  }

  public loadBundle(
    id: string,
    _options?: FuseLoadOptions
  ): LoadBundleResult | null | Promise<LoadBundleResult | null> {
    if (this.disabled) {
      return null;
    }

    const pkg = this._moduleIdMap.get(id);
    if (pkg) {
      if (pkg.options.writeOutFiles) {
        return null;
      }
      if (pkg.buildPromise) {
        return pkg.buildPromise.then(() => pkg.bundleResult?.loadResult ?? null);
      }
      return pkg.bundleResult?.loadResult ?? null;
    }

    if (id.startsWith(VIRTUAL_PREFIX)) {
      const specifier = id.slice(VIRTUAL_PREFIX.length);
      const proxyPkg = this.getFusedPackage(specifier);
      if (!proxyPkg) {
        return null;
      }
      return proxyPkg.loadSubpathProxy(specifier);
    }

    return null;
  }

  /** Override to customise specifier matching logic. */
  public getFusedPackage(source: string): FusedPackage | undefined {
    const { specifierMap } = this;
    const exact = specifierMap.get(source);
    if (exact !== undefined) {
      return exact;
    }
    if (!source) {
      return undefined;
    }
    const firstChar = source.charCodeAt(0);
    if (firstChar === 46 /* . */ || firstChar === 47 /* / */ || firstChar === 0 /* \0 */) {
      return undefined;
    }

    let searchFrom: number;
    if (firstChar === 64 /* @ */) {
      const scopeEnd = source.indexOf("/");
      if (scopeEnd < 0) {
        return undefined;
      }
      searchFrom = scopeEnd + 1;
    } else {
      searchFrom = 0;
    }

    let slashIdx = source.indexOf("/", searchFrom);
    while (slashIdx >= 0) {
      const match = specifierMap.get(source.slice(0, slashIdx));
      if (match !== undefined) {
        return match;
      }
      slashIdx = source.indexOf("/", slashIdx + 1);
    }

    return undefined;
  }

  public async buildAll(): Promise<void> {
    if (this.disabled) {
      return;
    }
    const { packages } = this;
    if (packages.length === 0) {
      return;
    }
    await Promise.all(packages.map((pkg) => pkg.ensureBuilt()));
  }

  public forceRebuild(): void {
    for (const pkg of this.packages) {
      pkg.forceRebuild();
    }
  }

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

  public dispose(): void {
    for (const pkg of this.packages) {
      pkg.dispose();
    }
    this.specifierMap.clear();
    this._moduleIdMap.clear();
  }

  /**
   * Deletes cache directories for all packages, or for a given cwd before
   * packages are initialized. Called automatically on `--clear-cache` or
   * `VITE_FUSE_CLEAR_CACHE`.
   */
  public clearCache(cwd?: string): void {
    const bundles = this.options.bundles ?? [];
    const cleared = new Set<string>();
    for (const pkg of bundles) {
      const r = pkg.options.cwd ?? cwd ?? process.cwd();
      const opts = pkg.options;
      const resolvedOut = resolveDirectory(r, opts.outDir ?? opts.cacheDir);
      if (!cleared.has(resolvedOut)) {
        cleared.add(resolvedOut);
        try {
          rmSync(resolvedOut, { recursive: true, force: true });
        } catch {}
      }
      const resolvedCache = resolveDirectory(r, opts.cacheDir ?? opts.outDir);
      if (!cleared.has(resolvedCache)) {
        cleared.add(resolvedCache);
        try {
          rmSync(resolvedCache, { recursive: true, force: true });
        } catch {}
      }
    }
    if (cleared.size > 0) {
      this.onCacheCleared([...cleared].join(", "));
    }
  }

  /** Override to customise package init order or filtering. */
  protected resolvePackages(): void {
    const { packages, specifierMap } = this;
    const moduleIdMap = this._moduleIdMap;
    packages.length = 0;
    specifierMap.clear();
    moduleIdMap.clear();

    if (this.disabled) {
      return;
    }

    const bundles = this.options.bundles ?? [];

    // Collect all specifiers so each package can externalize its siblings
    const allSpecifiers: string[] = [];
    for (const pkg of bundles) {
      allSpecifiers.push(...pkg.specifiers);
    }

    for (let i = 0, len = bundles.length; i < len; ++i) {
      const pkg = bundles[i];

      // Set siblings: all specifiers except this package's own
      const ownSet = new Set(pkg.specifiers);
      pkg.siblings = allSpecifiers.filter((s) => !ownSet.has(s));

      if (!pkg.init()) {
        continue;
      }
      if (this.devServer) {
        pkg.devServer = this.devServer;
      }
      this._wrapExecuteBuild(pkg);
      packages.push(pkg);
      moduleIdMap.set(pkg.moduleId, pkg);
      for (const specifier of pkg.specifiers) {
        if (specifierMap.has(specifier)) {
          this.onDuplicateSpecifier(specifier);
        } else {
          specifierMap.set(specifier, pkg);
        }
      }
    }
  }

  private _wrapExecuteBuild(pkg: FusedPackage): void {
    const originalExecute = pkg.executeBuild.bind(pkg);
    pkg.executeBuild = async (useWatch: boolean) => {
      await this.onBuildStart?.(pkg);
      let result: string[] | null;
      try {
        result = await originalExecute(useWatch);
      } catch (err) {
        await this.onBuildError?.(pkg, err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
      await this.onBuildEnd?.(pkg);
      return result;
    };
  }

  /** Override to add extra Vite hooks or wrap the default ones. */
  protected createVitePlugin(): Plugin {
    const pb = this;
    return {
      name: "vite-fuse",
      enforce: "pre",
      configResolved: (cfg: ResolvedConfig): void => {
        pb.init(cfg);
      },
      configureServer: (srv: ViteDevServer): void => {
        pb.attachServer(srv);
      },
      async buildStart() {
        await pb.buildAll();
      },
      resolveId: {
        filter: { id: /^(?!\.\.?\/|\/)[^/]|^virtual:vite-fuse/ },
        handler(source, importer, options) {
          return pb.resolveImport(source, importer, options, this as unknown as RolldownPluginContext);
        },
      },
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
}
