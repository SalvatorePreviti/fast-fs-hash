import type { RolldownOptions } from "rolldown";
import { rolldown } from "rolldown";
import type { Plugin } from "vite";

/**
 * Customize the rolldown configuration for one bundle.
 *
 * Receives the defaults precooked computed (input, externals, format,
 * sourcemaps). Returns the final RolldownOptions to use. The function
 * has full power: it can replace, extend, or wrap any field.
 */
export type RolldownConfigure = (defaults: RolldownOptions) => RolldownOptions;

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
   * Customize the rolldown options used to build this bundle.
   * Composes after the handle-level `rolldown` (if any).
   */
  rolldown?: RolldownConfigure;
}

export interface DefinePrecookedBundlesOptions {
  /**
   * Customize the rolldown options for every bundle in this handle.
   * Applied before each bundle's own `rolldown` configurer.
   */
  rolldown?: RolldownConfigure;
}

interface BuiltBundle {
  name: string;
  /** Virtual module id -> chunk source code. */
  chunks: Map<string, string>;
  /** Import specifier (as appearing in source) -> virtual module id. */
  resolutions: Map<string, string>;
  /** Chunk filename (as emitted by rolldown) -> virtual module id. Used for cross-chunk imports. */
  chunkFileNames: Map<string, string>;
}

/**
 * A frozen, content-stable set of precooked bundle definitions.
 *
 * Created by {@link definePrecookedBundles}. The handle owns the build
 * lifecycle: each bundle is built lazily and at most once, even if the
 * handle is referenced by multiple vite plugin instances (e.g. multiple
 * vitest workspace projects). This makes the disk cache key stable and
 * avoids duplicating work or memory across projects that share bundles.
 */
export interface PrecookedBundlesHandle {
  /** Distinct identity object used by the plugin to look up state. */
  readonly id: symbol;
  /** Frozen list of bundle definitions in declaration order. */
  readonly bundles: readonly PrecookedBundleConfig[];
  /** Internal: get-or-build a bundle by name. Returns the same Promise on repeated calls. */
  readonly _resolve: (name: string) => Promise<BuiltBundle>;
  /** Internal: list of bundle names in declaration order. */
  readonly _names: readonly string[];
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
 * Sharing a handle across multiple plugin instances (e.g. multiple
 * vitest workspace projects) is the supported way to share bundle
 * builds and cache files. Each bundle is built at most once per handle.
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

  const frozen = Object.freeze(bundles.map((b) => Object.freeze({ ...b, entries: { ...b.entries } })));
  const inflight = new Map<string, Promise<BuiltBundle>>();
  const byName = new Map(frozen.map((b) => [b.name, b] as const));

  return Object.freeze({
    id: Symbol("PrecookedBundlesHandle"),
    bundles: frozen,
    _names: frozen.map((b) => b.name),
    _resolve(name: string): Promise<BuiltBundle> {
      let p = inflight.get(name);
      if (p) {
        return p;
      }
      const cfg = byName.get(name);
      if (!cfg) {
        throw new Error(`precooked: unknown bundle "${name}" in handle`);
      }
      p = buildBundle(cfg, options.rolldown);
      inflight.set(name, p);
      return p;
    },
  });
}

export function precooked(options: PrecookedOptions): Plugin {
  const handle = isHandle(options.bundles) ? options.bundles : definePrecookedBundles(options.bundles);

  // Per-plugin-instance resolution state. Built lazily during configResolved
  // by awaiting the handle's bundles. The handle dedupes the actual builds.
  const resolutionByName = new Map<string, BuiltBundle>();

  // Static filter from the handle's known specifiers + cross-chunk import shape.
  const allSpecifiers = handle.bundles.flatMap((b) => Object.keys(b.entries));
  const specifiersAlt = allSpecifiers.map(escapeRegex).join("|");
  const resolveIdFilter =
    allSpecifiers.length > 0 ? new RegExp(`^(?:${specifiersAlt}|\\./[^/]+\\.m?js)$`) : /^never_match$/;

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
        // 1. Bare specifier match against any bundle's external entry points.
        for (const built of resolutionByName.values()) {
          const virtualId = built.resolutions.get(source);
          if (virtualId) {
            return virtualId;
          }
        }
        // 2. Cross-chunk relative import inside a bundle: importer is a
        //    virtual module id and source is `./<chunkFileName>`.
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
          const code = built.chunks.get(id);
          if (code !== undefined) {
            return code;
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

async function buildBundle(
  config: PrecookedBundleConfig,
  globalConfigure: RolldownConfigure | undefined
): Promise<BuiltBundle> {
  const specifiers = Object.keys(config.entries);

  // Build the rolldown input map: one input per unique entry path.
  // Multiple specifiers pointing to the same path share an input key.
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
      sourcemap: "inline",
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
  const chunks = new Map<string, string>();
  const chunkFileNames = new Map<string, string>();
  for (const item of output) {
    if (item.type !== "chunk") {
      continue;
    }
    const id = `${VIRTUAL_PREFIX}${config.name}:${item.fileName}`;
    chunks.set(id, item.code);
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
