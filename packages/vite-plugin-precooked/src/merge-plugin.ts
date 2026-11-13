import { orderedWalk } from "./async-utils.ts";
import { isIdentifier } from "./js-identifier.ts";
import { loadRolldownUtils } from "./lazy-loaders.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import { entryPackageRoot } from "./package-json.ts";
import { escapeRegex, isCjsOrJsonSource, isNodeBuiltin, toComparablePath } from "./path-utils.ts";

export const VIRTUAL_PREFIX = "virtual:precook:";

/** In-flight `this.load` calls during the cherry-pick walk. Well past core count, since each is
 *  mostly waiting on rolldown's own threads, but bounded — the queue can hold thousands of ids. */
const WALK_CONCURRENCY = 32;

/** One export of one entry, and the identifier-safe name it takes on the merged surface. */
export interface SubpathExport {
  /** The export's user-facing name. */
  name: string;
  /** Identifier-safe slot name on the merged module's surface. */
  slot: string;
  /** `name` for identifiers, `JSON.stringify(name)` otherwise. */
  emitName: string;
}

/** The export shape of one specifier, as the proxy generator needs to re-export it. */
export interface SubpathInfo {
  /** Named exports, excluding `default` and `*`. */
  exports: readonly SubpathExport[];
  /** Index in the bundle's `uniqueEntryPaths` order. */
  entryIndex: number;
  /** Whether the entry exports a `default` (source-declared, or CJS/JSON interop). */
  hasDefault: boolean;
  /** True if the entry contains `export *` declarations. */
  wildcards: boolean;
  /**
   * Expose the entry's default as the chunk's NATIVE `default` (not a
   * `__precooked_D<i>` slot). Only for a bundle's single declared wildcard
   * entry — `export *` skips `default`, so the proxy's wildcard no longer
   * re-grabs the slot into `import * as ns`. See generateProxyCode.
   */
  nativeDefault: boolean;
}

/**
 * A specifier/module → export-shape lookup. Deliberately narrower than `ReadonlyMap`: a cache-hit
 * map decodes an entry on `get`, so iterating the VALUES would decode every module in the bundle —
 * the exact cost the packed form exists to avoid. Membership and keys stay free. A plain `Map`
 * satisfies it, which is what a fresh build hands back.
 */
export interface SubpathMap {
  /** How many specifiers (or modules) the bundle exposes. */
  readonly size: number;
  /** Is `key` served by this bundle? Never decodes. */
  has(key: string): boolean;
  /** The export shape of `key`, decoding it on first ask. */
  get(key: string): SubpathInfo | undefined;
  /** Every key, in the order the build produced them. Never decodes. */
  keys(): IterableIterator<string>;
}

interface ClassifiedEntry {
  hasDefault: boolean;
  wildcards: boolean;
  exports: SubpathExport[];
}

/**
 * Slot names, all prefixed `__precooked_`: default `D<i36>`, identifier
 * `<i36>__<name>` (double underscore), other `<i36>_<n36>` (single).
 * Double-vs-single separator keeps identifier and fallback disjoint;
 * the capital `D` (base36 emits only lowercase) keeps the default family
 * disjoint from entry-index families — otherwise `d_0` would alias
 * entry-13's fallback `<13->36=d>_0`.
 * @internal
 */
export const SLOT_PREFIX = "__precooked_";
/** Default-export slot for entry index `i`. Capital `D` — see {@link SLOT_PREFIX}. */
const defaultSlot = (i: number): string => SLOT_PREFIX + "D" + i.toString(36);

/**
 * Slot names for one entry's named exports, `default`/`*` already removed. The only place the
 * scheme is written: the disk cache reconstructs slots from the names alone, and any divergence
 * would hand a proxy slot names the artifact never exported — a missing-export crash on a cache hit
 * and nowhere else.
 */
export function buildSubpathExports(names: readonly string[], entryIndex: number): SubpathExport[] {
  const len = names.length;
  const exports = new Array<SubpathExport>(len);
  const idx36 = entryIndex.toString(36);
  const slotIdPrefix = SLOT_PREFIX + idx36 + "__";
  const slotFbPrefix = SLOT_PREFIX + idx36 + "_";
  let nonIdentCount = 0;
  for (let i = 0; i < len; ++i) {
    const n = names[i] as string;
    exports[i] = isIdentifier(n)
      ? { name: n, slot: slotIdPrefix + n, emitName: n }
      : { name: n, slot: slotFbPrefix + (nonIdentCount++).toString(36), emitName: JSON.stringify(n) };
  }
  return exports;
}

/**
 * Proxy module for one subpath: re-exports the merged bundle's names
 * under their user-facing names. `quotedFile` is already `JSON.stringify`'d.
 */
export function generateProxyCode(quotedFile: string, sub: SubpathInfo): string {
  let out = "";
  // For a wildcard entry the `export *` below already forwards every named
  // export (raw), so named slots are redundant — and re-exporting them here
  // is exactly what leaks `__precooked_*` internals into `import * as ns`.
  if (sub.exports.length > 0 && !sub.wildcards) {
    out = emitExportGroup(out, sub.exports, quotedFile, false);
    out += "\n";
  }
  if (sub.hasDefault) {
    out += sub.nativeDefault
      ? "export { default } from " + quotedFile + ";\n"
      : "export { " + defaultSlot(sub.entryIndex) + " as default } from " + quotedFile + ";\n";
  }
  if (sub.wildcards) {
    out += "export * from " + quotedFile + ";\n";
  }
  // Side-effect-only fallback so `import "specifier"` still runs the entry.
  return out.length === 0 ? "import " + quotedFile + ";\n" : out;
}

function classifyEntryExports(
  entryPath: string,
  all: readonly string[] | undefined,
  entryIndex: number,
  readNearestPackageJson: ReadNearestPackageJson,
  inputFormat: ModuleInputFormat,
): ClassifiedEntry {
  const names = all ?? [];
  const len = names.length;
  const isEmpty = len === 0;
  const named: string[] = [];
  let hasDefault = false;
  let hasWildcard = false;
  for (let i = 0; i < len; ++i) {
    const n = names[i] as string;
    if (n === "default") {
      hasDefault = true;
    } else if (n === "*") {
      hasWildcard = true;
    } else {
      named.push(n);
    }
  }
  // Node's CJS↔ESM interop ALWAYS exposes `default = module.exports`, even
  // when the module also has named `exports.x` keys (so info.exports is
  // non-empty). Deciding hasDefault from source kind — not from emptiness —
  // is what fixes `import def from "cjs-pkg-with-named-exports"`.
  //
  // rolldown's own verdict wins: it weighs syntax AND metadata (package `type`,
  // extension, plugin-set module types), which no extension test can reproduce —
  // a `.ts` under a CommonJS package is ESM if it uses `import`/`export`, and a
  // `.js` is CJS if it assigns `module.exports`. `isCjsOrJsonSource` is the
  // fallback for "unknown" and for the JSON case, which is not a format at all.
  const isCjsOrJson =
    inputFormat === "cjs" ||
    (inputFormat !== "es" &&
      isCjsOrJsonSource(entryPath, readNearestPackageJson(entryPath)?.json.type as string | undefined));
  return {
    hasDefault: hasDefault || isCjsOrJson,
    wildcards: hasWildcard || isEmpty,
    exports: buildSubpathExports(named, entryIndex),
  };
}

/**
 * `nameToSlot=true` emits `name as slot` (merge surface); `false` emits
 * `slot as name` (per-specifier proxy).
 */
function emitExportGroup(out: string, exports: readonly SubpathExport[], target: string, nameToSlot: boolean): string {
  const len = exports.length;
  out += "export { ";
  const e0 = exports[0] as SubpathExport;
  if (nameToSlot) {
    out += e0.emitName + " as " + e0.slot;
    for (let k = 1; k < len; ++k) {
      const e = exports[k] as SubpathExport;
      out += ", " + e.emitName + " as " + e.slot;
    }
  } else {
    out += e0.slot + " as " + e0.emitName;
    for (let k = 1; k < len; ++k) {
      const e = exports[k] as SubpathExport;
      out += ", " + e.slot + " as " + e.emitName;
    }
  }
  return out + " } from " + target + ";";
}

/**
 * Merged-module source re-exporting every unique entry's slots.
 * `classified[i]` aligns with `uniqueEntryPaths[i]`.
 */
function emitMergedSource(
  uniqueEntryPaths: readonly string[],
  classified: readonly ClassifiedEntry[],
  nativeDefaultIdx: number,
): string {
  let out = "";
  for (let i = 0, len = uniqueEntryPaths.length; i < len; ++i) {
    const c = classified[i] as ClassifiedEntry;
    const target = JSON.stringify(uniqueEntryPaths[i] as string);
    // Wildcard entries forward their named exports via `export *` (below), so
    // skip the slots here — creating them only re-exports internals that would
    // then leak through the proxy's `export *` (see generateProxyCode).
    if (c.exports.length > 0 && !c.wildcards) {
      out = emitExportGroup(out, c.exports, target, true);
      out += "\n";
    }
    if (c.hasDefault) {
      // The single wildcard entry keeps the chunk's native `default` so the
      // proxy's `export *` skips it; all others get an isolated slot.
      out +=
        i === nativeDefaultIdx
          ? "export { default } from " + target + ";\n"
          : "export { default as " + defaultSlot(i) + " } from " + target + ";\n";
    }
    if (c.wildcards) {
      out += "export * from " + target + ";\n";
    }
  }
  return out;
}

/** rolldown's detected module format; `undefined` on versions that don't report one. */
type ModuleInputFormat = "es" | "cjs" | "unknown" | undefined;

interface LoadedModuleInfo {
  exports?: string[] | undefined;
  importedIds?: readonly string[] | undefined;
  dynamicallyImportedIds?: readonly string[] | undefined;
  /** Experimental in rolldown; absent or "unknown" falls back to the extension test. */
  inputFormat?: ModuleInputFormat;
}
type ParseModuleId = typeof import("rolldown/utils").parseModuleId;
type RolldownPluginLoadCtx = {
  load(opts: { id: string; resolveDependencies?: boolean | undefined }): Promise<LoadedModuleInfo | null>;
};

/**
 * Queue a module's static + dynamic imports for the walk, skipping externals. rolldown names a module
 * imported with attributes by its id plus the attributes: an external matches by its raw id.
 */
function enqueueDeps(
  info: LoadedModuleInfo,
  queue: string[],
  visited: Set<string>,
  externalIds: ReadonlySet<string>,
  parseModuleId: ParseModuleId,
): void {
  const push = (id: string): void => {
    if (visited.has(id) || id.charCodeAt(0) === 0 || isNodeBuiltin(id)) {
      return;
    }
    // Visited even when external, so an external imported from many modules is parsed once.
    visited.add(id);
    if (!externalIds.has(parseModuleId(id).rawId)) {
      queue.push(id);
    }
  };
  const imported = info.importedIds;
  if (imported) {
    for (let i = 0, len = imported.length; i < len; ++i) {
      push(imported[i] as string);
    }
  }
  const dyn = info.dynamicallyImportedIds;
  if (dyn) {
    for (let i = 0, len = dyn.length; i < len; ++i) {
      push(dyn[i] as string);
    }
  }
}

export interface BuildMergePluginOptions {
  entries: Record<string, string>;
  mergedInputId: string;
  /** Output: filled at buildEnd with one record per declared specifier. */
  subpathInfo: Map<string, SubpathInfo>;
  /**
   * Output keyed by module path. Its PRESENCE enables cherry-pick: a single-pass
   * graph walk exposes every reachable module so deep imports resolve through the
   * shared chunk. Omit for declared-entries-only (`subpaths` off).
   */
  moduleSubpaths?: Map<string, SubpathInfo> | undefined;
  /** Populated by the externals plugin during the build; the walk skips these. */
  externalIds: ReadonlySet<string>;
  /** Per-build memoizing package.json reader. */
  readNearestPackageJson: ReadNearestPackageJson;
}

/**
 * Synthesizes `mergedInputId` re-exporting every entry (and, under cherry-pick,
 * every reachable module) as renamed slots; at `buildEnd` fills `subpathInfo`
 * (and `moduleSubpaths`) with the export shape the proxy generator consumes.
 */
export function buildMergePlugin(opts: BuildMergePluginOptions) {
  const { entries, mergedInputId, subpathInfo, moduleSubpaths, externalIds, readNearestPackageJson } = opts;
  const cherryPick = moduleSubpaths !== undefined;
  const filter = { id: new RegExp(`^${escapeRegex(mergedInputId)}$`) };

  // Declared unique entry paths + index; the walk appends reachable modules.
  const specifiers = Object.keys(entries);
  const uniqueEntryPaths: string[] = [];
  const entryIndexByPath = new Map<string, number>();
  for (let i = 0, len = specifiers.length; i < len; ++i) {
    const p = entries[specifiers[i] as string] as string;
    if (!entryIndexByPath.has(p)) {
      entryIndexByPath.set(p, uniqueEntryPaths.length);
      uniqueEntryPaths.push(p);
    }
  }
  /**
   * The packages the declared entries live in. Only a module of one of these can ever be
   * cherry-picked: a bare deep import must start with a declared key (the plugin's `resolveId`
   * filter) and resolves inside that key's package, and a path-spelled deep import is gated by the
   * plugin's `load` filter, built from these same roots.
   *
   * A slot for anything else is unreachable by construction — and worse than dead weight, since
   * re-exporting a module pins every one of its exports and stops rolldown shaking the parts of a
   * transitive dependency that nothing uses.
   */
  const servableRoots = new Set<string>();
  if (cherryPick) {
    for (let i = 0, len = uniqueEntryPaths.length; i < len; ++i) {
      const root = entryPackageRoot(uniqueEntryPaths[i] as string, readNearestPackageJson);
      if (root !== undefined) {
        servableRoots.add(root);
      }
    }
  }

  /**
   * Walked modules are traversed regardless; only these earn a slot. The module's OWN package has
   * to be a root — a path-prefix test would claim a nested `node_modules`, which sits inside the
   * root directory while belonging to a different package entirely.
   */
  const isServable = (id: string): boolean => {
    // A stylesheet (`css: "inline"` loads it as text) stays vite's: its CSS pipeline applies it, no proxy can.
    if (id.endsWith(".css")) {
      return false;
    }
    const root = entryPackageRoot(id, readNearestPackageJson);
    return root !== undefined && servableRoots.has(root);
  };

  const classified: ClassifiedEntry[] = [];
  // Entry index that uses the chunk's native `default` (leak-free) instead of a
  // `__precooked_D<i>` slot: only when there's a single declared wildcard+default
  // entry. -1 disables it. Set in `load`, consumed in `emitMergedSource`/`buildEnd`.
  let nativeDefaultIdx = -1;

  return {
    name: "vite-plugin-precooked:merge",
    resolveId: { filter, handler: (s: string) => s },
    load: {
      filter,
      async handler(this: RolldownPluginLoadCtx): Promise<string> {
        // Force-load declared entries. Under cherry-pick, resolveDependencies so
        // we can walk the graph; else we need only each entry's own exports.
        const declaredCount = uniqueEntryPaths.length;
        const infos = await Promise.all(
          uniqueEntryPaths.map((id) => this.load({ id, resolveDependencies: cherryPick })),
        );
        for (let i = 0; i < declaredCount; ++i) {
          classified[i] = classifyEntryExports(
            uniqueEntryPaths[i] as string,
            infos[i]?.exports,
            i,
            readNearestPackageJson,
            infos[i]?.inputFormat,
          );
        }
        // A lone wildcard+default entry can own the chunk's native `default`,
        // which `export *` skips — killing the default-slot namespace leak.
        const first = classified[0];
        nativeDefaultIdx = declaredCount === 1 && first && first.wildcards && first.hasDefault ? 0 : -1;

        if (cherryPick) {
          // Walk the reachable graph in THIS build. `this.load` parses each module once (rolldown
          // caches; the main traversal reuses), so it is one build, not two. Externals are skipped
          // — `this.load` on an external hangs.
          //
          // Traversal stays complete even though only `servableRoots` modules get a slot: a module
          // of a declared package can be reachable ONLY through a dependency of it, and dropping it
          // would leave a deep import loading a second copy from disk with no error to say so.
          const parseModuleId = (await loadRolldownUtils()).parseModuleId;
          const visited = new Set<string>(uniqueEntryPaths);
          const queue: string[] = [];
          for (const info of infos) {
            if (info) {
              enqueueDeps(info, queue, visited, externalIds, parseModuleId);
            }
          }
          await orderedWalk(
            queue,
            WALK_CONCURRENCY,
            (id) => this.load({ id, resolveDependencies: true }),
            (id, info) => {
              if (isServable(id)) {
                const idx = uniqueEntryPaths.length;
                entryIndexByPath.set(id, idx);
                uniqueEntryPaths.push(id);
                classified[idx] = classifyEntryExports(
                  id,
                  info?.exports,
                  idx,
                  readNearestPackageJson,
                  info?.inputFormat,
                );
              }
              if (info) {
                enqueueDeps(info, queue, visited, externalIds, parseModuleId);
              }
            },
          );
        }
        return emitMergedSource(uniqueEntryPaths, classified, nativeDefaultIdx);
      },
    },
    buildEnd() {
      // One SubpathInfo per unique entry; aliasing specifiers share the reference.
      const len = uniqueEntryPaths.length;
      const infoByEntryIdx: SubpathInfo[] = new Array(len);
      for (let i = 0; i < len; ++i) {
        const c = classified[i] as ClassifiedEntry;
        infoByEntryIdx[i] = {
          exports: c.exports,
          entryIndex: i,
          hasDefault: c.hasDefault,
          wildcards: c.wildcards,
          nativeDefault: i === nativeDefaultIdx,
        };
      }
      for (let i = 0, sLen = specifiers.length; i < sLen; ++i) {
        const specifier = specifiers[i] as string;
        const idx = entryIndexByPath.get(entries[specifier] as string);
        if (idx === undefined) {
          throw new Error(
            `vite-plugin-precooked: internal merge invariant failed for specifier ${JSON.stringify(specifier)}`,
          );
        }
        subpathInfo.set(specifier, infoByEntryIdx[idx] as SubpathInfo);
      }
      // Path-keyed: every reachable module → its export shape, for deep imports.
      // Keyed by comparable path so the serve-side resolver lookup matches on
      // Windows (its path may differ in separator/drive-case from the walk id).
      if (moduleSubpaths) {
        for (const [path, idx] of entryIndexByPath) {
          moduleSubpaths.set(toComparablePath(path), infoByEntryIdx[idx] as SubpathInfo);
        }
      }
    },
  };
}
