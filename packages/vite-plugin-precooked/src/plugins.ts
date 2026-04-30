/**
 * Internal rolldown plugins applied to every precooked bundle build:
 *
 *   - {@link buildIntrinsicsPlugin} rewrites `__dirname`, `__filename`,
 *     `import.meta.*`, and bare `require` per source file so each
 *     bundled module sees its original on-disk path. See `intrinsics.ts`
 *     for the full design.
 *
 *   - {@link buildExternalsPlugin} routes every transitive specifier
 *     through the bundle's `transitivePackages` decision (callback or
 *     static fallback), externalizing with absolute-path rewriting so
 *     version-sensitive deps resolve to the same copy the source
 *     intended.
 */

import type { TransitivePackagesDecision, TransitivePackagesOption } from "./index.ts";
import { buildIntrinsicsBanner, buildIntrinsicsRuntime } from "./intrinsics.ts";
import { INTRINSICS_FILE_RE, isCjsSource } from "./path-utils.ts";

export function buildIntrinsicsPlugin() {
  return {
    name: "vite-plugin-precooked:intrinsics",
    transform: {
      filter: { id: INTRINSICS_FILE_RE },
      handler(code: string, id: string): { code: string; map: null } | null {
        const banner = buildIntrinsicsBanner(code, id, isCjsSource(id, undefined));
        return banner !== null ? { code: banner + code, map: null } : null;
      },
    },
    intro: () => buildIntrinsicsRuntime({ isCjsOutput: false, platform: "node" }),
  };
}

/**
 * Resolve a {@link TransitivePackagesOption} static value to a concrete
 * decision. Callbacks are NOT consulted here — they're called separately
 * (async-capable) by the externals plugin. Default (undefined / function /
 * "external") → external; only the explicit "auto"/"bundle" strings flip
 * to bundle-inline.
 */
export function staticTransitiveDecision(opt: TransitivePackagesOption | undefined): TransitivePackagesDecision {
  if (opt === "auto" || opt === "bundle") {
    return "bundle";
  }
  return "external";
}

/** Subset of rolldown's PluginContext we use inside `resolveId`. */
interface ResolveIdCtx {
  resolve(source: string, importer?: string, options?: { skipSelf?: boolean }): Promise<{ id: string } | null>;
}

export interface BuildExternalsPluginOptions {
  internalSpecifiers: ReadonlySet<string>;
  perBundle: TransitivePackagesOption | undefined;
  handleLevel: TransitivePackagesOption | undefined;
}

/**
 * Build the externals-decision plugin. Async-capable so user-provided
 * `TransitivePackagesResolver` callbacks can be async. Decision
 * precedence (high → low):
 *
 *   1. Always-internal: relative / absolute / virtual ids and the user's
 *      declared bundle entries.
 *   2. Always-external: `node:*` built-ins.
 *   3. Per-bundle `transitivePackages` callback if present.
 *   4. Handle-level `transitivePackages` callback if present.
 *   5. Per-bundle static value, else handle-level static value, else
 *      `"external"` (the default).
 */
export function buildExternalsPlugin(opts: BuildExternalsPluginOptions) {
  const { internalSpecifiers, perBundle, handleLevel } = opts;

  /**
   * Externalize a bare specifier while preserving the **importer's**
   * resolution context.
   *
   * Returning `{ id: "whatwg-mimetype", external: true }` would emit
   * `__require("whatwg-mimetype")` in the bundle — which is anchored at
   * the bundle file's location and could resolve to a *different copy*
   * than what the source code intended (e.g. jsdom ships its own nested
   * `whatwg-mimetype@5`; a top-level `@3` would shadow it from the
   * bundle's path).
   *
   * Instead we resolve the specifier NOW, against the importer's source
   * directory, and emit a runtime `__require("/abs/path/...")`. Node's
   * `createRequire` resolves absolute paths trivially regardless of the
   * caller location, so we get the exact version the source code expects.
   *
   * Falls back to the bare specifier if resolution fails (the runtime
   * loader will surface a clear MODULE_NOT_FOUND error).
   */
  async function externalizePreservingResolution(
    ctx: ResolveIdCtx,
    source: string,
    importer: string | undefined
  ): Promise<{ id: string; external: true }> {
    if (importer) {
      const resolved = await ctx.resolve(source, importer, { skipSelf: true });
      if (
        resolved &&
        typeof resolved.id === "string" &&
        (resolved.id.startsWith("/") || /^[A-Za-z]:[\\/]/.test(resolved.id))
      ) {
        return { id: resolved.id, external: true };
      }
    }
    return { id: source, external: true };
  }

  return {
    name: "vite-plugin-precooked:externals",
    resolveId: {
      // Exclude in rust the ids that always fall through to default
      // resolution: relative paths (`./`, `../`), absolute paths (`/`),
      // and virtual ids (`\0...`). Bare specifiers + `node:*` reach our
      // handler. This avoids a JS round-trip for every internal source
      // file rolldown encounters while traversing the dep graph.
      filter: { id: { exclude: /^[./\0]/ } },
      async handler(this: ResolveIdCtx, source: string, importer: string | undefined) {
        // The user's declared bundle entries are internal even when bare.
        if (internalSpecifiers.has(source)) {
          return null;
        }
        // Node built-ins are always external (no resolution needed).
        if (source.startsWith("node:")) {
          return { id: source, external: true };
        }

        // Per-bundle callback wins; then handle-level callback.
        for (const opt of [perBundle, handleLevel]) {
          if (typeof opt === "function") {
            const decision = await opt(source, importer);
            if (decision === "external") {
              return externalizePreservingResolution(this, source, importer);
            }
            if (decision === "bundle") {
              return null;
            }
          }
        }

        // Static fallback (per-bundle then handle-level).
        const staticDecision = staticTransitiveDecision(perBundle ?? handleLevel);
        if (staticDecision === "external") {
          return externalizePreservingResolution(this, source, importer);
        }
        return null;
      },
    },
  };
}
