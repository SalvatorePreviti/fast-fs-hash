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
const PROXY_INFIX = ":proxy:";

export interface SubpathExport {
  name: string;
  /** Identifier-safe slot in the merged module's surface. */
  slot: string;
  /**
   * `name` for identifiers, `JSON.stringify(name)` otherwise. Pre-
   * computed so the per-emit hot path skips an `isIdentifier` check.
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
  const proxyAt = id.indexOf(PROXY_INFIX, VIRTUAL_PREFIX.length);
  if (proxyAt < 0) {
    return undefined;
  }
  return { bundleName: id.slice(VIRTUAL_PREFIX.length, proxyAt), specifier: id.slice(proxyAt + PROXY_INFIX.length) };
}

export function proxyVirtualId(bundleName: string, specifier: string): string {
  return VIRTUAL_PREFIX + bundleName + PROXY_INFIX + specifier;
}

// Slot prefix shared by both shapes. Long enough that collisions with
// real user identifiers are not a practical concern.
const SLOT_PREFIX = "__precooked_";

/**
 * Slot-name shapes (all prefixed by `__precooked_`):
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
 * `quotedFile` is the already-`JSON.stringify`'d bundle file path —
 * pre-quote once at the call site when emitting many proxies for the
 * same bundle file (the common case: N specifiers per bundle all
 * pointing at one merged artifact).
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
  // Side-effect-only fallback. `import "specifier"` runs the entry.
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
  // Build SubpathExport[] directly from the input — skips an
  // intermediate `string[]` allocation we'd otherwise pass through a
  // separate `buildEntryExports` step. Pre-size to `len` (upper bound;
  // `default`/`*` get filtered out and the array is truncated below).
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
  // Empty CJS-like / JSON entries: rolldown synthesizes default +
  // named keys at codegen time but doesn't surface them via info.exports.
  let cjsLike = false;
  if (isEmpty) {
    const pkg = readNearestPackageJson(entryPath);
    cjsLike = isCjsSource(entryPath, pkg?.json.type as string | undefined) || isJsonExtension(entryPath);
  }
  return {
    hasDefault: hasDefault || cjsLike,
    wildcards: hasWildcard || isEmpty,
    exports,
  };
}

/**
 * Emit `export { a as A, b as B, … } from <target>;`. `nameToSlot=true`
 * for the merge surface (`name as slot`); `false` for the per-specifier
 * proxy (`slot as name`). The branch is hoisted out of the inner loop —
 * two specialized loops are cheaper than checking the flag per export.
 */
function emitExportGroup(out: string, exports: readonly SubpathExport[], target: string, nameToSlot: boolean): string {
  const len = exports.length;
  out += "export { ";
  // First element has no leading separator — splitting `k=0` out of
  // the loop kills the per-iteration `if (k > 0)` branch. Two
  // specialized loops (nameToSlot / slotToName) so the inner
  // expression is straight-line.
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
 * Emit the merged module: per unique entry, lift named exports into
 * renamed slots + default into a slot + forward any `export *`
 * declarations verbatim. ESM live bindings travel end-to-end.
 *
 * `classified[i]` aligns positionally with `uniqueEntryPaths[i]`.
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
  load(opts: { id: string; resolveDependencies?: boolean }): Promise<{ exports?: string[] } | null>;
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
 * The merge plugin: turns `mergedInputId` into ESM source that
 * re-exports each entry as its own opaque namespace, and at buildEnd
 * populates `subpathInfo` with the per-specifier export shape (read
 * later by the proxy generator).
 */
export function buildMergePlugin(opts: BuildMergePluginOptions) {
  const { entries, mergedInputId, uniqueEntryPaths, entryIndexByPath, subpathInfo, readNearestPackageJson } = opts;
  const filter = { id: new RegExp(`^${escapeRegex(mergedInputId)}$`) };
  // `classified[i]` aligns positionally with `uniqueEntryPaths[i]`.
  const classified: ClassifiedEntry[] = new Array(uniqueEntryPaths.length);
  return {
    name: "vite-plugin-precooked:merge",
    resolveId: { filter, handler: (s: string) => s },
    load: {
      filter,
      async handler(this: RolldownPluginLoadCtx): Promise<string> {
        // We synthesize the merged module's source HERE, before
        // buildEnd, before rolldown traverses the merged file's
        // `from "..."` references. Emitting `export { x as slot, … }
        // from "<entry>"` lines requires each entry's export list, so
        // we force-load each through rolldown's pipeline up front.
        // Rolldown caches loaded modules by id, so its main traversal
        // reuses these parses — we're moving the work forward in time,
        // not duplicating it.
        //
        // `resolveDependencies: false`: we only need this entry's own
        // export list, not its imports — they'll get resolved by the
        // main traversal of the merged module's `from "..."` references.
        // Promise.all because the N parses are independent.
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
      // One SubpathInfo per unique entry; specifiers that alias the same
      // entry share the SubpathInfo reference (M unique < N specifiers
      // typically → M allocations instead of N).
      const len = uniqueEntryPaths.length;
      const infoByEntryIdx: SubpathInfo[] = new Array(len);
      for (let i = 0; i < len; ++i) {
        const c = classified[i] as ClassifiedEntry;
        infoByEntryIdx[i] = { exports: c.exports, entryIndex: i, hasDefault: c.hasDefault, wildcards: c.wildcards };
      }
      const specifiers = Object.keys(entries);
      for (let i = 0, sLen = specifiers.length; i < sLen; ++i) {
        const specifier = specifiers[i] as string;
        const idx = entryIndexByPath.get(entries[specifier] as string) ?? 0;
        subpathInfo.set(specifier, infoByEntryIdx[idx] as SubpathInfo);
      }
    },
  };
}
