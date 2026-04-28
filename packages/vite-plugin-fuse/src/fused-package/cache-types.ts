/**
 * Types for the per-bundle disk cache payload ({@link FusedPackage._runCache}).
 *
 * `CacheMainEntry` stores the main-entry export metadata; subpath entries
 * extend it with `liveBindingExports` for the namespace-destructuring
 * fallback path. Both are persisted as JSON inside the `.fuse` binary cache.
 * @internal
 */
export interface CacheMainEntry {
  specifier: string;
  exportNames: string[];
  hasDefaultExport: boolean;
}

/** Subpath entry: includes liveBindingExports for namespace destructuring fallback. */
export interface CacheSubpathExportEntry extends CacheMainEntry {
  liveBindingExports: string[];
}

export type CacheSubpathEntry = CacheMainEntry | CacheSubpathExportEntry;
