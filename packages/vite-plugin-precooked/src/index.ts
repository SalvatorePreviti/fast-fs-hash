/// <reference types="node" />
import { fileURLToPath } from "node:url";
import type { RolldownOptions } from "rolldown";
import { PRECOOK_BUNDLE_FILE_RE_TAIL } from "./cache.ts";
import { definePrecookedBundles } from "./define-bundles.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { generateProxyCode, VIRTUAL_PREFIX } from "./merge-plugin.ts";
import { escapeRegex, realpathishDir } from "./path-utils.ts";

export { definePrecookedBundles };

// Resolved once at module load: depends only on `import.meta.url`,
// stable across every `precooked()` call. Wires the worker-side
// stack-trace remap; see ./setup-source-maps.mjs for the mechanism.
const SETUP_FILE = fileURLToPath(new URL("./setup-source-maps.mjs", import.meta.url));

/**
 * Shape returned by {@link precooked}. Declared structurally so consumers
 * don't need `vite` installed just to import this package — vite's
 * `Plugin` is a structural superset, so passing this value into
 * `defineConfig({ plugins: [precooked()] })` still type-checks for vite
 * users.
 */
export interface VitePluginPrecooked {
  name: string;
  enforce?: "pre" | "post" | undefined;
  config?: (userConfig: Record<string, unknown>) => Record<string, unknown> | undefined;
  configResolved?: () => void | Promise<void>;
  resolveId?: {
    filter?: { id?: RegExp | undefined } | undefined;
    handler: (source: string) => string | null | undefined;
  };
  load?: {
    filter?: { id?: RegExp | undefined } | undefined;
    handler: (id: string) => string | { code: string; map?: string | null | undefined } | null | undefined;
  };
  configureServer?: (server: {
    moduleGraph: {
      getModuleById(id: string): { id: string } | null | undefined;
      invalidateModule(mod: { id: string }): void;
    };
  }) => void;
  closeBundle?: () => void;
}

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
 * - `false` (default): no subpath resolution. Only the explicit `entries`
 *   keys resolve. Imports of `pkg/sub` fall through to vite.
 * - `true`: every entry whose package has an `exports` field contributes
 *   all of its declared subpaths. `pkg/sub` resolves into the bundle.
 *   This is convenient for small packages but inflates large ones —
 *   bundling jsdom with subpaths enabled drags in every internal IDL
 *   wrapper, ballooning the merged chunk and slowing per-worker import.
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
 * - `string[]`: hashed in order. To get insertion-order-independent
 *   semantics over a record, sort yourself:
 *   `Object.entries(rec).sort().map(([k, v]) => k + "=" + v)`.
 */
export type ExtraFingerprint = string | readonly string[];

/**
 * Decision returned by a {@link TransitivePackagesResolver} for a single
 * import id: bundle the dependency inline, or leave it external so the
 * host runtime resolves it.
 */
export type TransitivePackagesDecision = "bundle" | "external";

/**
 * Per-id callback for {@link PrecookedBundleConfig.transitivePackages}.
 * `id` is the unresolved specifier exactly as it appears in source
 * (`"whatwg-mimetype"`, `"./foo"`, `"node:fs"`). `importer` is the
 * absolute path of the source file requesting it (or `undefined` for
 * the entry-point edge).
 *
 * Returning `undefined` means "no opinion" — the static fallback
 * decides (default `"external"`). Sync or async; the plugin awaits.
 */
export type TransitivePackagesResolver = (
  id: string,
  importer: string | undefined
) => TransitivePackagesDecision | undefined | Promise<TransitivePackagesDecision | undefined>;

/**
 * How transitive npm dependencies should be handled when a precooked
 * bundle is built.
 *
 * - `"external"` (default) — leave every transitive dep external. The
 *   host runtime resolves them at load time against the bundling
 *   project's `node_modules`. The plugin emits absolute-path requires
 *   so version-sensitive deps (e.g. jsdom's nested `whatwg-mimetype@5`)
 *   resolve to the correct copy regardless of bundle location. Keeps
 *   the merged bundle small → smaller IPC payload + faster per-worker
 *   parse. This is the right default for vitest workloads.
 * - `"auto"` / `"bundle"` — bundle every npm dep inline. The merged
 *   chunk is fully self-contained (no runtime `__require`s into
 *   `node_modules`), but can grow very large for packages with deep
 *   transitive trees (jsdom → 6 MB). Use when self-containment matters
 *   more than worker import time, or when the host environment doesn't
 *   have the deps installed.
 * - A callback — return a decision per id; falling through with
 *   `undefined` defers to the static fallback (default `"external"`).
 *   Callback may be async.
 */
export type TransitivePackagesOption = "auto" | "bundle" | "external" | TransitivePackagesResolver;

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
   *
   * The defaults handed to this callback already include a
   * compress-only minify config (DCE + simplifications, identifier
   * names and whitespace preserved). Override `output.minify` here to
   * turn it off:
   *
   *     rolldown: (d) => ({ ...d, output: { ...d.output, minify: false } })
   *
   * The configurer's source is mixed into the bundle fingerprint via
   * `Function.prototype.toString()`, so any change invalidates the
   * disk cache.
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
  /**
   * Extra files (absolute or relative paths — no globs) whose contents
   * should also invalidate this bundle's cache and trigger a rebuild in
   * watch mode. Use for per-bundle config (a generator template, a JSON
   * descriptor) that influences this bundle's output but isn't reachable
   * from `entries`. For project-wide config (root `tsconfig.json`,
   * `.env`, etc.) use the handle-level `extraConfigFiles` instead.
   *
   * May be a static array, or a (sync or async) callback. Callbacks are
   * invoked once per bundle the first time the input list is needed, and
   * the resolved array is cached for the lifetime of the handle. Use a
   * callback to defer expensive directory walks (e.g. enumerating every
   * `.proto` file under a directory) until cache validation actually
   * needs them.
   */
  extraInputFiles?: readonly string[] | (() => readonly string[] | Promise<readonly string[]>) | undefined;
  /**
   * How transitive npm dependencies reachable from this bundle's
   * entries are handled. See {@link TransitivePackagesOption}. Default
   * `"external"`. Composes with the handle-level `transitivePackages`:
   * the per-bundle option wins when set; otherwise the handle-level
   * value applies; otherwise `"external"`.
   */
  transitivePackages?: TransitivePackagesOption | undefined;
  /**
   * Watch for changes to the bundle's source files in vitest watch mode.
   *
   * Default behavior when omitted: realpath every entry; if **every** entry
   * resolves inside a `node_modules` directory, default to `false` (vendor
   * packages don't change during a session — saving the per-watch-event
   * cost). If any entry is outside `node_modules` (a workspace package,
   * a generated source tree), default to `true`.
   *
   * Set `true` to force watching even for vendor packages (e.g. while
   * actively patch-developing one). Set `false` to skip the watcher
   * entirely. The disk cache still invalidates correctly across
   * watch-process restarts via fast-fs-hash either way.
   */
  watch?: boolean | undefined;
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
  /**
   * Project-wide config files (absolute or relative paths — no globs)
   * whose contents should invalidate every bundle's cache and trigger a
   * rebuild in watch mode. Hashed **once per process** and folded into
   * every bundle's fingerprint, so a change to a shared `.env`,
   * `babel.config.js`, etc. does not duplicate stat work across N
   * bundles.
   *
   * The plugin already auto-tracks the root `package.json` and the
   * nearest/root `tsconfig.json` (via fast-fs-hash's project root walker);
   * use this option to add anything else that affects every bundle.
   *
   * May be a static array, or a (sync or async) callback. Callbacks are
   * invoked once per process the first time the list is needed, and the
   * resolved array is cached for the lifetime of the handle.
   */
  extraConfigFiles?: readonly string[] | (() => readonly string[] | Promise<readonly string[]>) | undefined;
  /**
   * Default {@link PrecookedBundleConfig.transitivePackages} for every
   * bundle in this handle. Per-bundle settings override.
   */
  transitivePackages?: TransitivePackagesOption | undefined;
}

/**
 * Result of building a single precooked bundle. Returned by
 * {@link PrecookedBundlesHandle.resolve}.
 */
export interface BuiltBundle {
  /** Bundle name as declared in the config. */
  name: string;
  /**
   * Absolute path to the merged bundle file on disk.
   *
   * Workers `import()` this path natively (Node's ESM loader), bypassing
   * vite/vitest's transform pipeline entirely. The plugin's `resolveId`
   * returns this path so vitest's `_shouldExternalize` matches the
   * `node_modules/.../*.mjs` pattern and externalizes it.
   *
   * The sibling source map lives at `${file}.map` (rolldown's default
   * convention; V8 finds it via the `//# sourceMappingURL=` comment
   * rolldown appends).
   */
  file: string;
  /**
   * Per-specifier export info. The key is the bare specifier as the user
   * declared it (e.g. `@scope/pkg`, `@scope/pkg/sub`). The value is the
   * set of names that specifier exposes via the merged bundle.
   */
  subpaths: ReadonlyMap<string, SubpathInfo>;
  /**
   * Every source file rolldown consumed when building this bundle, plus
   * any project markers and `extraInputFiles` folded in by the handle.
   * Used by the watch hook to match file change events.
   */
  inputFiles: ReadonlySet<string>;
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
/** Subscription callback type — fires when the handle's bundle is rebuilt. */
export type PrecookedBundleListener = (built: BuiltBundle) => void;

export interface PrecookedBundlesHandle {
  /** Distinct identity object used by the plugin to look up state. */
  readonly id: symbol;
  /** Bundle definitions in declaration order. */
  readonly bundles: readonly PrecookedBundleConfig[];

  // ── Public API ────────────────────────────────────────────────────────

  /**
   * Drop the in-memory bundle for `name` (or every bundle when called
   * without arguments) so the next access triggers a fresh build. Does
   * NOT delete the disk cache; for a hard wipe use `rm -rf <cacheDir>`.
   *
   * Throws if `name` is provided but doesn't match any declared bundle.
   */
  invalidate(name?: string): void;

  /**
   * Tear down the handle: close any active file watchers, clear all cached
   * state, and detach process-exit listeners. Idempotent. After `dispose()`
   * subsequent method calls are no-ops (safe but not useful — typically
   * the handle is unreferenced and garbage-collected at this point).
   */
  dispose(): Promise<void>;

  /**
   * Async-disposable protocol. Delegates to {@link dispose}. Lets callers
   * use `await using handle = definePrecookedBundles([...])` for lexical
   * lifetime in environments that support it (Node 22+, TypeScript 5.2+).
   */
  [Symbol.asyncDispose](): Promise<void>;

  /**
   * Get or build the bundle named `name`. Returns the same Promise on
   * repeated calls until {@link invalidate} or a watch-triggered rebuild
   * replaces it. Throws if `name` doesn't match any declared bundle.
   */
  readonly resolve: (name: string) => Promise<BuiltBundle>;

  // ── Internal API (used by the precooked() vite plugin) ────────────────

  /**
   * @internal Subscribe to bundle-update events for `name`. The callback
   * fires after each rebuild. Returns an unsubscribe function. The first
   * subscription on a watch-enabled bundle starts a `@parcel/watcher`
   * subscription for that bundle's input files; the last unsubscribe
   * closes it.
   */
  readonly _subscribe: (name: string, listener: PrecookedBundleListener) => () => void;
  /** @internal List of bundle names in declaration order. */
  readonly _names: readonly string[];
  /**
   * @internal Declared specifier keys across all bundles, in declaration order.
   * Used to build the resolveId regex filter at plugin construction.
   */
  readonly _declaredKeys: readonly string[];
  /**
   * @internal Resolved cache directory where bundle artifacts (.mjs + .map)
   * and the .fsh fingerprint files live. Used by the plugin's `config`
   * hook to push a `server.deps.external` regex matching paths in this
   * directory, so the bundle files get externalized (workers `import()`
   * them natively) regardless of whether the directory is inside
   * `node_modules/` or somewhere else.
   */
  readonly _cacheDir: string;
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
  /**
   * If true, the worker-boot stack-trace remapper applies to **every**
   * externalized file with a Node-known source map, not just our
   * `.precook.mjs` artifacts. Useful when consuming third-party
   * packages that ship sibling `.map` files and you want
   * `error.stack` to show original source coords for those too.
   *
   * Default `false`. Slight per-error overhead — every stack frame is
   * checked against Node's source-map cache, not just our naming
   * pattern. Vitest's reporter-side remapping already handles the
   * user-visible failure output; flip this on only when something
   * else (snapshot tests, error-formatting libraries, log shippers)
   * reads `error.stack` directly and you want it pre-remapped.
   */
  remapAllSourceMaps?: boolean | undefined;
}

export function precooked(options: PrecookedOptions): VitePluginPrecooked {
  const handle = isHandle(options.bundles) ? options.bundles : definePrecookedBundles(options.bundles);

  // Per-plugin-instance resolution state, populated at configResolved
  // and refreshed by the rebuild listener.
  //
  // resolveId hot path: `specifier → fully-formed proxy virtual id`.
  // load hot path: `proxy virtual id → fully-rendered proxy ESM source`.
  // Both pre-built so each hot-path call is one Map.get.
  const specifierToProxyId = new Map<string, string>();
  const proxyCodeById = new Map<string, string>();

  // Loose filter: matches any specifier whose head segment matches a
  // declared key, plus our own proxy virtual ids. Skips the universe
  // of unrelated imports cheaply in rust; precision within our scope
  // is the handler's job.
  const keysAlt = handle._declaredKeys.map(escapeRegex).join("|");
  const resolveIdFilter =
    handle._declaredKeys.length > 0
      ? new RegExp(`^(?:(?:${keysAlt})(?:/[^?#]*)?|virtual:precook:)`)
      : /^virtual:precook:/;

  // Detach functions for handle subscriptions. Populated by configureServer
  // and called from closeBundle to release watcher state cleanly.
  const unsubscribers: Array<() => void> = [];

  // Match our bundle artifacts so vitest externalizes them — workers
  // `import()` the file natively, skipping vite's SSR transform.
  // Anchor on the realpath'd cacheDir (handles macOS's `/tmp` →
  // `/private/tmp` symlink); the `.precook.mjs` tail keeps the regex
  // tight so unrelated `.mjs` files in the same dir aren't snagged.
  const externalRe = new RegExp(
    `^${escapeRegex(realpathishDir(handle._cacheDir))}[\\\\/][^\\\\/]+${PRECOOK_BUNDLE_FILE_RE_TAIL}`
  );

  const remapAllSourceMaps = options.remapAllSourceMaps === true;

  // Populate (or refresh) the two hot-path maps for one bundle.
  // Called from configResolved (initial) and the rebuild listener
  // (refresh — `built.file` carries a new fingerprint suffix, so the
  // proxy ESM source has to be re-rendered with the new abs-path).
  const populateProxyMaps = (name: string, built: BuiltBundle): void => {
    const proxyIdPrefix = `${VIRTUAL_PREFIX}${name}:proxy:`;
    // Quote the bundle file path once for the whole forEach below —
    // generateProxyCode would otherwise JSON.stringify it once per
    // specifier (~80x for jsdom-class bundles).
    const quotedFile = JSON.stringify(built.file);
    built.subpaths.forEach((sub, specifier) => {
      const proxyId = proxyIdPrefix + specifier;
      specifierToProxyId.set(specifier, proxyId);
      proxyCodeById.set(proxyId, generateProxyCode(quotedFile, sub));
    });
  };

  return {
    name: "vite-plugin-precooked",
    enforce: "pre",

    config(): Record<string, unknown> {
      // The worker setup file (`setup-source-maps.mjs`) reads
      // `PRECOOKED_REMAP_ALL` once at boot — vitest's `setupFiles`
      // entries are paths with no per-instance config channel, so
      // process.env is the only IPC available.
      //
      // This means the flag is process-global by construction: ANY
      // precooked() instance opting in flips it on for every worker
      // in the process. Workers shared across instances see the union
      // — which matches reasonable expectation ("any test setup wants
      // remap-all → remap all"). We never unset, so opting out from
      // one instance can't override another's opt-in.
      if (remapAllSourceMaps && process.env.PRECOOKED_REMAP_ALL !== "1") {
        process.env.PRECOOKED_REMAP_ALL = "1";
      }
      return {
        test: {
          setupFiles: [SETUP_FILE],
          server: {
            deps: {
              external: [externalRe],
            },
          },
        },
      };
    },

    async configResolved() {
      // Build every bundle concurrently. The handle dedupes across
      // plugin instances, but this plugin instance resolves them in
      // parallel so the slowest bundle bounds the total wait — for
      // workspaces with N independent precooked bundles, ~N× faster
      // than the sequential await loop.
      const names = handle._names;
      const builds = await Promise.all(names.map((name) => handle.resolve(name)));
      for (let i = 0, len = names.length; i < len; ++i) {
        populateProxyMaps(names[i] as string, builds[i] as BuiltBundle);
      }
    },

    resolveId: {
      filter: { id: resolveIdFilter },
      handler(source) {
        if (source.startsWith(VIRTUAL_PREFIX)) {
          return source;
        }
        // Pre-built proxy id: zero per-call string allocation when matched.
        return specifierToProxyId.get(source) ?? null;
      },
    },

    load: {
      filter: { id: /^virtual:precook:/ },
      handler(id) {
        // Pre-rendered at configResolved (and refreshed on rebuild).
        // Single Map.get — no parsing, no chained lookups, no per-call
        // generateProxyCode work. The rendered ESM `export { slot_x as
        // x, … } from "<abs-bundle-file>"` matches vitest's
        // `_shouldExternalize` regex so workers `import()` the bundle
        // natively.
        return proxyCodeById.get(id) ?? null;
      },
    },

    /**
     * Subscribe to handle-level rebuild events for each bundle. The
     * handle owns one watcher per bundle (regardless of how many vite
     * dev servers reference it), so all subscribers get notified once
     * per file change. Each plugin instance updates ITS own
     * resolutionByName map and invalidates ITS own server's module
     * graph for the bundle's virtual ids.
     */
    configureServer(server: Parameters<NonNullable<VitePluginPrecooked["configureServer"]>>[0]) {
      const graph = server.moduleGraph;
      const names = handle._names;
      for (let i = 0, len = names.length; i < len; ++i) {
        const name = names[i] as string;
        const unsubscribe = handle._subscribe(name, (built) => {
          // Rebuild changed `built.file` (fingerprint suffix). Re-render
          // every proxy with the new abs-path AND invalidate the
          // currently-loaded modules so vite re-imports them. One
          // forEach walk does both: build new proxy code into the cache,
          // then nudge the module graph.
          populateProxyMaps(name, built);
          const proxyIdPrefix = `${VIRTUAL_PREFIX}${name}:proxy:`;
          built.subpaths.forEach((_info, specifier) => {
            const mod = graph.getModuleById(proxyIdPrefix + specifier);
            if (mod) {
              graph.invalidateModule(mod);
            }
          });
        });
        unsubscribers.push(unsubscribe);
      }
    },

    /**
     * Detach our handle subscriptions when the dev server / build closes.
     * Idempotent — surviving multiple `closeBundle` calls is harmless.
     */
    closeBundle() {
      for (const unsub of unsubscribers) {
        try {
          unsub();
        } catch {
          /* ignore */
        }
      }
      unsubscribers.length = 0;
    },
  };
}

function isHandle(x: PrecookedOptions["bundles"]): x is PrecookedBundlesHandle {
  return !Array.isArray(x) && typeof x === "object" && x !== null && "id" in x && typeof x.id === "symbol";
}
