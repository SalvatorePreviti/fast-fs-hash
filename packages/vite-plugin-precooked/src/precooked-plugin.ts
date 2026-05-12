/**
 * The `precooked()` vite/vitest plugin entry point.
 *
 * Resolves the user's bundles into a handle (creating one if the user
 * passed an array shorthand), pre-renders the per-specifier proxy
 * code at `configResolved`, then serves it through `resolveId` /
 * `load` hooks. Watch-mode rebuilds flow through handle subscriptions
 * registered in `configureServer`.
 */

/// <reference types="node" />
import { fileURLToPath, pathToFileURL } from "node:url";
import { definePrecookedBundles } from "./define-bundles.ts";
import type { BuiltBundle, PrecookedBundlesHandle } from "./define-bundles-types.ts";
import { generateProxyCode, VIRTUAL_PREFIX } from "./merge-plugin.ts";
import { escapeRegex } from "./path-utils.ts";
import type { PrecookedOptions, VitePluginPrecooked } from "./precooked-plugin-types.ts";

// Resolved once at module load: depends only on `import.meta.url`,
// stable across every `precooked()` call. Wires the worker-side
// stack-trace remap; see ./setup-source-maps.mjs for the mechanism.
const SETUP_FILE = fileURLToPath(new URL("./setup-source-maps.mjs", import.meta.url));

/**
 * The vite-plugin-precooked vite/vitest plugin. Pre-bundles the
 * declared packages once in the parent process and serves them to
 * vitest workers (and vite dev-server / vite build) as already-built
 * ESM artifacts — eliminating per-worker disk reads, parses, and
 * evaluations of large dependencies.
 *
 * For a single project, pass an array of bundle definitions:
 *
 *     precooked({ bundles: [{ name: "deps", entries: { "date-fns": "..." } }] })
 *
 * For a vitest workspace where multiple projects should share builds,
 * call `definePrecookedBundles` once at workspace scope and pass the
 * returned handle into every `precooked({ bundles: handle })` — each
 * bundle is then built at most once across all projects.
 *
 * Supports vite ≥ 5.4.19, vitest ≥ 2.1.9, rolldown ≥ 1.0.0, node ≥ 22.
 * The proxy modules emit `file://` URLs for the bundle artifacts so
 * they're externalized by Node's native ESM loader uniformly across
 * every supported vite/vitest version (no `server.deps.external`
 * regex is required).
 */
export function precooked(options: PrecookedOptions): VitePluginPrecooked {
  const bundles = options.bundles;
  // `Array.isArray` doesn't narrow `readonly` tuples in TS, so go via
  // the structural shape check instead — also catches malformed inputs
  // earlier than the runtime would.
  const handle: PrecookedBundlesHandle = "id" in bundles ? bundles : definePrecookedBundles(bundles);

  // Per-plugin-instance resolution state, populated at configResolved
  // and refreshed by the rebuild listener.
  //
  // resolveId hot path: `specifier → fully-formed proxy virtual id`.
  // load hot path: `proxy virtual id → fully-rendered proxy ESM source`.
  // Both pre-built so each hot-path call is one Map.get.
  const specifierToProxyId = new Map<string, string>();
  const proxyCodeById = new Map<string, string>();
  // Per-bundle specifier sets, used to prune stale mappings when a
  // rebuild removes subpaths/exports.
  const specifiersByBundle = new Map<string, Set<string>>();
  // Proxy-id prefixes pre-computed once per declared bundle. The set of
  // bundle names is fixed at handle construction (no new names appear
  // after definePrecookedBundles returns), so both `populateProxyMaps`
  // and the rebuild listener can do a single Map.get instead of a
  // string concatenation on every fire.
  const proxyIdPrefixByName = new Map<string, string>();
  for (let i = 0, len = handle._names.length; i < len; ++i) {
    const n = handle._names[i] as string;
    proxyIdPrefixByName.set(n, `${VIRTUAL_PREFIX}${n}:proxy:`);
  }

  // Loose filter: matches any specifier whose head segment matches a
  // declared key, plus our own proxy virtual ids. Skips the universe
  // of unrelated imports cheaply in rust; precision within our scope
  // is the handler's job.
  // Sort by length-desc before joining: longest-match-first kills the
  // backtracking penalty when shorter keys are prefixes of longer ones
  // (e.g. `@scope/pkg` and `@scope/pkg-extra`).
  const keysAlt = [...handle._declaredKeys]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex)
    .join("|");
  const resolveIdFilter =
    handle._declaredKeys.length > 0
      ? new RegExp(`^(?:(?:${keysAlt})(?:/[^?#]*)?|virtual:precook:)`)
      : /^virtual:precook:/;

  // Detach functions for handle subscriptions. Populated by configureServer
  // and called from closeBundle to release watcher state cleanly.
  const unsubscribers: Array<() => void> = [];

  // Normalize the source-maps option to one of three concrete modes.
  // `true`/undefined → "internal"; `false`/"none" → "none";
  // `"internal"`/`"all-external"` pass through.
  const sourceMapsMode: "none" | "internal" | "all-external" =
    options.sourceMaps === false || options.sourceMaps === "none"
      ? "none"
      : options.sourceMaps === "all-external"
        ? "all-external"
        : "internal";

  // Populate (or refresh) the two hot-path maps for one bundle.
  // Called from configResolved (initial) and the rebuild listener
  // (refresh — `built.file` carries a new fingerprint suffix, so the
  // proxy ESM source has to be re-rendered with the new abs-path).
  const populateProxyMaps = (name: string, built: BuiltBundle): void => {
    const proxyIdPrefix = proxyIdPrefixByName.get(name) as string;
    const nextSpecifiers = new Set<string>();
    // Emit the bundle file as a `file://` URL, not a bare absolute path.
    // Two reasons:
    //   1. Node's native ESM loader treats `file://` imports as external
    //      automatically — no `server.deps.external` regex needed.
    //   2. Vitest 2.x's `ViteNodeServer` runs absolute paths through
    //      `toFilePath(id, root)`, which prepends the cwd and mangles
    //      the location. `file://` URLs bypass that path entirely.
    // Quoted once for the whole forEach — generateProxyCode would
    // otherwise JSON.stringify it once per specifier.
    const quotedFile = JSON.stringify(pathToFileURL(built.file).href);
    built.subpaths.forEach((sub, specifier) => {
      nextSpecifiers.add(specifier);
      const proxyId = proxyIdPrefix + specifier;
      specifierToProxyId.set(specifier, proxyId);
      proxyCodeById.set(proxyId, generateProxyCode(quotedFile, sub));
    });

    const prevSpecifiers = specifiersByBundle.get(name);
    if (prevSpecifiers) {
      for (const specifier of prevSpecifiers) {
        if (nextSpecifiers.has(specifier)) {
          continue;
        }
        const staleProxyId = proxyIdPrefix + specifier;
        if (specifierToProxyId.get(specifier) === staleProxyId) {
          specifierToProxyId.delete(specifier);
        }
        proxyCodeById.delete(staleProxyId);
      }
    }
    specifiersByBundle.set(name, nextSpecifiers);
  };

  return {
    name: "vite-plugin-precooked",
    enforce: "pre",

    config(): Record<string, unknown> {
      // The proxy code emits `export … from "file:///…"` URLs (not
      // bare absolute paths), so the bundle artifacts are externalized
      // by Node's native ESM loader directly — no `server.deps.external`
      // regex is needed. This is what makes the plugin work uniformly
      // across vitest 2.x and 4.x: vitest 2's `ViteNodeServer` would
      // otherwise concatenate the cwd onto an absolute path under
      // `toFilePath(id, root)`, mangling the bundle location.
      //
      // The setup file (`setup-source-maps.mjs`) reads
      // `__PRECOOKED_REMAP_ALL__` at module load. Vite's `define`
      // substitutes the identifier with the literal "true" at
      // transform time — no env mutation, no IPC channel.
      //
      // The setup file is shared across vite-plugin-precooked
      // instances, so vite merges every instance's `define`. Two
      // instances with conflicting values: the last setter wins
      // (vite's documented merge behavior). To match the user
      // expectation "any opt-in wins," we ONLY emit the define when
      // we want it true — the absence of the define means "not
      // requested," and `typeof __PRECOOKED_REMAP_ALL__ !==
      // "undefined"` in the setup file handles the unset case.
      const config: Record<string, unknown> = {};
      if (sourceMapsMode !== "none") {
        config.test = { setupFiles: [SETUP_FILE] };
      }
      if (sourceMapsMode === "all-external") {
        config.define = { __PRECOOKED_REMAP_ALL__: "true" };
      }
      return config;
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
        // Capture per-name closures ONCE per subscribe. The rebuild
        // listener fires repeatedly across the dev-server's lifetime;
        // hoisting these lookups + concatenations out of the inner
        // closure avoids redoing them on every event.
        const proxyIdPrefix = proxyIdPrefixByName.get(name) as string;
        const unsubscribe = handle._subscribe(name, (built) => {
          // Rebuild changed `built.file` (fingerprint suffix). Re-render
          // every proxy with the new abs-path AND invalidate the
          // currently-loaded modules so vite re-imports them.
          populateProxyMaps(name, built);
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
