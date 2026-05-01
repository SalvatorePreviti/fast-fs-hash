/**
 * Synthetic-merge ESM module + per-specifier proxy.
 *
 * The plugin builds a synthetic merged module ({@link buildMergePlugin})
 * that lifts every entry's exports into renamed slots in one ESM file,
 * so rolldown can bundle the multi-entry build into a single chunk.
 * For each user-facing specifier, the plugin emits a tiny proxy module
 * ({@link generateProxyCode}) that re-exports the matching slots from
 * the on-disk bundle file under the original user-facing names. Slot
 * rename lets multi-entry bundles coexist without name collisions
 * (two entries can both export `default`); ESM live bindings travel
 * through the proxy unchanged.
 */
import { isIdentifier } from "./js-identifier.ts";
import type { ReadNearestPackageJson } from "./package-json.ts";
import { escapeRegex, isCjsSource, isJsonExtension } from "./path-utils.ts";

export const VIRTUAL_PREFIX = "virtual:precook:";

export interface SubpathExport {
  /** Original user-facing export name. */
  name: string;
  /** Identifier-safe slot in the merged module's surface. */
  slot: string;
  /**
   * `name` for identifier names, `JSON.stringify(name)` otherwise. Pre-
   * computed at classification time so the per-emit hot path skips a
   * fresh `isIdentifier` check per export.
   */
  emitName: string;
}

export interface SubpathInfo {
  exports: readonly SubpathExport[];
  /** Index in the bundle's `uniqueEntryPaths` order. */
  entryIndex: number;
  hasDefault: boolean;
  /**
   * True if the entry contains `export *` declarations. Rolldown's
   * plugin API doesn't expose the resolved name list for those, so we
   * forward verbatim through the merged module + proxy.
   */
  wildcards: boolean;
}

/**
 * One entry's export shape. CJS sources (rolldown synthesizes `default`
 * + named keys) and JSON sources both report `info.exports = []` — we
 * treat empty entries as having both `default` and a wildcard so
 * `import { x } from "pkg/sub"` resolves through `export *` at eval time.
 */
export interface ClassifiedEntry {
  hasDefault: boolean;
  wildcards: boolean;
  exports: SubpathExport[];
}

/** Parse `virtual:precook:<bundleName>:proxy:<specifier>` into its parts. */
export function parseVirtualId(id: string): { bundleName: string; specifier: string } | undefined {
  const rest = id.slice(VIRTUAL_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep < 0 || !rest.startsWith("proxy:", sep + 1)) {
    return undefined;
  }
  return { bundleName: rest.slice(0, sep), specifier: rest.slice(sep + "proxy:".length + 1) };
}

export function proxyVirtualId(bundleName: string, specifier: string): string {
  return VIRTUAL_PREFIX + bundleName + ":proxy:" + specifier;
}

// Slot prefix shared by both shapes. Long enough that collisions with
// real user identifiers are not a practical concern.
const SLOT_PREFIX = "__precooked_";

/**
 * Slot-name shapes (both prefixed by `__precooked_`):
 *
 * - Default:    `d_<i36>`
 * - Identifier name: `<i36>__<name>`   (double underscore)
 * - Other names:     `<i36>_<n36>`     (single + per-entry counter)
 *
 * The single-vs-double underscore separator means a real identifier
 * like `x3` lands at `__precooked_0__x3` and never collides with a
 * fallback slot `__precooked_0_3`.
 */

/**
 * Generate the proxy module source for one subpath. Re-exports each
 * named export from the merged bundle file under its original user-
 * facing name, restoring the slot rename done by the merge plugin.
 *
 * Hot path: called once per declared specifier per cold load.
 */
export function generateProxyCode(bundleFile: string, sub: SubpathInfo): string {
  const target = JSON.stringify(bundleFile);
  let out = "";
  if (sub.exports.length > 0) {
    out = emitExportGroup(out, sub.exports, target, false);
    out += "\n";
  }
  if (sub.hasDefault) {
    out += "export { ";
    out += SLOT_PREFIX + "d_" + sub.entryIndex.toString(36);
    out += " as default } from ";
    out += target;
    out += ";\n";
  }
  if (sub.wildcards) {
    // Forward `export *` declarations verbatim — name set wasn't
    // enumerable at build time. The merged module emitted the same
    // line for the entry; live bindings travel through.
    out += "export * from ";
    out += target;
    out += ";\n";
  }
  if (out.length === 0) {
    // Side-effect-only fallback. `import "specifier"` runs the entry.
    out = "import " + target + ";\n";
  }
  return out;
}

/**
 * Build {@link SubpathExport}s for one entry's named exports. Computed
 * once at classification time; the per-emit hot path consumes the
 * precomputed `slot` + `emitName` directly without re-checking
 * `isIdentifier`.
 */
function buildEntryExports(entryIndex: number, names: readonly string[]): SubpathExport[] {
  const len = names.length;
  const result: SubpathExport[] = new Array(len);
  const idx36 = entryIndex.toString(36);
  const slotIdPrefix = SLOT_PREFIX + idx36 + "__";
  const slotFbPrefix = SLOT_PREFIX + idx36 + "_";
  let nonIdentCount = 0;
  for (let i = 0; i < len; ++i) {
    const name = names[i] as string;
    if (isIdentifier(name)) {
      result[i] = { name, slot: slotIdPrefix + name, emitName: name };
    } else {
      result[i] = {
        name,
        slot: slotFbPrefix + nonIdentCount.toString(36),
        emitName: JSON.stringify(name),
      };
      nonIdentCount += 1;
    }
  }
  return result;
}

function classifyEntryExports(
  entryPath: string,
  all: readonly string[] | undefined,
  entryIndex: number,
  readNearestPackageJson: ReadNearestPackageJson
): ClassifiedEntry {
  const allLen = all?.length ?? 0;
  const isEmpty = allLen === 0;
  const pkg = readNearestPackageJson(entryPath);
  const cjsLike =
    isEmpty && (isCjsSource(entryPath, pkg?.json.type as string | undefined) || isJsonExtension(entryPath));
  let hasDefault = false;
  let hasWildcard = false;
  const named: string[] = [];
  if (all) {
    for (let i = 0; i < allLen; ++i) {
      const n = all[i] as string;
      if (n === "default") {
        hasDefault = true;
      } else if (n === "*") {
        hasWildcard = true;
      } else {
        named.push(n);
      }
    }
  }
  return {
    hasDefault: hasDefault || cjsLike,
    wildcards: hasWildcard || isEmpty,
    exports: buildEntryExports(entryIndex, named),
  };
}

/**
 * Emit `export { a as A, b as B, … } from <target>;`. `nameToSlot=true`
 * for the merge surface (`name as slot`); `false` for the per-specifier
 * proxy (`slot as name`). The branch is hoisted out of the inner loop
 * — two specialized loops are cheaper than checking the flag per export.
 */
function emitExportGroup(out: string, exports: readonly SubpathExport[], target: string, nameToSlot: boolean): string {
  const len = exports.length;
  out += "export { ";
  if (nameToSlot) {
    for (let k = 0; k < len; ++k) {
      const e = exports[k] as SubpathExport;
      if (k > 0) {
        out += ", ";
      }
      out += e.emitName;
      out += " as ";
      out += e.slot;
    }
  } else {
    for (let k = 0; k < len; ++k) {
      const e = exports[k] as SubpathExport;
      if (k > 0) {
        out += ", ";
      }
      out += e.slot;
      out += " as ";
      out += e.emitName;
    }
  }
  out += " } from ";
  out += target;
  out += ";";
  return out;
}

/**
 * Emit the merged module: per unique entry, lift named exports into
 * renamed slots + default into a slot + forward any `export *`
 * declarations verbatim. ESM live bindings travel end-to-end.
 *
 * `classified[i]` aligns positionally with `uniqueEntryPaths[i]` —
 * array lookup avoids the Map.get hash-walk per entry.
 */
function emitMergedSource(uniqueEntryPaths: readonly string[], classified: readonly ClassifiedEntry[]): string {
  let out = "";
  for (let i = 0, len = uniqueEntryPaths.length; i < len; ++i) {
    const c = classified[i];
    if (!c) {
      continue;
    }
    const target = JSON.stringify(uniqueEntryPaths[i] as string);
    if (c.exports.length > 0) {
      out = emitExportGroup(out, c.exports, target, true);
      out += "\n";
    }
    if (c.hasDefault) {
      out += "export { default as ";
      out += SLOT_PREFIX + "d_" + i.toString(36);
      out += " } from ";
      out += target;
      out += ";\n";
    }
    if (c.wildcards) {
      out += "export * from ";
      out += target;
      out += ";\n";
    }
  }
  return out;
}

type RolldownPluginLoadCtx = {
  load(opts: { id: string; resolveDependencies?: boolean }): Promise<{ exports?: string[] } | null>;
};

export interface BuildMergePluginOptions {
  entries: Record<string, string>;
  mergedInputId: string;
  uniqueEntryPaths: readonly string[];
  entryIndexByPath: ReadonlyMap<string, number>;
  /** Output: filled at buildEnd with one record per declared specifier. */
  subpathInfo: Map<string, SubpathInfo>;
  /** Per-build memoizing package.json reader (lifetime = one build). */
  readNearestPackageJson: ReadNearestPackageJson;
}

const EMPTY_EXPORTS: readonly SubpathExport[] = [];

/**
 * The merge plugin: turns `mergedInputId` into ESM source that
 * re-exports each entry as its own opaque namespace, and at buildEnd
 * populates `subpathInfo` with the per-specifier export-name list
 * (read later by the proxy generator).
 */
export function buildMergePlugin(opts: BuildMergePluginOptions) {
  const { entries, mergedInputId, uniqueEntryPaths, entryIndexByPath, subpathInfo, readNearestPackageJson } = opts;
  const filter = { id: new RegExp(`^${escapeRegex(mergedInputId)}$`) };
  // `classified[i]` aligns positionally with `uniqueEntryPaths[i]`.
  // Array indexing beats Map.get on every emit; the dominant work
  // here is rolldown's `this.load` for each entry — but the hot loop
  // in emitMergedSource walks this array per entry.
  const classified: ClassifiedEntry[] = new Array(uniqueEntryPaths.length);
  return {
    name: "vite-plugin-precooked:merge",
    resolveId: { filter, handler: (s: string) => s },
    load: {
      filter,
      async handler(this: RolldownPluginLoadCtx): Promise<string> {
        // We synthesize the merged module's source HERE — before
        // buildEnd, before rolldown traverses the merged file's
        // `from "..."` references. To emit `export { x as slot, … }
        // from "<entry>"` lines, we need each entry's export list.
        //
        // `this.load({ id })` walks rolldown's resolveId + load + parse
        // pipeline for that id and returns `info.exports` (AST-derived
        // names + literal `"*"` strings per `export *` declaration).
        // Rolldown caches the loaded module, so when its main traversal
        // encounters the same id later, the work is reused — we're
        // moving the parse forward in time, not duplicating it.
        //
        // Promise.all because the N entry parses are independent — let
        // rolldown's worker pool run them concurrently. Sequential
        // would block the merged-source emission on max(N × parse_time)
        // instead of max(parse_time).
        const len = uniqueEntryPaths.length;
        const tasks: Promise<void>[] = new Array(len);
        for (let i = 0; i < len; ++i) {
          const entryPath = uniqueEntryPaths[i] as string;
          // `resolveDependencies: false` — we only need this entry's
          // own export list, not its imports. Rolldown's main traversal
          // will resolve the deps later when it walks the merged
          // module's `from "..."` references. Skipping the dep-resolve
          // wait per entry shortens the critical path before we can
          // emit the merged source.
          tasks[i] = this.load({ id: entryPath, resolveDependencies: false }).then((info) => {
            classified[i] = classifyEntryExports(entryPath, info?.exports, i, readNearestPackageJson);
          });
        }
        await Promise.all(tasks);
        return emitMergedSource(uniqueEntryPaths, classified);
      },
    },
    buildEnd() {
      // Build one SubpathInfo per unique entry path, then map every
      // declared specifier to it. Specifiers that alias the same entry
      // share the SubpathInfo object — N specifiers, M unique entries,
      // M < N typically: M allocations instead of N.
      const len = uniqueEntryPaths.length;
      const infoByEntryIdx: SubpathInfo[] = new Array(len);
      for (let i = 0; i < len; ++i) {
        const c = classified[i];
        infoByEntryIdx[i] = {
          exports: c?.exports ?? EMPTY_EXPORTS,
          entryIndex: i,
          hasDefault: c?.hasDefault ?? false,
          wildcards: c?.wildcards ?? false,
        };
      }
      const specifiers = Object.keys(entries);
      for (let i = 0, sLen = specifiers.length; i < sLen; ++i) {
        const specifier = specifiers[i] as string;
        const entryPath = entries[specifier] as string;
        const idx = entryIndexByPath.get(entryPath) ?? 0;
        subpathInfo.set(specifier, infoByEntryIdx[idx] as SubpathInfo);
      }
    },
  };
}
