import { rolldown } from "rolldown";
import type { Plugin } from "vite";

export interface PrecookedBundleConfig {
  /** Identifier used for diagnostics. */
  name: string;
  /** Bare specifiers that resolve into this bundle. */
  specifiers: [string, ...string[]];
  /**
   * Entry file to bundle. The bundle produces one chunk; all `specifiers`
   * resolve to that chunk.
   */
  entry: string;
}

export interface PrecookedOptions {
  bundles: PrecookedBundleConfig[];
}

interface BuiltBundle {
  name: string;
  /** Virtual module id -> chunk source code. */
  chunks: Map<string, string>;
  /** Import specifier (as appearing in source) -> virtual module id. */
  resolutions: Map<string, string>;
}

const VIRTUAL_PREFIX = "\0precooked:";

export function precooked(options: PrecookedOptions): Plugin {
  const bundles = new Map<string, BuiltBundle>();

  return {
    name: "vite-plugin-precooked",
    enforce: "pre",

    async configResolved() {
      for (const bundleConfig of options.bundles) {
        const built = await buildBundle(bundleConfig);
        bundles.set(bundleConfig.name, built);
      }
    },

    resolveId(source) {
      for (const built of bundles.values()) {
        const virtualId = built.resolutions.get(source);
        if (virtualId) {
          return virtualId;
        }
      }
      return null;
    },

    load(id) {
      if (!id.startsWith(VIRTUAL_PREFIX)) {
        return null;
      }
      for (const built of bundles.values()) {
        const code = built.chunks.get(id);
        if (code !== undefined) {
          return code;
        }
      }
      return null;
    },
  };
}

async function buildBundle(config: PrecookedBundleConfig): Promise<BuiltBundle> {
  const inputKey = sanitize(config.name);
  const externalSpecifiers = new Set<string>(config.specifiers);

  const bundle = await rolldown({
    input: { [inputKey]: config.entry },
    external: (id) => {
      if (id.startsWith(".") || id.startsWith("/")) {
        return false;
      }
      if (externalSpecifiers.has(id)) {
        return false;
      }
      return true;
    },
    platform: "node",
    logLevel: "warn",
  });

  const { output } = await bundle.generate({
    format: "esm",
    sourcemap: "inline",
  });
  await bundle.close();

  const chunks = new Map<string, string>();
  let entryVirtualId: string | undefined;
  for (const item of output) {
    if (item.type !== "chunk") {
      continue;
    }
    const id = `${VIRTUAL_PREFIX}${config.name}:${item.fileName}`;
    chunks.set(id, item.code);
    if (item.isEntry) {
      entryVirtualId = id;
    }
  }

  if (!entryVirtualId) {
    throw new Error(`vite-plugin-precooked: bundle "${config.name}" produced no entry chunk`);
  }

  const resolutions = new Map<string, string>();
  for (const specifier of config.specifiers) {
    resolutions.set(specifier, entryVirtualId);
  }

  return { name: config.name, chunks, resolutions };
}

function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "_");
}
