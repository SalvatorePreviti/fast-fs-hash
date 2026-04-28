import type { RolldownOptions } from "rolldown";
import { rolldown } from "rolldown";
import type { Plugin } from "vite";

/**
 * Customize the rolldown configuration for one bundle.
 *
 * Receives the defaults precooked computed (input, externals, format,
 * sourcemaps). Returns the final RolldownOptions to use. The function
 * has full power: it can replace, extend, or wrap any field.
 *
 * If precooked-required fields (input, format) are removed or replaced
 * incorrectly, the bundle build will fail loudly.
 */
export type RolldownConfigure = (defaults: RolldownOptions) => RolldownOptions;

export interface PrecookedBundleConfig {
  /** Identifier used for diagnostics and virtual module ids. */
  name: string;
  /**
   * Map of bare import specifier -> entry file path.
   * Multiple entries are bundled together; rolldown dedupes shared dependencies.
   * Multiple specifiers can point to the same entry (alias).
   */
  entries: Record<string, string>;
  /**
   * Customize the rolldown options used to build this bundle.
   * Composes after the top-level `rolldown` (if any).
   */
  rolldown?: RolldownConfigure;
}

export interface PrecookedOptions {
  bundles: PrecookedBundleConfig[];
  /**
   * Customize the rolldown options for every bundle.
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

const VIRTUAL_PREFIX = "virtual:precook:";

export function precooked(options: PrecookedOptions): Plugin {
  const bundles = new Map<string, BuiltBundle>();

  // Build the resolveId source filter from configured specifiers and the
  // shape of cross-chunk relative imports rolldown emits ('./<file>.js' /
  // './<file>.mjs'). Filter is static (set at plugin registration), so it
  // covers the universe of specifiers known up front.
  const allSpecifiers = options.bundles.flatMap((b) => Object.keys(b.entries));
  const specifiersAlt = allSpecifiers.map(escapeRegex).join("|");
  const resolveIdFilter = allSpecifiers.length > 0 ? new RegExp(`^(?:${specifiersAlt}|\\./[^/]+\\.m?js)$`) : /^\./; // no bundles configured -> match nothing useful, but pattern must be valid

  return {
    name: "vite-plugin-precooked",
    enforce: "pre",

    async configResolved() {
      for (const bundleConfig of options.bundles) {
        const built = await buildBundle(bundleConfig, options.rolldown);
        bundles.set(bundleConfig.name, built);
      }
    },

    resolveId: {
      filter: { id: resolveIdFilter },
      handler(source, importer) {
        // 1. Bare specifier match against any bundle's external entry points.
        for (const built of bundles.values()) {
          const virtualId = built.resolutions.get(source);
          if (virtualId) {
            return virtualId;
          }
        }
        // 2. Cross-chunk relative import inside a bundle: importer is a
        //    virtual module id and source is `./<chunkFileName>`. Look up the
        //    target chunk in the same bundle.
        if (importer?.startsWith(VIRTUAL_PREFIX) && source.startsWith("./")) {
          const importerBundleName = parseBundleNameFromVirtualId(importer);
          if (importerBundleName) {
            const built = bundles.get(importerBundleName);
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
        for (const built of bundles.values()) {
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

async function buildBundle(
  config: PrecookedBundleConfig,
  globalConfigure: RolldownConfigure | undefined
): Promise<BuiltBundle> {
  const specifiers = Object.keys(config.entries);
  if (specifiers.length === 0) {
    throw new Error(`vite-plugin-precooked: bundle "${config.name}" has no entries`);
  }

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

  // Map: entry input key -> virtual module id of its emitted entry chunk.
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
  // Format: virtual:precook:<bundleName>:<chunkFileName>
  const rest = id.slice(VIRTUAL_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon < 0) {
    return undefined;
  }
  return rest.slice(0, colon);
}
