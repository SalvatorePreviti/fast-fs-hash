/// <reference types="node" />
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { definePrecookedBundles, resolveSourceMapsMode } from "./define-bundles.ts";
import type { BuiltBundle, PrecookedBundlesHandle } from "./define-bundles-types.ts";
import { loadResolverFactory } from "./lazy-loaders.ts";
import type { SubpathInfo } from "./merge-plugin.ts";
import { generateProxyCode, VIRTUAL_PREFIX } from "./merge-plugin.ts";
import { escapeRegex, safeRealpath } from "./path-utils.ts";
import type { PrecookedOptions, VitePluginPrecooked } from "./precooked-plugin-types.ts";

interface LazyProxy {
  quotedFile: string;
  sub: SubpathInfo;
  code: string | undefined;
}

/** Per-bundle inputs for on-demand cherry-pick resolution (Reading B). */
interface ModuleMap {
  quotedFile: string;
  moduleSubpaths: ReadonlyMap<string, SubpathInfo>;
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

  const specifierToProxyId = new Map<string, string>();
  const proxyById = new Map<string, LazyProxy>();
  const specifiersByBundle = new Map<string, Set<string>>();
  const proxyIdPrefixByName = new Map<string, string>();
  // Reading B: per-bundle module map + the cherry-pick specifiers resolved
  // on-demand against it (tracked so a rebuild can drop the stale ones).
  const moduleMapsByBundle = new Map<string, ModuleMap>();
  const cherryAddedByBundle = new Map<string, Set<string>>();

  // Resolve `specifier` to an absolute module path from `baseDir`. Returns
  // undefined on any resolution failure.
  const resolveModuleFrom = async (baseDir: string, specifier: string): Promise<string | undefined> => {
    try {
      const resolver = await loadResolverFactory();
      const result = await resolver.async(baseDir, specifier);
      return result.error ? undefined : result.path;
    } catch {
      return undefined;
    }
  };

  // A directory inside the bundle's package, so a bare deep specifier resolves
  // by self-reference (the package's own `exports`, incl. `./*` patterns).
  const entryDirForBundle = (name: string): string => {
    const cfg = handle.bundles.find((b) => b.name === name);
    const first = cfg && Object.values(cfg.entries)[0];
    return first ? dirname(first) : handle.projectRoot;
  };

  // Serve a deep import as a cherry-pick from `name`'s shared chunk if it
  // resolves to one of the bundle's reachable modules. Returns the proxy id.
  const resolveCherryPick = async (
    name: string,
    bare: string,
    importer: string | undefined
  ): Promise<string | undefined> => {
    const mm = moduleMapsByBundle.get(name);
    if (!mm || mm.moduleSubpaths.size === 0) {
      return undefined;
    }
    // Self-reference from inside the package first (covers bare deep specifiers
    // via the package's own exports); fall back to the importer for relative ids.
    let resolved = await resolveModuleFrom(entryDirForBundle(name), bare);
    if (resolved === undefined && importer !== undefined) {
      resolved = await resolveModuleFrom(dirname(importer), bare);
    }
    if (resolved === undefined) {
      return undefined;
    }
    let sub = mm.moduleSubpaths.get(resolved);
    if (sub === undefined) {
      const real = safeRealpath(resolved);
      if (real !== resolved) {
        sub = mm.moduleSubpaths.get(real);
      }
    }
    if (sub === undefined) {
      return undefined;
    }
    const proxyIdPrefix = proxyIdPrefixByName.get(name) as string;
    const proxyId = proxyIdPrefix + bare;
    specifierToProxyId.set(bare, proxyId);
    proxyById.set(proxyId, { quotedFile: mm.quotedFile, sub, code: undefined });
    let added = cherryAddedByBundle.get(name);
    if (added === undefined) {
      added = new Set();
      cherryAddedByBundle.set(name, added);
    }
    added.add(bare);
    return proxyId;
  };
  // Declared-key → bundle name, so lazy resolveId maps a bare specifier (or
  // `pkg/subpath`) to its bundle before any build. Last-declared wins on collision.
  const declaredKeyToBundleName = new Map<string, string>();
  for (let i = 0, bLen = handle.bundles.length; i < bLen; ++i) {
    const b = handle.bundles[i] as (typeof handle.bundles)[number];
    const keys = Object.keys(b.entries);
    for (let k = 0, kLen = keys.length; k < kLen; ++k) {
      declaredKeyToBundleName.set(keys[k] as string, b.name);
    }
  }
  for (let i = 0, len = handle._names.length; i < len; ++i) {
    const n = handle._names[i] as string;
    proxyIdPrefixByName.set(n, `${VIRTUAL_PREFIX}${n}:proxy:`);
  }
  // Shares in-flight build+populate across concurrent resolveId calls for distinct
  // specifiers of the same bundle.
  const populateInFlight = new Map<string, Promise<void>>();

  // Loose filter: declared-key head segments plus our virtual prefix.
  // Sort by length-desc so longer prefixes win the alternation (avoids
  // backtracking when one key is a prefix of another).
  const keysAlt = [...handle._declaredKeys]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex)
    .join("|");
  const escapedVirtualPrefix = escapeRegex(VIRTUAL_PREFIX);
  // A declared key matches only at a `/`, `?`, `#`, or end boundary so
  // `react` can't swallow `react-dom`.
  const resolveIdFilter =
    handle._declaredKeys.length > 0
      ? new RegExp(`^(?:(?:${keysAlt})(?:/[^?#]*|(?=[?#]|$))|${escapedVirtualPrefix})`)
      : new RegExp(`^${escapedVirtualPrefix}`);
  const loadFilter = new RegExp(`^${escapedVirtualPrefix}`);

  // Split a `?query` / `#hash` suffix so map lookups hit the bare specifier;
  // a suffixed id (e.g. `pkg/sub?raw`, `virtual:…?v=`) otherwise misses.
  const splitSuffix = (id: string): [bare: string, suffix: string] => {
    for (let i = 0, len = id.length; i < len; ++i) {
      const c = id.charCodeAt(i);
      if (c === 63 /* ? */ || c === 35 /* # */) {
        return [id.slice(0, i), id.slice(i)];
      }
    }
    return [id, ""];
  };

  const unsubscribers: Array<() => void> = [];

  const sourceMapsMode = resolveSourceMapsMode(undefined, options.sourceMaps);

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

    // Drop cherry-picks resolved against the previous build (their file/slots
    // may have changed), then refresh the module map for on-demand resolution.
    const prevCherry = cherryAddedByBundle.get(name);
    if (prevCherry) {
      for (const specifier of prevCherry) {
        const staleProxyId = proxyIdPrefix + specifier;
        if (specifierToProxyId.get(specifier) === staleProxyId) {
          specifierToProxyId.delete(specifier);
        }
        proxyById.delete(staleProxyId);
      }
      prevCherry.clear();
    }
    moduleMapsByBundle.set(name, { quotedFile, moduleSubpaths: built.moduleSubpaths });
  };

  /**
   * Build (or await an in-flight build of) `name`, then populate proxies.
   * Stampede-safe: concurrent callers share one promise. Cleared on settle so a
   * post-invalidate call rebuilds and re-prunes stale specifiers.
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

  // Prebuild precedence: per-bundle → handle-level (already merged onto
  // `b.prebuild` by definePrecookedBundles) → plugin-level → false.
  const pluginLevelPrebuild = options.prebuild;
  const prebuildNames: string[] = [];
  for (let i = 0, len = handle.bundles.length; i < len; ++i) {
    const b = handle.bundles[i] as (typeof handle.bundles)[number];
    if ((b.prebuild ?? pluginLevelPrebuild ?? false) === true) {
      prebuildNames.push(b.name);
    }
  }

  /**
   * Bundle owning `source`: exact declared key, or the longest `/`-boundary
   * prefix that is a declared key (covers arbitrarily deep cherry-pick paths).
   * The resolveId filter already gates entry to plausibly-precooked specifiers.
   */
  const findBundleNameForSource = (source: string): string | undefined => {
    const exact = declaredKeyToBundleName.get(source);
    if (exact !== undefined) {
      return exact;
    }
    let i = source.lastIndexOf("/");
    while (i > 0) {
      const hit = declaredKeyToBundleName.get(source.slice(0, i));
      if (hit !== undefined) {
        return hit;
      }
      i = source.lastIndexOf("/", i - 1);
    }
    return undefined;
  };

  return {
    name: "vite-plugin-precooked",
    enforce: "pre",

    config(): Record<string, unknown> {
      // Emit `define` only when true: vite merges every instance's define (last
      // wins), so emitting `false` could clobber another instance's opt-in. The
      // setup file's `typeof` guard covers the unset case.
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
      // Only prebuild opt-ins; the rest build lazily on first matching resolveId.
      if (prebuildNames.length === 0) {
        return;
      }
      await Promise.all(prebuildNames.map(ensurePopulated));
    },

    resolveId: {
      filter: { id: resolveIdFilter },
      async handler(source: string, importer?: string) {
        const [bare, suffix] = splitSuffix(source);
        if (bare.startsWith(VIRTUAL_PREFIX)) {
          return source;
        }
        // Fast path: already populated (prebuilt at configResolved, or
        // lazily populated by a prior import of this specifier or any
        // sibling specifier in the same bundle).
        const cached = specifierToProxyId.get(bare);
        if (cached !== undefined) {
          return cached + suffix;
        }
        // Lazy path: build the owning bundle on demand.
        const name = findBundleNameForSource(bare);
        if (name === undefined) {
          return null;
        }
        await ensurePopulated(name);
        const proxyId = specifierToProxyId.get(bare);
        if (proxyId !== undefined) {
          return proxyId + suffix;
        }
        // Not a declared specifier — under `subpaths`, a deep import may still be
        // a reachable module in the chunk. Resolve → realpath → moduleSubpaths.
        const cherry = await resolveCherryPick(name, bare, importer);
        return cherry === undefined ? null : cherry + suffix;
      },
    },

    load: {
      filter: { id: loadFilter },
      handler(id) {
        const [bare] = splitSuffix(id);
        const entry = proxyById.get(bare);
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
