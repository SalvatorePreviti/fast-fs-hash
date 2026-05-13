/// <reference types="node" />
import { fileURLToPath, pathToFileURL } from "node:url";
import { definePrecookedBundles } from "./define-bundles.ts";
import type { BuiltBundle, PrecookedBundlesHandle } from "./define-bundles-types.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { generateProxyCode, VIRTUAL_PREFIX } from "./merge-plugin.ts";
import { escapeRegex } from "./path-utils.ts";
import type { PrecookedOptions, VitePluginPrecooked } from "./precooked-plugin-types.ts";

interface LazyProxy {
  quotedFile: string;
  sub: SubpathInfo;
  code: string | undefined;
}

const SETUP_FILE = fileURLToPath(new URL("./setup-source-maps.mjs", import.meta.url));

/**
 * The vite-plugin-precooked vite/vitest plugin. Pre-bundles the declared
 * packages once in the parent process and serves them to vitest workers
 * (and `vite dev` / `vite build`) as already-built ESM artifacts.
 *
 * For a single project, pass an array of bundle definitions; for a
 * workspace, call {@link definePrecookedBundles} once at workspace scope
 * and pass the resulting handle into every `precooked()` so each bundle
 * is built at most once across all projects.
 */
export function precooked(options: PrecookedOptions): VitePluginPrecooked {
  const bundles = options.bundles;
  const handle: PrecookedBundlesHandle = "id" in bundles ? bundles : definePrecookedBundles(bundles);

  // resolveId hot path: specifier → proxy virtual id.
  // load hot path: proxy virtual id → lazy proxy entry (code generated on first read).
  const specifierToProxyId = new Map<string, string>();
  const proxyById = new Map<string, LazyProxy>();
  const specifiersByBundle = new Map<string, Set<string>>();
  const proxyIdPrefixByName = new Map<string, string>();
  // Declared-key → bundle name. Lets the lazy resolveId path map an
  // incoming bare specifier (or `pkg/subpath`) back to its bundle
  // BEFORE any build has happened. Last-declared wins on collision
  // (matches the populate write order).
  const declaredKeyToBundleName = new Map<string, string>();
  // Tracks the deepest declared key — used to bound the prefix walk in
  // `findBundleNameForSource` so we don't keep slicing back past keys
  // that can't possibly match.
  let maxDeclaredSlashes = 0;
  for (let i = 0, bLen = handle.bundles.length; i < bLen; ++i) {
    const b = handle.bundles[i] as (typeof handle.bundles)[number];
    const keys = Object.keys(b.entries);
    for (let k = 0, kLen = keys.length; k < kLen; ++k) {
      const key = keys[k] as string;
      declaredKeyToBundleName.set(key, b.name);
      let slashes = 0;
      for (let c = 0, cLen = key.length; c < cLen; ++c) {
        if (key.charCodeAt(c) === 47 /* '/' */) {
          slashes += 1;
        }
      }
      if (slashes > maxDeclaredSlashes) {
        maxDeclaredSlashes = slashes;
      }
    }
  }
  for (let i = 0, len = handle._names.length; i < len; ++i) {
    const n = handle._names[i] as string;
    proxyIdPrefixByName.set(n, `${VIRTUAL_PREFIX}${n}:proxy:`);
  }
  // Lazy-mode coordination: tracks bundles whose proxies are populated,
  // and shares in-flight build+populate work across concurrent resolveId
  // calls for distinct specifiers of the same bundle.
  const populateInFlight = new Map<string, Promise<void>>();

  // Loose filter: declared-key head segments plus our virtual prefix.
  // Sort by length-desc so longer prefixes win the alternation (avoids
  // backtracking when one key is a prefix of another).
  const keysAlt = [...handle._declaredKeys]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex)
    .join("|");
  const escapedVirtualPrefix = escapeRegex(VIRTUAL_PREFIX);
  const resolveIdFilter =
    handle._declaredKeys.length > 0
      ? new RegExp(`^(?:(?:${keysAlt})(?:/[^?#]*)?|${escapedVirtualPrefix})`)
      : new RegExp(`^${escapedVirtualPrefix}`);
  const loadFilter = new RegExp(`^${escapedVirtualPrefix}`);

  const unsubscribers: Array<() => void> = [];

  const sourceMapsMode: "none" | "internal" | "all-external" =
    options.sourceMaps === false || options.sourceMaps === "none"
      ? "none"
      : options.sourceMaps === "all-external"
        ? "all-external"
        : "internal";

  const populateProxyMaps = (name: string, built: BuiltBundle): void => {
    const proxyIdPrefix = proxyIdPrefixByName.get(name) as string;
    const nextSpecifiers = new Set<string>();
    // Bundle file is emitted as a `file://` URL: Node's loader externalizes
    // those automatically (no `server.deps.external` regex needed), and it
    // bypasses vitest 2.x's `toFilePath(id, root)` cwd-prepending mangle.
    const quotedFile = JSON.stringify(pathToFileURL(built.file).href);
    built.subpaths.forEach((sub, specifier) => {
      nextSpecifiers.add(specifier);
      const proxyId = proxyIdPrefix + specifier;
      specifierToProxyId.set(specifier, proxyId);
      // Defer the proxy ESM source: store the inputs and let `load` fill
      // `code` on first hit. Workspaces declaring 100+ subpaths but
      // importing a handful skip the rest entirely.
      proxyById.set(proxyId, { quotedFile, sub, code: undefined });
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
        proxyById.delete(staleProxyId);
      }
    }
    specifiersByBundle.set(name, nextSpecifiers);
  };

  /**
   * Build (or wait for an in-flight build of) `name`, then populate
   * proxies. Stampede-safe: concurrent callers share the same promise.
   * Cleared on settle (success or failure) — `handle.resolve` already
   * memoizes successful builds, and clearing lets a post-invalidate
   * call trigger a fresh build that re-runs `populateProxyMaps`
   * (whose pruning loop drops stale specifiers).
   */
  const ensurePopulated = (name: string): Promise<void> => {
    const existing = populateInFlight.get(name);
    if (existing) {
      return existing;
    }
    const task = handle.resolve(name).then((built) => {
      populateProxyMaps(name, built);
    });
    populateInFlight.set(name, task);
    const clear = (): void => {
      if (populateInFlight.get(name) === task) {
        populateInFlight.delete(name);
      }
    };
    task.then(clear, clear);
    return task;
  };

  // Resolution precedence per bundle: per-bundle → handle-level → plugin-level → false.
  // - per-bundle and handle-level are already merged onto `handle.bundles[i].prebuild`
  //   by `definePrecookedBundles` (handle factory applies handle-level as the default).
  // - plugin-level (`options.prebuild`) is the outermost fallback applied here.
  const pluginLevelPrebuild = options.prebuild;
  const prebuildNames: string[] = [];
  for (let i = 0, len = handle.bundles.length; i < len; ++i) {
    const b = handle.bundles[i] as (typeof handle.bundles)[number];
    if ((b.prebuild ?? pluginLevelPrebuild ?? false) === true) {
      prebuildNames.push(b.name);
    }
  }

  /**
   * Locate the bundle that owns `source`. Match either the exact
   * declared key (`pkg`) or a `pkg/subpath` shape where `pkg` is a
   * declared key. Returns the bundle name or `undefined`.
   *
   * Walk back through `/` separators to find the longest declared
   * prefix, bounded by `maxDeclaredSlashes` — most workspaces declare
   * only `pkg` (0 slashes) or `@scope/pkg` (1 slash), so the loop
   * typically tests one prefix or bails immediately.
   */
  const findBundleNameForSource = (source: string): string | undefined => {
    const exact = declaredKeyToBundleName.get(source);
    if (exact !== undefined) {
      return exact;
    }
    if (maxDeclaredSlashes === 0) {
      return undefined;
    }
    let i = source.lastIndexOf("/");
    let remaining = maxDeclaredSlashes;
    while (i > 0 && remaining > 0) {
      const head = source.slice(0, i);
      const hit = declaredKeyToBundleName.get(head);
      if (hit !== undefined) {
        return hit;
      }
      i = source.lastIndexOf("/", i - 1);
      remaining -= 1;
    }
    return undefined;
  };

  return {
    name: "vite-plugin-precooked",
    enforce: "pre",

    config(): Record<string, unknown> {
      // Only emit `define` when we want it `true`: vite merges every
      // instance's define (last setter wins), so emitting `false` could
      // override another instance's opt-in. `typeof … !== "undefined"`
      // in the setup file handles the unset case.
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
      // Prebuild only the subset opted in by per-bundle / handle-level /
      // plugin-level `prebuild`. The rest stay lazy and are built on
      // first matching `resolveId` via `ensurePopulated`.
      if (prebuildNames.length === 0) {
        return;
      }
      await Promise.all(prebuildNames.map(ensurePopulated));
    },

    resolveId: {
      filter: { id: resolveIdFilter },
      async handler(source) {
        if (source.startsWith(VIRTUAL_PREFIX)) {
          return source;
        }
        // Fast path: already populated (prebuilt at configResolved, or
        // lazily populated by a prior import of this specifier or any
        // sibling specifier in the same bundle).
        const cached = specifierToProxyId.get(source);
        if (cached !== undefined) {
          return cached;
        }
        // Lazy path: identify the owning bundle and build it on demand.
        // If the matched bundle was prebuilt and the specifier still
        // isn't in `specifierToProxyId`, it didn't survive subpath
        // expansion — fall through to vite's default resolution.
        const name = findBundleNameForSource(source);
        if (name === undefined) {
          return null;
        }
        await ensurePopulated(name);
        return specifierToProxyId.get(source) ?? null;
      },
    },

    load: {
      filter: { id: loadFilter },
      handler(id) {
        const entry = proxyById.get(id);
        if (!entry) {
          return null;
        }
        let code = entry.code;
        if (code === undefined) {
          code = generateProxyCode(entry.quotedFile, entry.sub);
          entry.code = code;
        }
        return code;
      },
    },

    /**
     * Subscribe to handle-level rebuild events. The handle owns one
     * watcher per bundle; each plugin instance refreshes its own maps
     * and invalidates its server's module graph.
     */
    configureServer(server: Parameters<NonNullable<VitePluginPrecooked["configureServer"]>>[0]) {
      const graph = server.moduleGraph;
      const names = handle._names;
      for (let i = 0, len = names.length; i < len; ++i) {
        const name = names[i] as string;
        const proxyIdPrefix = proxyIdPrefixByName.get(name) as string;
        const unsubscribe = handle._subscribe(name, (built) => {
          populateProxyMaps(name, built);
          for (const specifier of built.subpaths.keys()) {
            const mod = graph.getModuleById(proxyIdPrefix + specifier);
            if (mod) {
              graph.invalidateModule(mod);
            }
          }
        });
        unsubscribers.push(unsubscribe);
      }
    },

    /** Detach handle subscriptions. Idempotent across multiple calls. */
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
