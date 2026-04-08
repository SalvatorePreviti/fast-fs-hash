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
