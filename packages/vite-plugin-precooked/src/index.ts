import { readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { digestString, FileHashCache, findCommonRootPath } from "fast-fs-hash";
import type { RolldownOptions } from "rolldown";
import { VERSION as ROLLDOWN_VERSION, rolldown } from "rolldown";
import { ResolverFactory } from "rolldown/experimental";
import type { Plugin } from "vite";
import { buildIntrinsicsBanner, buildIntrinsicsRuntime, INTRINSICS_DEFINE } from "./intrinsics";

/**
 * Bumped when the on-disk cache format changes. Forces all caches to
 * regenerate when this differs.
 */
const CACHE_VERSION = 1;

/**
 * Customize the rolldown configuration for one bundle.
 *
 * Receives the defaults precooked computed (input, externals, format,
 * sourcemaps). Returns the final RolldownOptions to use. The function
 * has full power: it can replace, extend, or wrap any field.
 */
export type RolldownConfigure = (defaults: RolldownOptions) => RolldownOptions;

/**
 * Subpath resolution for a bundle.
 *
 * - `true` (default): every entry whose package has an `exports` field
 *   contributes all of its declared subpaths. `pkg/sub` resolves into the
 *   bundle.
 * - `false`: no subpath resolution. Only the explicit `entries` keys
 *   resolve. Imports of `pkg/sub` fall through to vite.
 * - `string[]`: only the listed subpath suffixes (without leading `./`)
 *   are honored. E.g. `["math", "strings"]`.
 */
export type SubpathsOption = boolean | readonly string[];

/**
 * Extra values mixed into the cache fingerprint. Pass anything that affects
 * the bundle output but isn't visible in the source files — e.g. environment
 * variables your configurer reads, build-mode flags, secrets-derived defines.
 *
 * - `string`: hashed directly.
 * - `string[]`: hashed in order (encoding is array-stable).
 * - `Record<string,string>`: hashed with sorted keys (key order doesn't matter).
 */
export type ExtraFingerprint = string | readonly string[] | Record<string, string>;

export interface PrecookedBundleConfig {
  /** Identifier used for diagnostics and virtual module ids. Must be unique within a handle. */
  name: string;
  /**
   * Map of bare import specifier -> entry file path.
   * Multiple entries are bundled together; rolldown dedupes shared dependencies.
   * Multiple specifiers can point to the same entry (alias).
   */
  entries: Record<string, string>;
  /**
   * Subpath resolution. See {@link SubpathsOption}. Default `true`.
   */
  subpaths?: SubpathsOption | undefined;
  /**
   * Preserve per-file path intrinsics: `__dirname`, `__filename`,
   * `import.meta.url`, `import.meta.dirname`, `import.meta.filename`,
   * `import.meta.resolve`, and bare `require`. Each source file sees the
   * intrinsics resolved against its original on-disk path even after
   * bundling. Default `true`.
   *
   * Set to `false` to skip the rewriter entirely. Bundled code then sees
   * intrinsics as rolldown emits them (typically resolved against the
   * output chunk, not the source files). Saves a small amount of build
   * work and bundle size; only safe for packages that don't reference
   * any of those intrinsics or are tolerant of seeing a single shared
   * value across all their source files.
   */
  preservePaths?: boolean | undefined;
  /**
   * Customize the rolldown options used to build this bundle.
   * Composes after the handle-level `rolldown` (if any).
   */
  rolldown?: RolldownConfigure | undefined;
  /**
   * Disable disk caching for this bundle. Default `true` (cache enabled).
   * The cache is keyed by hashes of entry source files plus the package.json
   * of each entry's owning package; if those don't change, the bundle is
   * loaded from disk instead of rebuilt.
   */
  cache?: boolean | undefined;
  /**
   * Optional opaque salt mixed into the cache key. Use when a custom rolldown
   * configurer changes behavior in a way that depends on values the plugin
   * cannot see (e.g. environment variables). Different salts → different
   * cache entries.
   */
  cacheKey?: string | undefined;
  /**
   * Override the cache filename for this bundle. By default the cache
   * filename includes a fingerprint hex suffix, so distinct configurations
   * coexist on disk (`<name>.<hex16>.fsh`).
   *
   * Setting this to a string disables fingerprint-suffixing for this
   * bundle — the cache file lives at `<cacheDir>/<cacheFile>` and gets
   * overwritten when inputs change. The fingerprint inside the file
   * still drives invalidation; only the filename is fixed.
   *
   * Use this when you want a single stable cache file (e.g. for CI
   * artifact upload, predictable rsync targets) and accept that
   * switching configurations will overwrite each other.
   */
  cacheFile?: string | undefined;
  /**
   * Extra values mixed into this bundle's fingerprint. See {@link ExtraFingerprint}.
   * Composes with the handle-level `extraFingerprint` (handle first, then per-bundle).
   */
  extraFingerprint?: ExtraFingerprint | undefined;
}

export interface DefinePrecookedBundlesOptions {
  /**
   * Customize the rolldown options for every bundle in this handle.
   * Applied before each bundle's own `rolldown` configurer.
   */
  rolldown?: RolldownConfigure | undefined;
  /**
   * Directory where cached bundle files are written. Default
   * `node_modules/.vite/precooked/` relative to the current working
   * directory at handle construction.
   */
  cacheDir?: string | undefined;
  /**
   * Extra values mixed into every bundle's fingerprint. See {@link ExtraFingerprint}.
   * Applied before the per-bundle `extraFingerprint`.
   */
  extraFingerprint?: ExtraFingerprint | undefined;
}

/**
 * Per-subpath export metadata collected during the build via
 * `this.getModuleInfo(entry).exports`. Used to generate selective
 * re-export proxies that expose only the names a given subpath provides.
 */
interface SubpathInfo {
  /** Names this subpath's entry exports (excluding `default`). */
  exports: string[];
  /**
   * Name in the merged bundle's surface that holds this entry's default
   * export, or `null` if the entry has no default. `export *` does NOT
   * re-export `default`, so the merge plugin emits `export { default as <X> }`
   * per-entry to lift each default into a renamed slot. Proxies then
   * re-export that slot back as `default`.
   */
  defaultName: string | null;
}

interface BuiltBundle {
  name: string;
  /** Source code of the merged bundle (one chunk for everything). */
  mergedCode: string;
  /** Source map as a JSON string for the merged chunk, or null. */
  mergedMap: string | null;
  /**
   * Per-specifier export info. The key is the bare specifier as the user
   * declared it (e.g. `@scope/pkg`, `@scope/pkg/sub`). The value is the
   * set of names that specifier exposes via the merged bundle.
   */
  subpaths: Map<string, SubpathInfo>;
}

/**
 * A set of precooked bundle definitions returned by {@link definePrecookedBundles}.
 *
 * The handle owns the build lifecycle: each bundle is built lazily and at
 * most once, even if the handle is referenced by multiple vite plugin
 * instances (e.g. multiple vitest workspace projects). This makes the
 * disk cache key stable and avoids duplicating work or memory across
 * projects that share bundles.
 */
export interface PrecookedBundlesHandle {
  /** Distinct identity object used by the plugin to look up state. */
  readonly id: symbol;
  /** Bundle definitions in declaration order. */
  readonly bundles: readonly PrecookedBundleConfig[];
  /** Internal: get-or-build a bundle by name. Returns the same Promise on repeated calls. */
  readonly _resolve: (name: string) => Promise<BuiltBundle>;
  /** Internal: list of bundle names in declaration order. */
  readonly _names: readonly string[];
  /**
   * Internal: declared specifier keys across all bundles, in declaration order.
   * Used to build the resolveId regex filter at plugin construction. The filter
   * is loose: it accepts any deep path under a declared key. Subpaths discovered
   * during the async build are validated by the resolveId handler against the
   * resolution map (populated by configResolved), not by the filter.
   */
  readonly _declaredKeys: readonly string[];
}

export interface PrecookedOptions {
  /**
   * Bundles to make available in this project.
   *
   * Pass a handle from {@link definePrecookedBundles} to share builds
   * across projects (recommended for vitest workspaces). Or pass an
   * array directly for the single-project case — precooked will create
   * an internal handle scoped to this plugin instance.
   */
  bundles: PrecookedBundlesHandle | readonly PrecookedBundleConfig[];
}

const VIRTUAL_PREFIX = "virtual:precook:";

/** Files the intrinsics rewriter applies to. */
const INTRINSICS_FILE_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/;
/** Extensions that are unambiguously CJS regardless of package.json `type`. */
const CJS_EXTENSIONS = new Set([".cjs", ".cts"]);
/** Extensions that are unambiguously ESM. */
const ESM_EXTENSIONS = new Set([".mjs", ".mts", ".tsx", ".jsx"]);

/**
 * Determine whether `entryPoint` should be treated as CJS for intrinsics
 * banner generation. Extension wins; otherwise fall back to package
 * `type` field. ("commonjs" / undefined → CJS, "module" → ESM).
 */
function isCjsSource(entryPoint: string, packageType: string | undefined): boolean {
  const ext = extname(entryPoint).toLowerCase();
  if (CJS_EXTENSIONS.has(ext)) {
    return true;
  }
  if (ESM_EXTENSIONS.has(ext)) {
    return false;
  }
  return packageType !== "module";
}

/**
 * Declare a stable set of precooked bundles. Returns a handle that can
 * be passed to one or more {@link precooked} plugin instances.
 *
 * Pure synchronous validation only — does not read package.json, does
 * not run the resolver, does not start any builds. All async work
 * (subpath enumeration, rolldown build) happens lazily inside the
 * handle's `_resolve(name)` and is awaited by the plugin's
 * `configResolved` hook.
 */
export function definePrecookedBundles(
  bundles: readonly PrecookedBundleConfig[],
  options: DefinePrecookedBundlesOptions = {}
): PrecookedBundlesHandle {
  if (bundles.length === 0) {
    throw new Error("definePrecookedBundles: must declare at least one bundle");
  }
  const seen = new Set<string>();
  for (const b of bundles) {
    if (seen.has(b.name)) {
      throw new Error(`definePrecookedBundles: duplicate bundle name "${b.name}"`);
    }
    seen.add(b.name);
    if (Object.keys(b.entries).length === 0) {
      throw new Error(`definePrecookedBundles: bundle "${b.name}" has no entries`);
    }
  }

  const inflight = new Map<string, Promise<BuiltBundle>>();
  const byName = new Map(bundles.map((b) => [b.name, b] as const));
  const declaredKeys = bundles.flatMap((b) => Object.keys(b.entries));
  const cacheDir = options.cacheDir ?? join(process.cwd(), "node_modules/.vite/precooked");

  // Lazily-constructed resolver shared across all bundles in this handle.
  let resolver: ResolverFactory | undefined;
  const getResolver = (): ResolverFactory => {
    if (!resolver) {
      resolver = new ResolverFactory();
    }
    return resolver;
  };

  return {
    id: Symbol("PrecookedBundlesHandle"),
    bundles,
    _names: bundles.map((b) => b.name),
    _declaredKeys: declaredKeys,
    _resolve(name: string): Promise<BuiltBundle> {
      let p = inflight.get(name);
      if (p) {
        return p;
      }
      const cfg = byName.get(name);
      if (!cfg) {
        throw new Error(`precooked: unknown bundle "${name}" in handle`);
      }
      p = (async () => {
        const expanded = await expandSubpaths(cfg, getResolver());
        if (expanded.cache === false) {
          return buildBundle(expanded, options.rolldown);
        }
        return resolveWithCache(expanded, cacheDir, options.rolldown, options.extraFingerprint);
      })();
      inflight.set(name, p);
      return p;
    },
  };
}

export function precooked(options: PrecookedOptions): Plugin {
  const handle = isHandle(options.bundles) ? options.bundles : definePrecookedBundles(options.bundles);

  // Per-plugin-instance resolution state. Built during configResolved
  // by awaiting the handle's bundles. The handle dedupes the actual builds.
  const resolutionByName = new Map<string, BuiltBundle>();

  // Loose filter: matches any specifier whose head segment matches a declared
  // key, plus our own virtual ids (so the proxy modules' import of the merged
  // virtual id passes through here and we can mark it self-resolved). The
  // filter's job is to skip the universe of unrelated imports cheaply in rust;
  // precision within our scope is the handler's job.
  const keysAlt = handle._declaredKeys.map(escapeRegex).join("|");
  const resolveIdFilter =
    handle._declaredKeys.length > 0
      ? new RegExp(`^(?:(?:${keysAlt})(?:/[^?#]*)?|virtual:precook:)`)
      : /^virtual:precook:/;

  return {
    name: "vite-plugin-precooked",
    enforce: "pre",

    async configResolved() {
      for (const name of handle._names) {
        const built = await handle._resolve(name);
        resolutionByName.set(name, built);
      }
    },

    resolveId: {
      filter: { id: resolveIdFilter },
      handler(source) {
        // 1. Our own virtual ids (proxies and the merged module) resolve to
        //    themselves so we own the load step.
        if (source.startsWith(VIRTUAL_PREFIX)) {
          return source;
        }
        // 2. Declared specifiers are routed to per-subpath proxy virtual ids.
        //    The proxy's load handler emits a small `export { ... } from <merged>`
        //    re-export shim.
        for (const [bundleName, built] of resolutionByName) {
          if (built.subpaths.has(source)) {
            return proxyVirtualId(bundleName, source);
          }
        }
        return null;
      },
    },

    load: {
      filter: { id: /^virtual:precook:/ },
      handler(id) {
        // Two kinds of virtual ids reach this handler:
        //   1. The merged bundle id `virtual:precook:<bundleName>:__merged__`
        //      → return the merged code + map.
        //   2. A per-subpath proxy id `virtual:precook:<bundleName>:proxy:<specifier>`
        //      → return generated re-export code into the merged id.
        const parsed = parseVirtualId(id);
        if (!parsed) {
          return null;
        }
        const built = resolutionByName.get(parsed.bundleName);
        if (!built) {
          return null;
        }
        if (parsed.kind === "merged") {
          return built.mergedMap === null ? built.mergedCode : { code: built.mergedCode, map: built.mergedMap };
        }
        // kind === "proxy"
        const sub = built.subpaths.get(parsed.specifier);
        if (!sub) {
          return null;
        }
        return generateProxyCode(parsed.bundleName, sub);
      },
    },
  };
}

/**
 * Parse `virtual:precook:<bundleName>:__merged__` or
 * `virtual:precook:<bundleName>:proxy:<specifier>` into its parts.
 */
function parseVirtualId(
  id: string
): { bundleName: string; kind: "merged" } | { bundleName: string; kind: "proxy"; specifier: string } | undefined {
  const rest = id.slice(VIRTUAL_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep < 0) {
    return undefined;
  }
  const bundleName = rest.slice(0, sep);
  const tail = rest.slice(sep + 1);
  if (tail === "__merged__") {
    return { bundleName, kind: "merged" };
  }
  if (tail.startsWith("proxy:")) {
    return { bundleName, kind: "proxy", specifier: tail.slice("proxy:".length) };
  }
  return undefined;
}

function proxyVirtualId(bundleName: string, specifier: string): string {
  return `${VIRTUAL_PREFIX}${bundleName}:proxy:${specifier}`;
}

function mergedVirtualId(bundleName: string): string {
  return `${VIRTUAL_PREFIX}${bundleName}:__merged__`;
}

/**
 * Generate the proxy module source for a single subpath. Re-exports only
 * the names the entry actually exposes, plus default if present. We emit
 * `export { name as name } from "<merged>"` rather than `export *` so
 * subpaths whose entry exposes a subset of the merged surface stay
 * isolated from each other.
 */
function generateProxyCode(bundleName: string, sub: SubpathInfo): string {
  const target = JSON.stringify(mergedVirtualId(bundleName));
  const lines: string[] = [];
  if (sub.exports.length > 0) {
    const names = sub.exports.filter((n) => n !== "default" && isIdentifier(n));
    if (names.length > 0) {
      lines.push(`export { ${names.join(", ")} } from ${target};`);
    }
  }
  if (sub.defaultName !== null) {
    // The merged module exposes this entry's default under a renamed slot
    // (e.g. `__precook_default_2`); re-export it back as `default` here.
    lines.push(`export { ${sub.defaultName} as default } from ${target};`);
  }
  if (lines.length === 0) {
    // Defensive fallback for entries whose export set is empty (rare; the
    // entry is probably side-effect-only). `import "specifier"` still works
    // because the import is evaluated against the proxy.
    lines.push(`import ${target};`);
  }
  return `${lines.join("\n")}\n`;
}

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
function isIdentifier(name: string): boolean {
  return IDENTIFIER_RE.test(name);
}

function isHandle(x: PrecookedOptions["bundles"]): x is PrecookedBundlesHandle {
  return !Array.isArray(x) && typeof x === "object" && x !== null && "id" in x && typeof x.id === "symbol";
}

/**
 * For each entry, walk to its package.json, enumerate the keys of its
 * `exports` field, and (subject to the bundle's `subpaths` option) add
 * additional specifier→entryPath pairs for every declared subpath.
 *
 * Resolution of each subpath to its on-disk file is delegated to rolldown's
 * `ResolverFactory`, which honors `exports` conditions, `imports` maps,
 * symlinks, and the rest of the Node resolution algorithm. We only read
 * `package.json` to enumerate the *keys* of `exports` — the resolver tells
 * us where each one points.
 *
 * Returns a new bundle config with the expanded entries map. The original
 * caller-provided entries always take precedence over discovered ones.
 */
async function expandSubpaths(
  config: PrecookedBundleConfig,
  resolver: ResolverFactory
): Promise<PrecookedBundleConfig> {
  const subpathsOpt: SubpathsOption = config.subpaths ?? true;
  if (subpathsOpt === false) {
    return config;
  }

  const allowList = Array.isArray(subpathsOpt) ? new Set(subpathsOpt) : null;
  const expanded: Record<string, string> = { ...config.entries };
  const tasks: Array<Promise<void>> = [];

  for (const [specifier, entryPath] of Object.entries(config.entries)) {
    const pkg = readNearestPackageJson(entryPath);
    if (!pkg || typeof pkg.json.exports !== "object" || pkg.json.exports === null) {
      continue;
    }
    const exportsField = pkg.json.exports as Record<string, unknown>;

    for (const exportKey of Object.keys(exportsField)) {
      if (exportKey === "." || !exportKey.startsWith("./")) {
        continue;
      }
      const subpathSuffix = exportKey.slice(2);
      if (allowList && !allowList.has(subpathSuffix)) {
        continue;
      }
      const subSpecifier = `${specifier}/${subpathSuffix}`;
      if (subSpecifier in expanded) {
        // Caller-provided entry wins.
        continue;
      }
      tasks.push(
        resolver.async(pkg.dir, subSpecifier).then((result) => {
          if (!result.error && result.path) {
            expanded[subSpecifier] = result.path;
          }
        })
      );
    }
  }

  await Promise.all(tasks);
  return { ...config, entries: expanded };
}

interface NearestPackageJson {
  dir: string;
  json: { exports?: unknown; main?: unknown; type?: unknown; name?: unknown };
}

function readNearestPackageJson(startFile: string): NearestPackageJson | undefined {
  let dir = dirname(startFile);
  for (;;) {
    try {
      const pkgPath = `${dir}/package.json`;
      const raw = readFileSync(pkgPath, "utf8");
      return { dir, json: JSON.parse(raw) };
    } catch {
      // not here, walk up
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/**
 * Detect whether a source file has a default export. We need this *before*
 * invoking rolldown so the merge module's `export { default as ... }` lines
 * only reference entries that actually have a default — otherwise rolldown
 * fails the build with MISSING_EXPORT.
 *
 * CJS sources always get a synthetic default from rolldown's CJS-to-ESM
 * converter (their `module.exports` becomes the default value).
 *
 * ESM sources are scanned for `export default`, `export { ... as default }`,
 * `export { default }`, and `export { default } from ...`. The scan is a
 * regex over source — robust enough for real-world packages but
 * deliberately not a full parse. False positives (e.g. inside a string or
 * comment) cause a build error users will see; false negatives lose the
 * default re-export silently.
 */
function detectHasDefault(entryPath: string): boolean {
  const ext = extname(entryPath).toLowerCase();
  if (CJS_EXTENSIONS.has(ext)) {
    return true;
  }
  if (!ESM_EXTENSIONS.has(ext)) {
    // Ambiguous extension (.js / .ts) — fall back to package.json type.
    const pkg = readNearestPackageJson(entryPath);
    if (pkg && pkg.json.type !== "module") {
      return true;
    }
  }
  let source: string;
  try {
    source = readFileSync(entryPath, "utf8");
  } catch {
    return false;
  }
  return DEFAULT_EXPORT_RE.test(source);
}

/**
 * Match the syntactic forms that introduce a `default` export in ESM:
 *   - `export default ...`
 *   - `export { foo as default }` (with optional whitespace, optional ` from "..." `)
 *   - `export { default }` (re-export of someone else's default)
 *   - `export { default as default }` (degenerate but legal)
 *   - `export * as default from "..."`
 */
const DEFAULT_EXPORT_RE = /\bexport\s+(?:default\b|\*\s+as\s+default\b|\{[^}]*\bdefault\b[^}]*\})/;

async function buildBundle(
  config: PrecookedBundleConfig,
  globalConfigure: RolldownConfigure | undefined
): Promise<BuiltBundle> {
  // Build a single rolldown bundle whose only input is a virtual module
  // that re-exports from every declared entry. Output is one merged chunk
  // containing all sources. Per-specifier proxies (generated lazily by the
  // vite plugin's load hook) re-export only the names each specifier owns.
  const specifiers = Object.keys(config.entries);
  const internalSpecifiers = new Set<string>(specifiers);
  const mergedInputId = `\0precooked-merged:${config.name}`;
  // De-duplicate entry paths but preserve declaration order.
  const uniqueEntryPaths: string[] = [];
  const seenPaths = new Set<string>();
  for (const entryPath of Object.values(config.entries)) {
    if (!seenPaths.has(entryPath)) {
      seenPaths.add(entryPath);
      uniqueEntryPaths.push(entryPath);
    }
  }

  const subpathInfo = new Map<string, SubpathInfo>();
  const preservePaths = config.preservePaths !== false;

  // Detect which entries have a default export *before* invoking rolldown.
  // The merge module's load handler runs before buildEnd; getModuleInfo isn't
  // available yet. Re-exporting `default` from an entry that doesn't have one
  // is a build-time error in rolldown, so we must know up front.
  //
  // A simple regex scan is good enough for real-world packages. CJS sources
  // always have a synthetic default (rolldown's CJS-to-ESM converter wraps
  // module.exports as default). ESM sources are scanned for `export default`,
  // `export { ... as default }`, or `export { default }` patterns.
  const entryHasDefault = new Map<string, boolean>();
  for (const entryPath of uniqueEntryPaths) {
    entryHasDefault.set(entryPath, detectHasDefault(entryPath));
  }

  // Stable name in the merged surface for each entry's default. Multiple
  // specifiers pointing at the same entry share this name.
  const entryDefaultName = new Map<string, string>();
  uniqueEntryPaths.forEach((entryPath, i) => {
    if (entryHasDefault.get(entryPath)) {
      entryDefaultName.set(entryPath, `__precook_default_${i}`);
    }
  });

  const mergePlugin = {
    name: "vite-plugin-precooked:merge",
    resolveId: {
      filter: { id: new RegExp(`^${escapeRegex(mergedInputId)}$`) },
      handler: (s: string) => s,
    },
    load: {
      filter: { id: new RegExp(`^${escapeRegex(mergedInputId)}$`) },
      handler: () => {
        // For each entry: re-export named symbols via `export *`, and lift
        // the default (if any) into a per-entry renamed slot. Proxies later
        // re-export that slot back as `default`.
        const lines: string[] = [];
        for (const entryPath of uniqueEntryPaths) {
          const target = JSON.stringify(entryPath);
          lines.push(`export * from ${target};`);
          const defaultName = entryDefaultName.get(entryPath);
          if (defaultName) {
            lines.push(`export { default as ${defaultName} } from ${target};`);
          }
        }
        return lines.join("\n");
      },
    },
    buildEnd(this: { getModuleInfo(id: string): { exports?: string[] } | null }) {
      // Collect each declared specifier's named exports from its entry's
      // ModuleInfo. Defaults come from the pre-build scan (entryDefaultName).
      for (const [specifier, entryPath] of Object.entries(config.entries)) {
        const info = this.getModuleInfo(entryPath);
        const all = info?.exports ?? [];
        const exports = all.filter((n) => n !== "default");
        const defaultName = entryDefaultName.get(entryPath) ?? null;
        subpathInfo.set(specifier, { exports, defaultName });
      }
    },
  };

  // Intrinsics rewriter — preserves per-file `__dirname`, `__filename`,
  // `import.meta.url`, etc. against each source file's original on-disk
  // path. See `intrinsics.ts` for the full design. Three pieces:
  //   1. transform.define maps __dirname/__filename/import.meta.* to
  //      property accesses on a per-file `__precook_meta` object.
  //   2. A per-file `transform` hook prepends the banner that declares
  //      `__precook_meta` for that file.
  //   3. An `intro` hook injects the runtime helper once per chunk.
  const intrinsicsPlugin = preservePaths
    ? {
        name: "vite-plugin-precooked:intrinsics",
        transform: {
          filter: { id: INTRINSICS_FILE_RE },
          handler(_code: string, _id: string): { code: string; map: null } | null {
            // Detection in the banner uses `code.includes(...)` — pass
            // the source through unchanged when no intrinsics are
            // present, otherwise prepend a single-line banner.
            const banner = buildIntrinsicsBanner(_code, _id, isCjsSource(_id, undefined));
            return banner !== null ? { code: banner + _code, map: null } : null;
          },
        },
        intro: () => buildIntrinsicsRuntime({ isCjsOutput: false, platform: "node" }),
      }
    : undefined;

  const plugins: RolldownOptions["plugins"] = intrinsicsPlugin ? [mergePlugin, intrinsicsPlugin] : [mergePlugin];

  const defaults: RolldownOptions = {
    input: mergedInputId,
    external: (id) => {
      if (id.startsWith(".") || id.startsWith("/") || id.startsWith("\0")) {
        return false;
      }
      if (internalSpecifiers.has(id)) {
        return false;
      }
      return true;
    },
    platform: "node",
    logLevel: "warn",
    plugins,
    output: {
      format: "esm",
      // Map travels separately through the load hook + cache; not embedded.
      sourcemap: true,
    },
  };
  if (preservePaths) {
    defaults.transform = { define: { ...INTRINSICS_DEFINE } };
  }

  let resolved = defaults;
  if (globalConfigure) {
    resolved = globalConfigure(resolved);
  }
  if (config.rolldown) {
    resolved = config.rolldown(resolved);
  }

  const { output: outputOptions, ...inputOptions } = resolved;
  if (Array.isArray(outputOptions)) {
    throw new Error(
      `vite-plugin-precooked: bundle "${config.name}" must return a single OutputOptions object, not an array`
    );
  }

  const bundle = await rolldown(inputOptions);
  const { output } = await bundle.generate(outputOptions ?? {});
  await bundle.close();

  // Find the single emitted chunk. With one input we expect exactly one
  // entry chunk. If a custom configurer added more inputs, we take the
  // first entry chunk and warn — but for the canonical path there's only
  // one chunk to find.
  let entryChunk: { code: string; map: string | null } | undefined;
  for (const item of output) {
    if (item.type !== "chunk" || !item.isEntry) {
      continue;
    }
    const map = item.map ? (typeof item.map === "string" ? item.map : item.map.toString()) : null;
    entryChunk = { code: item.code, map };
    break;
  }
  if (!entryChunk) {
    throw new Error(`vite-plugin-precooked: bundle "${config.name}" produced no entry chunk`);
  }

  // Make sure every declared specifier has an entry in subpathInfo, even
  // if buildEnd didn't see its module (defensive — covers user-supplied
  // configurers that bypass the merge plugin).
  for (const specifier of specifiers) {
    if (!subpathInfo.has(specifier)) {
      subpathInfo.set(specifier, { exports: [], defaultName: null });
    }
  }

  return {
    name: config.name,
    mergedCode: entryChunk.code,
    mergedMap: entryChunk.map,
    subpaths: subpathInfo,
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Shape of the small JSON metadata blob stored in payloadData[0].
 *
 * The chunks themselves do NOT appear here — they live as raw UTF-8 buffers
 * in payloadData[1..]. Only their identity, ordering, and the resolution
 * tables (small) get JSON-encoded. For a 5MB bundled package this keeps the
 * JSON.stringify/parse cost on hundreds of bytes instead of megabytes.
 */
interface CacheManifestMeta {
  name: string;
  /** True if the merged chunk has a source map. */
  hasMap: boolean;
  /** Per-specifier export metadata. Mirrors {@link SubpathInfo} on disk. */
  subpaths: Record<string, { exports: string[]; defaultName: string | null }>;
}

/**
 * Compute the 16-byte fingerprint that identifies a bundle's *configuration*
 * (vs. its source files, which FileHashCache tracks separately). Different
 * subpaths/cacheKey/configurer values produce different fingerprints; the
 * FileHashCache rejects stale entries cheaply on open() before doing any
 * file work.
 */
function computeBundleFingerprint(
  config: PrecookedBundleConfig,
  globalConfigure: RolldownConfigure | undefined,
  globalExtraFingerprint: ExtraFingerprint | undefined
): Uint8Array {
  const sortedEntries = Object.entries(config.entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const digest = digestString(
    JSON.stringify({
      // Automatic environment fingerprint — anything here that differs across
      // runs invalidates the cache. Keep this list tight: only values that
      // genuinely change bundle output belong here.
      env: {
        NODE_ENV: process.env.NODE_ENV ?? "",
        platform: process.platform,
        arch: process.arch,
        nodeMajor: process.versions.node.split(".")[0] ?? "",
        rolldownVersion: ROLLDOWN_VERSION,
      },
      // Bundle definition.
      name: config.name,
      entries: sortedEntries,
      subpaths: config.subpaths ?? true,
      preservePaths: config.preservePaths !== false,
      cacheKey: config.cacheKey ?? null,
      configurer: config.rolldown ? config.rolldown.toString() : null,
      globalConfigurer: globalConfigure ? globalConfigure.toString() : null,
      // User-extensible fingerprint. Handle-level applies first; per-bundle
      // composes on top so a bundle can override the handle-wide value.
      extraFingerprint: [
        encodeExtraFingerprint(globalExtraFingerprint),
        encodeExtraFingerprint(config.extraFingerprint),
      ],
    })
  );
  return digest.subarray(0, 16);
}

/**
 * Stable encoding for {@link ExtraFingerprint}. Strings stay strings, arrays
 * keep their order, records get sorted-key encoding so JS object insertion
 * order doesn't affect the cache key.
 */
function encodeExtraFingerprint(value: ExtraFingerprint | undefined): string | string[] | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return [...value];
  }
  const obj = value as Record<string, string>;
  const keys = Object.keys(obj).sort();
  return keys.map((k) => `${k}=${obj[k]}`);
}

/**
 * Collect the input file list for a bundle: every entry source file plus the
 * nearest package.json for each entry's owning package. FileHashCache will
 * stat-compare these on open() and only re-hash files whose stat changed.
 */
function collectInputFiles(config: PrecookedBundleConfig): string[] {
  const files: string[] = [];
  for (const entryPath of Object.values(config.entries)) {
    files.push(entryPath);
    const pkg = readNearestPackageJson(entryPath);
    if (pkg) {
      files.push(join(pkg.dir, "package.json"));
    }
  }
  return Array.from(new Set(files));
}

/**
 * Encode a built bundle into FileHashCache write options.
 *
 * Layout:
 *   - payloadValue0: 1 if a sourcemap is present, 0 otherwise (so the
 *     reader knows whether payloadData[2] is meaningful)
 *   - payloadData[0]: small JSON metadata (name + per-subpath export info)
 *   - payloadData[1]: merged bundle code as raw UTF-8 bytes
 *   - payloadData[2]: merged bundle map as raw UTF-8 bytes (empty if absent)
 *
 * Code and map are kept raw so JSON.stringify never sees multi-MB payloads.
 */
function payloadFromBuilt(built: BuiltBundle): {
  payloadValue0: number;
  payloadData: Buffer[];
} {
  const subpaths: Record<string, { exports: string[]; defaultName: string | null }> = {};
  for (const [specifier, info] of built.subpaths) {
    subpaths[specifier] = { exports: info.exports, defaultName: info.defaultName };
  }
  const meta: CacheManifestMeta = {
    name: built.name,
    hasMap: built.mergedMap !== null,
    subpaths,
  };
  const metaBuf = Buffer.from(JSON.stringify(meta), "utf8");
  const codeBuf = Buffer.from(built.mergedCode, "utf8");
  const mapBuf = built.mergedMap !== null ? Buffer.from(built.mergedMap, "utf8") : Buffer.alloc(0);
  return {
    payloadValue0: built.mergedMap !== null ? 1 : 0,
    payloadData: [metaBuf, codeBuf, mapBuf],
  };
}

/**
 * Reconstruct a BuiltBundle from a cache hit's session data, or `undefined`
 * if the payload is corrupt or doesn't match the expected layout.
 */
function builtFromPayload(payloadData: readonly Buffer[]): BuiltBundle | undefined {
  // Expected layout: [meta, code, map].
  if (payloadData.length !== 3) {
    return undefined;
  }
  const [metaBuf, codeBuf, mapBuf] = payloadData;
  if (!metaBuf || !codeBuf || !mapBuf) {
    return undefined;
  }

  let meta: CacheManifestMeta;
  try {
    meta = JSON.parse(metaBuf.toString("utf8")) as CacheManifestMeta;
  } catch {
    return undefined;
  }

  const subpaths = new Map<string, SubpathInfo>();
  for (const [specifier, info] of Object.entries(meta.subpaths ?? {})) {
    subpaths.set(specifier, {
      exports: info.exports ?? [],
      defaultName: info.defaultName ?? null,
    });
  }

  return {
    name: meta.name,
    mergedCode: codeBuf.toString("utf8"),
    mergedMap: meta.hasMap ? mapBuf.toString("utf8") : null,
    subpaths,
  };
}

/**
 * Try to load a bundle from the FileHashCache; fall back to building and
 * writing the cache. The cache stores the bundle manifest as `payloadData`
 * so both file fingerprints and the build output live in a single locked
 * `.fsh` file.
 *
 * The cache rejects stale entries cheaply on `open()`:
 *   - If the user-defined `version` (CACHE_VERSION) doesn't match → stale.
 *   - If the 16-byte `fingerprint` (config digest) doesn't match → stale.
 *   - If any tracked file's stat changed → re-hash that file; if the hash
 *     changed → stale; otherwise keep using the cache.
 *
 * On a cache miss, we build, then call `session.write({ payloadData })` —
 * which writes the new fingerprint, file list, and manifest atomically.
 */
async function resolveWithCache(
  config: PrecookedBundleConfig,
  cacheDir: string,
  globalConfigure: RolldownConfigure | undefined,
  globalExtraFingerprint: ExtraFingerprint | undefined
): Promise<BuiltBundle> {
  const fingerprint = computeBundleFingerprint(config, globalConfigure, globalExtraFingerprint);
  // Default: encode the fingerprint into the filename so distinct
  // configurations (e.g. NODE_ENV=development vs production) coexist on
  // disk instead of overwriting each other on every alternation.
  // Opt-in: `cacheFile` pins a fixed filename — single stable cache file
  // that overwrites itself on fingerprint change. Useful for CI artifacts.
  // Use the first 5 bytes (10 hex chars) of the 128-bit fingerprint for the
  // filename suffix. 40-bit collision threshold is ~1M fingerprints — far
  // beyond what any project accumulates. Shorter filenames are easier to
  // grep and recognize in error messages.
  const filename =
    config.cacheFile ??
    `${config.name}.${Buffer.from(fingerprint.buffer, fingerprint.byteOffset, 5).toString("hex")}.fsh`;
  const cachePath = join(cacheDir, filename);
  const inputFiles = collectInputFiles(config);
  // FileHashCache silently drops files outside `rootPath`. Pick the longest
  // common parent of the tracked files so every input is in scope.
  const rootPath = findCommonRootPath(inputFiles) || dirname(cachePath);

  const cache = new FileHashCache({
    cachePath,
    rootPath,
    version: CACHE_VERSION,
    fingerprint,
    files: inputFiles,
  });

  using session = await cache.open();

  if (session.status === "upToDate") {
    const cached = builtFromPayload(session.payloadData);
    if (cached) {
      return cached;
    }
    // Corrupt or unexpected payload shape: fall through and rebuild.
  }

  const built = await buildBundle(config, globalConfigure);

  if (session.status !== "lockFailed") {
    try {
      await session.write(payloadFromBuilt(built));
    } catch {
      // Cache write failures must not break the build. The bundle is still
      // valid in memory; we just won't have a cache hit next time.
    }
  }

  return built;
}
