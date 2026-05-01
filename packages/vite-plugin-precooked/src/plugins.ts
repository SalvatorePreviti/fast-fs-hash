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
 * decision. Callbacks aren't consulted here — they're called separately
 * (async-capable) by the externals plugin. Default → external; only
 * "auto"/"bundle" flip to bundle-inline.
 */
export function staticTransitiveDecision(opt: TransitivePackagesOption | undefined): TransitivePackagesDecision {
  return opt === "auto" || opt === "bundle" ? "bundle" : "external";
}

/** Windows drive-letter prefix: `C:\` or `C:/`. */
const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;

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
 *   5. Static fallback (per-bundle else handle-level else `"external"`).
 */
export function buildExternalsPlugin(opts: BuildExternalsPluginOptions) {
  const { internalSpecifiers, perBundle, handleLevel } = opts;
  // Precompute everything that doesn't depend on the per-call `source`.
  // The handler runs once per bare/`node:` specifier across rolldown's
  // entire dep traversal — for jsdom-class builds that's hundreds of
  // calls; pre-extracting callbacks + static decision shaves work off
  // every one.
  const cb1 = typeof perBundle === "function" ? perBundle : undefined;
  const cb2 = typeof handleLevel === "function" ? handleLevel : undefined;
  const staticIsExternal = staticTransitiveDecision(perBundle ?? handleLevel) === "external";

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
        // User's declared bundle entries are internal even when bare.
        if (internalSpecifiers.has(source)) {
          return null;
        }
        // Node built-ins are always external (no resolution needed).
        if (source.startsWith("node:")) {
          return { id: source, external: true };
        }

        // Per-bundle callback wins, then handle-level callback. Both are
        // pre-extracted so we don't re-typecheck the option per call.
        if (cb1) {
          const decision = await cb1(source, importer);
          if (decision === "external") {
            return externalize(this, source, importer);
          }
          if (decision === "bundle") {
            return null;
          }
        }
        if (cb2) {
          const decision = await cb2(source, importer);
          if (decision === "external") {
            return externalize(this, source, importer);
          }
          if (decision === "bundle") {
            return null;
          }
        }

        // Static fallback — `staticIsExternal` was decided once at plugin
        // construction; no per-call work to recompute it.
        return staticIsExternal ? externalize(this, source, importer) : null;
      },
    },
  };
}

/**
 * Externalize `source` while preserving the **importer's** resolution
 * context. A bare external would emit `__require("whatwg-mimetype")`
 * anchored at the bundle file's location, which can resolve to a
 * different copy than the source intended (e.g. jsdom's nested
 * `whatwg-mimetype@5` vs a top-level `@3`). We resolve NOW against
 * the importer's directory and emit `__require("/abs/path/...")` so
 * version-sensitive deps land where the source expects.
 *
 * Falls back to the bare specifier if resolution fails — the runtime
 * loader surfaces a clear MODULE_NOT_FOUND error.
 *
 * Hoisted out of the closure so V8 doesn't reinstantiate it per
 * `buildExternalsPlugin` call.
 */
async function externalize(
  ctx: ResolveIdCtx,
  source: string,
  importer: string | undefined
): Promise<{ id: string; external: true }> {
  if (importer !== undefined) {
    const resolved = await ctx.resolve(source, importer, { skipSelf: true });
    const id = resolved?.id;
    if (id !== undefined && (id.charCodeAt(0) === 47 /* '/' */ || WIN_DRIVE_RE.test(id))) {
      return { id, external: true };
    }
  }
  return { id: source, external: true };
}
