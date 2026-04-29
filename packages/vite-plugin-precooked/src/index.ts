import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { digestString, FileHashCache, findCommonRootPath } from "fast-fs-hash";
import type { RolldownOptions } from "rolldown";
import { VERSION as ROLLDOWN_VERSION, rolldown } from "rolldown";
import { ResolverFactory } from "rolldown/experimental";
import type { Plugin } from "vite";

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

interface BuiltChunk {
  code: string;
  /** Source map as a JSON string, or null if the build produced none. */
  map: string | null;
}

interface BuiltBundle {
  name: string;
  /** Virtual module id -> chunk code + map. */
  chunks: Map<string, BuiltChunk>;
  /** Import specifier (as appearing in source) -> virtual module id. */
  resolutions: Map<string, string>;
  /** Chunk filename (as emitted by rolldown) -> virtual module id. Used for cross-chunk imports. */
  chunkFileNames: Map<string, string>;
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
  // key, plus the cross-chunk relative-import shape. Subpaths discovered during
  // the async build are validated by the handler against `resolutionByName`,
  // not by this regex. The filter's job is to skip the universe of unrelated
  // imports cheaply (in rust); precision within our scope is the handler's job.
  const keysAlt = handle._declaredKeys.map(escapeRegex).join("|");
  const resolveIdFilter =
    handle._declaredKeys.length > 0 ? new RegExp(`^(?:(?:${keysAlt})(?:/[^?#]*)?|\\./[^/]+\\.m?js)$`) : /^never_match$/;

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
      handler(source, importer) {
        for (const built of resolutionByName.values()) {
          const virtualId = built.resolutions.get(source);
          if (virtualId) {
            return virtualId;
          }
        }
        if (importer?.startsWith(VIRTUAL_PREFIX) && source.startsWith("./")) {
          const importerBundleName = parseBundleNameFromVirtualId(importer);
          if (importerBundleName) {
            const built = resolutionByName.get(importerBundleName);
            if (built) {
              const targetFileName = source.slice(2);
              const target = built.chunkFileNames.get(targetFileName);
              if (target) {
                return target;
              }
            }
          }
        }
        return null;
      },
    },

    load: {
      filter: { id: /^virtual:precook:/ },
      handler(id) {
        for (const built of resolutionByName.values()) {
          const chunk = built.chunks.get(id);
          if (chunk !== undefined) {
            // Return code and map separately so vite/rolldown route the
            // sourcemap through the plugin pipeline rather than parsing it
            // back out of an inline base64 comment.
            return chunk.map === null ? chunk.code : { code: chunk.code, map: chunk.map };
          }
        }
        return null;
      },
    },
  };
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

async function buildBundle(
  config: PrecookedBundleConfig,
  globalConfigure: RolldownConfigure | undefined
): Promise<BuiltBundle> {
  const specifiers = Object.keys(config.entries);

  const pathToInputKey = new Map<string, string>();
  const inputs: Record<string, string> = {};
  for (const [specifier, entryPath] of Object.entries(config.entries)) {
    if (!pathToInputKey.has(entryPath)) {
      const key = sanitize(specifier);
      pathToInputKey.set(entryPath, key);
      inputs[key] = entryPath;
    }
  }

  const internalSpecifiers = new Set<string>(specifiers);

  const defaults: RolldownOptions = {
    input: inputs,
    external: (id) => {
      if (id.startsWith(".") || id.startsWith("/")) {
        return false;
      }
      if (internalSpecifiers.has(id)) {
        return false;
      }
      return true;
    },
    platform: "node",
    logLevel: "warn",
    output: {
      format: "esm",
      // Emit the map as a separate value on each chunk rather than embedded
      // as a base64 comment in the code. The map flows separately through
      // the cache (raw UTF-8 buffer) and through the load hook (`{ code, map }`).
      sourcemap: true,
    },
  };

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

  const inputKeyToVirtualId = new Map<string, string>();
  const chunks = new Map<string, BuiltChunk>();
  const chunkFileNames = new Map<string, string>();
  for (const item of output) {
    if (item.type !== "chunk") {
      continue;
    }
    const id = `${VIRTUAL_PREFIX}${config.name}:${item.fileName}`;
    const map = item.map ? (typeof item.map === "string" ? item.map : item.map.toString()) : null;
    chunks.set(id, { code: item.code, map });
    chunkFileNames.set(item.fileName, id);
    if (item.isEntry && item.name) {
      inputKeyToVirtualId.set(item.name, id);
    }
  }

  const resolutions = new Map<string, string>();
  for (const [specifier, entryPath] of Object.entries(config.entries)) {
    const inputKey = pathToInputKey.get(entryPath);
    if (!inputKey) {
      throw new Error(`vite-plugin-precooked: bundle "${config.name}" missing input key for "${specifier}"`);
    }
    const virtualId = inputKeyToVirtualId.get(inputKey);
    if (!virtualId) {
      throw new Error(`vite-plugin-precooked: bundle "${config.name}" produced no entry chunk for "${specifier}"`);
    }
    resolutions.set(specifier, virtualId);
  }

  return { name: config.name, chunks, resolutions, chunkFileNames };
}

function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseBundleNameFromVirtualId(id: string): string | undefined {
  const rest = id.slice(VIRTUAL_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon < 0) {
    return undefined;
  }
  return rest.slice(0, colon);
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
  /** Virtual module ids of every chunk, in the order their bytes appear in payloadData[1..]. */
  chunkIds: string[];
  /**
   * Parallel to chunkIds: true if the chunk has a source map, false otherwise.
   * The map slot in payloadData is still allocated for absent maps (empty
   * buffer) so indices stay simple, but this tells the reader to skip it.
   */
  mapPresent: boolean[];
  /** Import specifier -> virtual module id. */
  resolutions: Record<string, string>;
  /** Chunk filename (as emitted by rolldown) -> virtual module id. */
  chunkFileNames: Record<string, string>;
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

const EMPTY_BUFFER = Buffer.alloc(0);

/**
 * Encode a built bundle into FileHashCache write options.
 *
 * Layout (so the reader can address slots by chunk index):
 *   - payloadValue0: chunk count
 *   - payloadData[0]: small JSON metadata blob (name, chunk ids, resolutions,
 *     chunkFileNames, mapPresent[])
 *   - payloadData[1 + i]: code bytes for chunk i (raw UTF-8)
 *   - payloadData[1 + chunkCount + i]: map bytes for chunk i (raw UTF-8) — empty
 *     buffer if the chunk has no map
 *
 * Storing code/map as raw bytes avoids JSON-stringify expanding multi-MB
 * payloads (escaping newlines and quotes) and skips the parse cost on read.
 * The metadata blob is small (typically a few KB) so JSON for it is fine.
 */
function payloadFromBuilt(built: BuiltBundle): {
  payloadValue0: number;
  payloadData: Buffer[];
} {
  const chunkIds: string[] = [];
  const codeBuffers: Buffer[] = [];
  const mapBuffers: Buffer[] = [];
  const mapPresent: boolean[] = [];
  for (const [id, chunk] of built.chunks) {
    chunkIds.push(id);
    codeBuffers.push(Buffer.from(chunk.code, "utf8"));
    if (chunk.map !== null) {
      mapBuffers.push(Buffer.from(chunk.map, "utf8"));
      mapPresent.push(true);
    } else {
      mapBuffers.push(EMPTY_BUFFER);
      mapPresent.push(false);
    }
  }
  const meta: CacheManifestMeta = {
    name: built.name,
    chunkIds,
    mapPresent,
    resolutions: Object.fromEntries(built.resolutions),
    chunkFileNames: Object.fromEntries(built.chunkFileNames),
  };
  const metaBuf = Buffer.from(JSON.stringify(meta), "utf8");
  return {
    payloadValue0: chunkIds.length,
    payloadData: [metaBuf, ...codeBuffers, ...mapBuffers],
  };
}

/**
 * Reconstruct a BuiltBundle from a cache hit's session data, or `undefined`
 * if the payload is corrupt or doesn't match the expected layout.
 */
function builtFromPayload(payloadData: readonly Buffer[], chunkCount: number): BuiltBundle | undefined {
  // Expected layout: 1 metadata + chunkCount code buffers + chunkCount map buffers.
  if (payloadData.length !== 1 + chunkCount * 2) {
    return undefined;
  }
  const metaBuf = payloadData[0];
  if (!metaBuf) {
    return undefined;
  }

  let meta: CacheManifestMeta;
  try {
    meta = JSON.parse(metaBuf.toString("utf8")) as CacheManifestMeta;
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(meta.chunkIds) ||
    meta.chunkIds.length !== chunkCount ||
    !Array.isArray(meta.mapPresent) ||
    meta.mapPresent.length !== chunkCount
  ) {
    return undefined;
  }

  const chunks = new Map<string, BuiltChunk>();
  for (let i = 0; i < chunkCount; i++) {
    const id = meta.chunkIds[i];
    const codeBuf = payloadData[1 + i];
    const mapBuf = payloadData[1 + chunkCount + i];
    if (id === undefined || codeBuf === undefined || mapBuf === undefined) {
      return undefined;
    }
    chunks.set(id, {
      code: codeBuf.toString("utf8"),
      map: meta.mapPresent[i] ? mapBuf.toString("utf8") : null,
    });
  }

  return {
    name: meta.name,
    chunks,
    resolutions: new Map(Object.entries(meta.resolutions)),
    chunkFileNames: new Map(Object.entries(meta.chunkFileNames)),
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
    const cached = builtFromPayload(session.payloadData, session.payloadValue0 | 0);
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
