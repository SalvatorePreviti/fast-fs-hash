import { isIdentifier } from "./js-identifier.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import { escapeRegex, isCjsOrJsonSource } from "./path-utils.ts";

export const VIRTUAL_PREFIX = "virtual:precook:";

export interface SubpathExport {
  name: string;
  /** Identifier-safe slot name on the merged module's surface. */
  slot: string;
  /** `name` for identifiers, `JSON.stringify(name)` otherwise. */
  emitName: string;
}

export interface SubpathInfo {
  exports: readonly SubpathExport[];
  /** Index in the bundle's `uniqueEntryPaths` order. */
  entryIndex: number;
  hasDefault: boolean;
  /** True if the entry contains `export *` declarations. */
  wildcards: boolean;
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
 * Proxy module for one subpath: re-exports the merged bundle's names
 * under their user-facing names. `quotedFile` is already `JSON.stringify`'d.
 */
export function generateProxyCode(quotedFile: string, sub: SubpathInfo): string {
  let out = "";
  if (sub.exports.length > 0) {
    out = emitExportGroup(out, sub.exports, quotedFile, false);
    out += "\n";
  }
  if (sub.hasDefault) {
    out += "export { " + defaultSlot(sub.entryIndex) + " as default } from " + quotedFile + ";\n";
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
  readNearestPackageJson: ReadNearestPackageJson
): ClassifiedEntry {
  const names = all ?? [];
  const len = names.length;
  const isEmpty = len === 0;
  const idx36 = entryIndex.toString(36);
  const slotIdPrefix = SLOT_PREFIX + idx36 + "__";
  const slotFbPrefix = SLOT_PREFIX + idx36 + "_";
  const exports: SubpathExport[] = new Array(len);
  let exportCount = 0;
  let nonIdentCount = 0;
  let hasDefault = false;
  let hasWildcard = false;
  for (let i = 0; i < len; ++i) {
    const n = names[i] as string;
    if (n === "default") {
      hasDefault = true;
    } else if (n === "*") {
      hasWildcard = true;
    } else if (isIdentifier(n)) {
      exports[exportCount++] = { name: n, slot: slotIdPrefix + n, emitName: n };
    } else {
      exports[exportCount++] = {
        name: n,
        slot: slotFbPrefix + nonIdentCount.toString(36),
        emitName: JSON.stringify(n),
      };
      nonIdentCount += 1;
    }
  }
  exports.length = exportCount;
  // Node's CJS↔ESM interop ALWAYS exposes `default = module.exports`, even
  // when the module also has named `exports.x` keys (so info.exports is
  // non-empty). Deciding hasDefault from source kind — not from emptiness —
  // is what fixes `import def from "cjs-pkg-with-named-exports"`.
  const pkg = readNearestPackageJson(entryPath);
  const isCjsOrJson = isCjsOrJsonSource(entryPath, pkg?.json.type as string | undefined);
  return {
    hasDefault: hasDefault || isCjsOrJson,
    wildcards: hasWildcard || isEmpty,
    exports,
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
function emitMergedSource(uniqueEntryPaths: readonly string[], classified: readonly ClassifiedEntry[]): string {
  let out = "";
  for (let i = 0, len = uniqueEntryPaths.length; i < len; ++i) {
    const c = classified[i] as ClassifiedEntry;
    const target = JSON.stringify(uniqueEntryPaths[i] as string);
    if (c.exports.length > 0) {
      out = emitExportGroup(out, c.exports, target, true);
      out += "\n";
    }
    if (c.hasDefault) {
      out += "export { default as " + defaultSlot(i) + " } from " + target + ";\n";
    }
    if (c.wildcards) {
      out += "export * from " + target + ";\n";
    }
  }
  return out;
}

type RolldownPluginLoadCtx = {
  load(opts: {
    id: string;
    resolveDependencies?: boolean | undefined;
  }): Promise<{ exports?: string[] | undefined } | null>;
};

export interface BuildMergePluginOptions {
  entries: Record<string, string>;
  mergedInputId: string;
  uniqueEntryPaths: readonly string[];
  entryIndexByPath: ReadonlyMap<string, number>;
  /** Output: filled at buildEnd with one record per declared specifier. */
  subpathInfo: Map<string, SubpathInfo>;
  /**
   * Output: filled at buildEnd with one record per unique entry PATH (keyed by
   * the entry/module path). In the two-pass build this is every reachable
   * module, so a deep import can resolve through the shared chunk.
   */
  moduleSubpaths?: Map<string, SubpathInfo> | undefined;
  /** Per-build memoizing package.json reader. */
  readNearestPackageJson: ReadNearestPackageJson;
}

/**
 * Synthesizes `mergedInputId` and, at `buildEnd`, fills `subpathInfo`
 * with the per-specifier export shape the proxy generator consumes.
 */
export function buildMergePlugin(opts: BuildMergePluginOptions) {
  const {
    entries,
    mergedInputId,
    uniqueEntryPaths,
    entryIndexByPath,
    subpathInfo,
    moduleSubpaths,
    readNearestPackageJson,
  } = opts;
  const filter = { id: new RegExp(`^${escapeRegex(mergedInputId)}$`) };
  const classified: ClassifiedEntry[] = new Array(uniqueEntryPaths.length);
  return {
    name: "vite-plugin-precooked:merge",
    resolveId: { filter, handler: (s: string) => s },
    load: {
      filter,
      async handler(this: RolldownPluginLoadCtx): Promise<string> {
        // Force-load every entry up front to get its export list before emitting
        // the merged source; rolldown caches by id so the main traversal reuses
        // these parses. `resolveDependencies: false` — we need only own exports.
        const len = uniqueEntryPaths.length;
        const tasks: Promise<void>[] = new Array(len);
        for (let i = 0; i < len; ++i) {
          const entryPath = uniqueEntryPaths[i] as string;
          tasks[i] = this.load({ id: entryPath, resolveDependencies: false }).then((info) => {
            classified[i] = classifyEntryExports(entryPath, info?.exports, i, readNearestPackageJson);
          });
        }
        await Promise.all(tasks);
        return emitMergedSource(uniqueEntryPaths, classified);
      },
    },
    buildEnd() {
      // One SubpathInfo per unique entry; aliasing specifiers share the
      // reference (M unique allocations instead of N).
      const len = uniqueEntryPaths.length;
      const infoByEntryIdx: SubpathInfo[] = new Array(len);
      for (let i = 0; i < len; ++i) {
        const c = classified[i] as ClassifiedEntry;
        infoByEntryIdx[i] = { exports: c.exports, entryIndex: i, hasDefault: c.hasDefault, wildcards: c.wildcards };
      }
      const specifiers = Object.keys(entries);
      for (let i = 0, sLen = specifiers.length; i < sLen; ++i) {
        const specifier = specifiers[i] as string;
        const idx = entryIndexByPath.get(entries[specifier] as string);
        if (idx === undefined) {
          throw new Error(
            `vite-plugin-precooked: internal merge invariant failed for specifier ${JSON.stringify(specifier)}`
          );
        }
        subpathInfo.set(specifier, infoByEntryIdx[idx]);
      }
      // Path-keyed map: every unique entry path (in the two-pass build, every
      // reachable module) → its export shape, for deep-import resolution.
      if (moduleSubpaths) {
        for (const [path, idx] of entryIndexByPath) {
          moduleSubpaths.set(path, infoByEntryIdx[idx] as SubpathInfo);
        }
      }
    },
  };
}
