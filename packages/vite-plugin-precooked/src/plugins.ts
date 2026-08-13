import type { TransitivePackagesDecision, TransitivePackagesOption } from "./define-bundles-types.ts";
import { buildIntrinsicsBanner, intrinsicsRuntime } from "./intrinsics.ts";
import { INTRINSICS_CODE_RE, INTRINSICS_FILE_RE, isCjsSource } from "./path-utils.ts";

/** Native rust MagicString ctor (`RolldownMagicString`), when available. */
type MagicStringCtor = new (source: string) => { prepend(content: string): unknown };

export function buildIntrinsicsPlugin(MagicString?: MagicStringCtor | undefined) {
  return {
    name: "vite-plugin-precooked:intrinsics",
    transform: {
      // Both filters run in rust pre-handler; `code` skips files with no intrinsic
      // tokens. Banner returns null for comment-only matches (the `!== null` guard).
      filter: { id: INTRINSICS_FILE_RE, code: INTRINSICS_CODE_RE },
      handler(code: string, id: string): { code: unknown; map?: null } | null {
        const banner = buildIntrinsicsBanner(code, id, isCjsSource(id, undefined));
        if (banner === null) {
          return null;
        }
        if (MagicString) {
          const ms = new MagicString(code);
          ms.prepend(banner);
          return { code: ms };
        }
        return { code: banner + code, map: null };
      },
    },
    intro: () => intrinsicsRuntime,
  };
}

/** Static fallback when `transitivePackages` isn't a callback. */
function staticTransitiveDecision(opt: TransitivePackagesOption | undefined): TransitivePackagesDecision {
  return opt === "bundle" ? "bundle" : "external";
}

/** Windows drive-letter prefix: `C:\` or `C:/`. */
const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;

interface ResolveIdCtx {
  resolve(source: string, importer?: string, options?: { skipSelf?: boolean }): Promise<{ id: string } | null>;
}

export interface BuildExternalsPluginOptions {
  internalSpecifiers: ReadonlySet<string>;
  perBundle: TransitivePackagesOption | undefined;
  handleLevel: TransitivePackagesOption | undefined;
  /**
   * Populated with every id externalized during the build. The merge plugin's
   * single-pass graph walk consults it to skip externals — `this.load` on an
   * external id hangs, and externals resolve to absolute paths indistinguishable
   * from internal source files.
   */
  externalIds?: Set<string> | undefined;
}

/**
 * Externals plugin. Decision precedence (high → low):
 * 1. Internal: declared bundle entries.
 * 2. External: `node:*` built-ins.
 * 3. Per-bundle `transitivePackages` callback (if function).
 * 4. Handle-level `transitivePackages` callback (if function).
 * 5. Static fallback (per-bundle ?? handle-level ?? "external").
 */
export function buildExternalsPlugin(opts: BuildExternalsPluginOptions) {
  const { internalSpecifiers, perBundle, handleLevel, externalIds } = opts;
  const cb1 = typeof perBundle === "function" ? perBundle : undefined;
  const cb2 = typeof handleLevel === "function" ? handleLevel : undefined;
  const staticIsExternal = staticTransitiveDecision(perBundle ?? handleLevel) === "external";

  return {
    name: "vite-plugin-precooked:externals",
    resolveId: {
      // Excluded in rust: relative (`./`, `../`), absolute (`/`), virtual
      // (`\0`). Only bare + `node:*` specifiers reach the handler.
      filter: { id: { exclude: /^[./\0]/ } },
      async handler(this: ResolveIdCtx, source: string, importer: string | undefined) {
        if (internalSpecifiers.has(source)) {
          return null;
        }
        if (source.startsWith("node:")) {
          externalIds?.add(source);
          return { id: source, external: true };
        }
        if (cb1) {
          const decision = await cb1(source, importer);
          if (decision === "external") {
            return externalize(this, source, importer, externalIds);
          }
          if (decision === "bundle") {
            return null;
          }
        }
        if (cb2) {
          const decision = await cb2(source, importer);
          if (decision === "external") {
            return externalize(this, source, importer, externalIds);
          }
          if (decision === "bundle") {
            return null;
          }
        }
        return staticIsExternal ? externalize(this, source, importer, externalIds) : null;
      },
    },
  };
}

/**
 * Externalize `source` against the **importer's** location — a bare external
 * anchors at the bundle dir and can hit a different copy (e.g. jsdom's nested
 * `whatwg-mimetype@5` vs top-level `@3`). Falls back to the bare specifier.
 */
async function externalize(
  ctx: ResolveIdCtx,
  source: string,
  importer: string | undefined,
  externalIds: Set<string> | undefined
): Promise<{ id: string; external: true }> {
  if (importer !== undefined) {
    // `skipSelf` is load-bearing, not decoration: this hook externalizes every
    // bare specifier, so re-entering it would recurse forever. Rolldown defaults
    // it to true, but nothing that guards an infinite loop should rely on a default.
    const resolved = await ctx.resolve(source, importer, { skipSelf: true });
    const id = resolved?.id;
    // Absolute id: POSIX `/…` (incl. `//`-UNC), a Windows drive `C:\…`, or a
    // `\\server\share` UNC path (leading `\\`, charCode 92).
    if (
      id !== undefined &&
      (id.charCodeAt(0) === 47 /* '/' */ ||
        (id.charCodeAt(0) === 92 /* '\' */ && id.charCodeAt(1) === 92) ||
        WIN_DRIVE_RE.test(id))
    ) {
      externalIds?.add(id);
      return { id, external: true };
    }
  }
  externalIds?.add(source);
  return { id: source, external: true };
}
