import path from "node:path";
import { type InlineConfig, mergeConfig, type ResolvedConfig } from "vite";
import type { BundledPackage } from "./bundled-package";
/** Options bag threaded through the build pipeline. */
export interface BuildPackageOptions {
  root: string;
  sharedViteOptions: InlineConfig | undefined;
  resolvedConfig: ResolvedConfig | null;
}

/** Layers base → inherited → shared → per-package → transformConfig into a final InlineConfig. */
export async function mergeViteConfigs(
  pkg: BundledPackage,
  options: BuildPackageOptions,
  useWatch: boolean,
  tmpDir: string | null
): Promise<InlineConfig> {
  let config = buildBaseConfig(pkg, options, useWatch, tmpDir);
  if (options.resolvedConfig) {
    config = mergeConfig(config, buildInheritedConfig(options.resolvedConfig));
  }
  if (options.sharedViteOptions) {
    config = mergeConfig(config, options.sharedViteOptions);
  }
  if (pkg.config.viteOptions) {
    config = mergeConfig(config, pkg.config.viteOptions);
  }
  return config;
}

/** Builds the base Vite config for a package build. */
function buildBaseConfig(
  pkg: BundledPackage,
  options: BuildPackageOptions,
  useWatch: boolean,
  tmpDir: string | null
): InlineConfig {
  const basename = path.basename(pkg.outfile);
  const outDir = tmpDir ?? path.dirname(pkg.outfile);
  return {
    root: options.root,
    logLevel: "warn",
    esbuild: {
      keepNames: true,
      minifyIdentifiers: false,
    },
    build: {
      lib: {
        entry: pkg.entryPoint,
        formats: ["es"],
        fileName: () => basename,
      },
      outDir,
      emptyOutDir: false,
      sourcemap: true,
      minify: "esbuild",
      rollupOptions: {
        external: pkg.config.external ?? [],
        output: { entryFileNames: basename },
      },
      watch: useWatch ? {} : null,
    },
  };
}

/**
 * Extracts safe, non-conflicting options from the host Vite resolved config
 * to inherit in the internal library-mode build.
 */
function buildInheritedConfig(rc: ResolvedConfig): InlineConfig {
  const inherited: InlineConfig = { mode: rc.mode };
  if (rc.define) {
    inherited.define = rc.define;
  }
  inherited.resolve = {
    conditions: rc.resolve.conditions,
    extensions: rc.resolve.extensions,
    mainFields: rc.resolve.mainFields,
  };
  return inherited;
}
