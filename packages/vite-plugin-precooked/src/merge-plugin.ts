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
 * Slot shapes — all prefixed by `__precooked_`:
 * - default: `d_<i36>`
 * - identifier name: `<i36>__<name>` (double underscore)
 * - other names: `<i36>_<n36>` (single + per-entry counter)
 *
 * Single-vs-double underscore separator means `x3` lands at
 * `__precooked_0__x3` and never collides with fallback `__precooked_0_3`.
 *
 * @internal
 */
export const SLOT_PREFIX = "__precooked_";

/**
 * Proxy module source for one subpath: re-exports each named export
 * from the merged bundle file under its original user-facing name.
 * `quotedFile` is the already-`JSON.stringify`'d bundle file path.
 */
export function generateProxyCode(quotedFile: string, sub: SubpathInfo): string {
  let out = "";
  if (sub.exports.length > 0) {
    out = emitExportGroup(out, sub.exports, quotedFile, false);
    out += "\n";
  }
  if (sub.hasDefault) {
    out += "export { " + SLOT_PREFIX + "d_" + sub.entryIndex.toString(36) + " as default } from " + quotedFile + ";\n";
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
  // CJS-like / JSON entries: rolldown synthesizes default + named keys
  // at codegen but doesn't expose them via info.exports.
  let cjsLike = false;
  if (isEmpty) {
    const pkg = readNearestPackageJson(entryPath);
    cjsLike = isCjsOrJsonSource(entryPath, pkg?.json.type as string | undefined);
  }
  return {
    hasDefault: hasDefault || cjsLike,
    wildcards: hasWildcard || isEmpty,
    exports,
  };
}

/**
 * Emit `export { a as A, b as B, … } from <target>;`.
 * `nameToSlot=true` for the merge surface (`name as slot`); `false` for
 * the per-specifier proxy (`slot as name`).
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
 * Merged-module source: per unique entry, lift named exports into
 * renamed slots, default into its own slot, and forward `export *`
 * verbatim. `classified[i]` aligns with `uniqueEntryPaths[i]`.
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
      out += "export { default as " + SLOT_PREFIX + "d_" + i.toString(36) + " } from " + target + ";\n";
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
  /** Per-build memoizing package.json reader. */
  readNearestPackageJson: ReadNearestPackageJson;
}

/**
 * Plugin that synthesizes `mergedInputId` as ESM re-exporting each
 * entry's slots, and at `buildEnd` fills `subpathInfo` with the
 * per-specifier export shape consumed by the proxy generator.
 */
export function buildMergePlugin(opts: BuildMergePluginOptions) {
  const { entries, mergedInputId, uniqueEntryPaths, entryIndexByPath, subpathInfo, readNearestPackageJson } = opts;
  const filter = { id: new RegExp(`^${escapeRegex(mergedInputId)}$`) };
  const classified: ClassifiedEntry[] = new Array(uniqueEntryPaths.length);
  return {
    name: "vite-plugin-precooked:merge",
    resolveId: { filter, handler: (s: string) => s },
    load: {
      filter,
      async handler(this: RolldownPluginLoadCtx): Promise<string> {
        // Force-load each entry through rolldown's pipeline up front so
        // we have every entry's export list before emitting the merged
        // source. Rolldown caches by id, so the main traversal reuses
        // these parses. `resolveDependencies: false`: we only need this
        // entry's own exports, not its imports.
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
    },
  };
}
