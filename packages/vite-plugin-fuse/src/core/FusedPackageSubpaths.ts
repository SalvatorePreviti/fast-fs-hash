import type { Plugin, Rollup } from "vite";
import { eventTypes } from "../events";
import type { LoadBundleResult, SubpathExportInfo } from "../types";
import { isIdentifier } from "../utils/utils";
import { escapeRegex } from "./externals";
import type { FusedPackage } from "./FusedPackage";

/**
 * Manages subpath export state and the Rollup bundling plugin for a package.
 *
 * Holds:
 * - {@link subpaths} — resolved subpath exports (including the main entry).
 * - {@link subpathMap} — lookup from import specifier -> SubpathExportInfo.
 * - {@link proxyCache} — in-memory cache of generated proxy module result objects.
 * - {@link subpathFilter} — optional filter limiting which subpaths are allowed.
 * - {@link plugin} — Rollup plugin that appends re-exports during builds.
 *
 * The plugin:
 * 1. Pre-discovers each subpath's exports via `this.load()` in `transform` for live-binding support.
 * 2. Appends individual prefixed re-exports AND `export * as __vf$N` to the entry.
 * 3. Collects the authoritative export list in `buildEnd`.
 *
 * Hook methods are `protected` so subclasses can override individual steps.
 */
export class FusedPackageSubpaths {
  /** The bundled package this instance operates on. */
  public readonly pkg: FusedPackage;

  /**
   * Resolved subpath exports, including the main entry (populated during package resolution).
   */
  public subpaths: SubpathExportInfo[] = [];

  /**
   * Map from subpath import specifier -> SubpathExportInfo.
   */
  public subpathMap: Map<string, SubpathExportInfo> = new Map();

  /**
   * When subpaths is a string array, only these subpath suffixes are allowed.
   * `null` means all subpaths are allowed (subpaths === true).
   */
  public readonly subpathFilter: ReadonlySet<string> | null;

  /**
   * In-memory cache of generated proxy module results keyed by import specifier.
   * Avoids re-generating and re-allocating objects on every `loadBundle()` call.
   * Cleared whenever a watch-mode rebuild completes.
   */
  public proxyCache: Map<string, LoadBundleResult> = new Map();

  /**
   * The Vite/Rollup `Plugin` object whose hooks delegate to this instance.
   */
  public readonly plugin: Plugin;

  public constructor(pkg: FusedPackage, subpathFilter: ReadonlySet<string> | null) {
    this.pkg = pkg;
    this.subpathFilter = subpathFilter;
    this.plugin = this.createPlugin();
  }

  /**
   * Resets subpath export metadata so it's re-collected on next build.
   * Called during package rebuild/dispose.
   */
  public resetExportMetadata(): void {
    for (const sub of this.subpaths) {
      sub.exportNames = [];
      sub.hasDefaultExport = false;
      sub.liveBindingExports = [];
    }
    this.proxyCache.clear();
  }

  /** Creates the Vite `Plugin` adapter. */
  protected createPlugin(): Plugin {
    const self = this;
    // Transform only fires for the package's main entry point — pin an
    // exact-match filter so rolldown skips all other modules at the native
    // layer before our handler is even called.
    const entryIdFilter = new RegExp("^" + escapeRegex(this.pkg.resolvedEntryPoint) + "$");
    return {
      name: "vf-subpath-bundling",
      transform: {
        filter: { id: entryIdFilter },
        handler(this: Rollup.PluginContext, code: string, id: string) {
          return self.transform(this, code, id);
        },
      },
      buildEnd(this: Rollup.PluginContext, error?: Error) {
        self.buildEnd(this, error);
      },
    } as Plugin;
  }

  /** Transform hook: appends subpath re-exports to the entry module. */
  protected async transform(
    ctx: Rollup.PluginContext,
    code: string,
    id: string
  ): Promise<{ code: string; map: null } | undefined> {
    if (id !== this.pkg.resolvedEntryPoint) {
      return undefined;
    }

    await this.preloadExports(ctx);

    let suffix = "";
    for (let i = 1, len = this.subpaths.length; i < len; ++i) {
      suffix += this.buildReexportLines(this.subpaths[i]);
    }
    if (suffix.length === 0) {
      return undefined;
    }
    return { code: code + "\n" + suffix, map: null };
  }

  /** BuildEnd hook: collects authoritative export metadata for all subpaths and the main entry. */
  protected buildEnd(ctx: Rollup.PluginContext, error?: Error): void {
    if (error) {
      return;
    }
    const { subpaths } = this;
    for (let i = 0, len = subpaths.length; i < len; ++i) {
      const sub = subpaths[i];
      const meta = this.collectModuleExports(ctx, sub.entryPoint);
      if (meta) {
        sub.exportNames = meta.exportNames;
        sub.hasDefaultExport = meta.hasDefaultExport;
      }
    }
  }

  /** Eagerly loads each subpath module in parallel so Rollup populates ModuleInfo.exports. */
  protected async preloadExports(ctx: Rollup.PluginContext): Promise<void> {
    const { subpaths } = this;
    const len = subpaths.length;
    if (len <= 1) {
      return;
    }
    const promises = new Array<Promise<void>>(len - 1);
    for (let i = 1; i < len; ++i) {
      const sub = subpaths[i];
      promises[i - 1] = ctx.load({ id: sub.entryPoint }).then(
        (loaded) => {
          const exports = loaded.exports;
          if (exports) {
            sub.liveBindingExports =
              (loaded as { hasDefaultExport?: boolean }).hasDefaultExport && !exports.includes("default") ? exports.concat("default") : exports.slice();
          }
        },
        (err) => {
          this.pkg.emit(new eventTypes.SubpathPreloadFailedEvent(this.pkg.owner, this.pkg, sub.specifier, err));
        }
      );
    }
    await Promise.all(promises);
  }

  /** Builds re-export suffix lines for a single subpath entry point. Returns concatenated lines. */
  protected buildReexportLines(sub: SubpathExportInfo): string {
    const entryRef = JSON.stringify(sub.entryPoint);
    const nsKey = sub.namespaceKey;
    let result = "";

    let liveNamedExports = "";
    let hasLiveDefault = false;
    const bindings = sub.liveBindingExports;
    for (let i = 0, len = bindings.length; i < len; ++i) {
      const n = bindings[i];
      if (n === "default") {
        hasLiveDefault = true;
      } else if (isIdentifier(n)) {
        if (liveNamedExports.length > 0) {
          liveNamedExports += ", ";
        }
        liveNamedExports += n + " as " + nsKey + "$" + n;
      }
    }

    if (liveNamedExports.length > 0) {
      result += "export { " + liveNamedExports + " } from " + entryRef + ";\n";
    }
    if (hasLiveDefault) {
      result += "export { default as " + nsKey + "$default } from " + entryRef + ";\n";
    }
    result += "export * as " + nsKey + " from " + entryRef + ";\n";

    return result;
  }

  /** Collects export metadata from Rollup's module info for a single module. */
  protected collectModuleExports(
    ctx: Rollup.PluginContext,
    moduleId: string
  ): { exportNames: string[]; hasDefaultExport: boolean } | null {
    try {
      const info = ctx.getModuleInfo(moduleId);
      if (info) {
        const exportNames = info.exports ? info.exports.slice() : [];
        return {
          exportNames,
          // Some bundlers (e.g. rolldown) may not set hasDefaultExport correctly
          // even when 'default' is in the exports array. Derive from both sources.
          hasDefaultExport: ((info as { hasDefaultExport?: boolean }).hasDefaultExport ?? false) || exportNames.includes("default"),
        };
      }
    } catch (err) {
      this.pkg.emit(new eventTypes.ExportMetadataFailedEvent(this.pkg.owner, this.pkg, moduleId, err));
    }
    return null;
  }
}
