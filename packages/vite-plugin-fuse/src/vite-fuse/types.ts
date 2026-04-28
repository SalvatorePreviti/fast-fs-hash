import type { FusedPackage } from "../fused-package/FusedPackage";

/** Options passed to {@link ViteFuse.resolveImport}, matching Vite's `resolveId` hook signature. */
export interface FuseResolveOptions {
  attributes?: Record<string, string> | undefined;
  custom?: Record<string, unknown> | undefined;
  ssr?: boolean | undefined;
  isEntry?: boolean | undefined;
}

/** Options passed to {@link ViteFuse.loadBundle}, matching Vite's `load` hook signature. */
export interface FuseLoadOptions {
  ssr?: boolean | undefined;
}

/** Options for {@link ViteFuse}. */
export interface ViteFuseOptions {
  /** Bundle instances to fuse. */
  bundles: FusedPackage[];

  /** Disable the plugin entirely (pass-through mode). @default false */
  disabled?: boolean | undefined;

  /** Silence the plugin's default logging. @default false */
  silent?: boolean | undefined;
}
