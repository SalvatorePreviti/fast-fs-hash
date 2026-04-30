/**
 * Synthetic-merge ESM module + per-specifier proxy.
 *
 * This module owns the surface that turns a multi-entry rolldown build
 * into a single chunk:
 *
 *   1. The plugin builds a synthetic merged module (see
 *      {@link buildMergePlugin}) that lifts every entry's exports into
 *      renamed slots in one ESM file. Rolldown bundles that file plus
 *      its imports into one chunk.
 *   2. For every user-facing specifier (`pkg`, `pkg/sub`, …) the plugin
 *      emits a tiny proxy module (see {@link generateProxyCode}) that
 *      re-exports the matching slots from the on-disk bundle file
 *      under the original user-facing names.
 *
 * The slot rename is what lets multi-entry bundles coexist without
 * name collisions (two entries can both export `default`, two can
 * both export `parse`, …) while ESM live bindings travel through the
 * proxy unchanged.
 */
import { readNearestPackageJson } from "./package-json.ts";
import { escapeRegex, isCjsSource, isJsonExtension } from "./path-utils.ts";

export const VIRTUAL_PREFIX = "virtual:precook:";

export interface SubpathExport {
  /** Original export name as users see it (may be a non-identifier string). */
  name: string;
  /** Identifier-safe slot in the merged module's surface. */
  slot: string;
}

export interface SubpathInfo {
  /** This subpath's entry's named exports (excluding `default`), with slot mapping. */
  exports: readonly SubpathExport[];
  /**
   * Index of this subpath's entry within the bundle's `uniqueEntryPaths`
   * order. Multiple specifiers sharing the same entry path share an index.
   */
  entryIndex: number;
  /** True if this subpath's entry has a `default` export. */
  hasDefault: boolean;
  /**
   * True if this subpath's entry contains one or more `export *` declarations.
   * Rolldown's plugin API doesn't expose the resolved name list for those
   * (it returns one literal `"*"` string per declaration), so we forward them
   * verbatim through the merged module and the proxy. Single-entry barrels
   * like date-fns, jsdom, or react land here.
   */
  wildcards: boolean;
}

/**
 * One entry's export shape after walking its rolldown `info.exports`.
 * CJS sources (rolldown synthesizes `default` plus `module.exports.x`
 * named keys) and JSON sources both report `info.exports = []` through
 * the public hook API — empty CJS-like / JSON entries get treated as
 * having both `default` and a wildcard so `import { x } from "pkg/sub"`
 * resolves through the `export * from <entry>` line at evaluation time.
 */
export interface ClassifiedEntry {
  hasDefault: boolean;
  wildcards: boolean;
  exports: SubpathExport[];
}

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Reserved words and other names that need quoting when used as the
 * SOURCE side of `export { x as y } from`. The `as` side accepts any
 * IdentifierName (reserved words OK), so we only need to guard the
 * source side. Names that appear here force the JSON-quoted ESM
 * string-name form `export { "switch" as foo }`.
 *
 * `default` is excluded because we route it through the dedicated
 * default-slot path, never as a named export.
 */
const RESERVED_WORDS = new Set<string>([
  // Reserved
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  // Strict-mode reserved
  "implements",
  "interface",
  "let",
  "package",
  "private",
  "protected",
  "public",
  "static",
  "yield",
  // Future / contextual
  "await",
  "async",
]);

function isIdentifier(name: string): boolean {
  return IDENTIFIER_RE.test(name) && !RESERVED_WORDS.has(name);
}

/** Parse `virtual:precook:<bundleName>:proxy:<specifier>` into its parts. */
export function parseVirtualId(id: string): { bundleName: string; kind: "proxy"; specifier: string } | undefined {
  const rest = id.slice(VIRTUAL_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep < 0) {
    return undefined;
  }
  const bundleName = rest.slice(0, sep);
  const tail = rest.slice(sep + 1);
  if (tail.startsWith("proxy:")) {
    return { bundleName, kind: "proxy", specifier: tail.slice("proxy:".length) };
  }
  return undefined;
}

export function proxyVirtualId(bundleName: string, specifier: string): string {
  return `${VIRTUAL_PREFIX}${bundleName}:proxy:${specifier}`;
}

// Slot prefix shared by both shapes. Long enough that collisions with
// real user identifiers are not a practical concern.
const SLOT_PREFIX = "__precooked_";

/**
 * Slot name for an entry's default export. Shape: `__precooked_d_<i36>`,
 * where `<i36>` is the entry index in base-36 (`0-9a-z`) so it stays
 * one or two chars at realistic entry counts.
 */
function defaultSlot(entryIndex: number): string {
  return SLOT_PREFIX + "d_" + entryIndex.toString(36);
}

/**
 * Slot name for one of an entry's named exports.
 *
 * Two distinct shapes, separated by their separator so they cannot collide:
 *
 * - Identifier names use a **double-underscore** separator and the literal
 *   name as suffix: `__precooked_<i36>__<name>` (e.g. `__precooked_0__counter`).
 *   Reads naturally in stack traces.
 * - Non-identifier names (e.g. an `export { foo as "kebab-case" }`
 *   string-name export) use a **single-underscore** separator and a
 *   per-entry base-36 counter: `__precooked_<i36>_<n36>` (e.g.
 *   `__precooked_0_3`, `__precooked_0_z` for the 36th).
 *
 * Because the counter form has only one underscore between `<i>` and the
 * digit and the identifier form has two, a real user identifier like `x3`
 * lands at `__precooked_0__x3` (double underscore) and never collides
 * with a fallback slot `__precooked_0_3`.
 */
function namedSlot(entryIndex: number, name: string, fallbackCounter: number): string {
  const i = entryIndex.toString(36);
  return isIdentifier(name) ? SLOT_PREFIX + i + "__" + name : SLOT_PREFIX + i + "_" + fallbackCounter.toString(36);
}

/**
 * Generate the proxy module source for a single subpath. Re-exports each
 * named export from the merged bundle file under its original user-facing
 * name, restoring the slot rename done by the merge plugin (see
 * {@link namedSlot} / {@link defaultSlot}).
 *
 * The `export { renamed as name } from "<file>"` form preserves ESM live
 * bindings end-to-end and lets vitest externalize the abs-path import.
 * Non-identifier user names are emitted as ESM string-name exports.
 *
 * Hot path: called once per declared specifier per cold load. Plain
 * string concatenation beats template-string + intermediate array
 * allocations measurably for jsdom-class subpath counts (~80 specifiers).
 */
export function generateProxyCode(bundleFile: string, sub: SubpathInfo): string {
  const target = JSON.stringify(bundleFile);
  let out = "";
  const sep = (): string => (out.length > 0 ? "\n" : "");
  if (sub.exports.length > 0) {
    out = emitNamedExportGroup(out, sub.exports, target, false);
  }
  if (sub.hasDefault) {
    out += sep();
    out += "export { ";
    out += defaultSlot(sub.entryIndex);
    out += " as default } from ";
    out += target;
    out += ";";
  }
  if (sub.wildcards) {
    // The entry contains `export *` re-exports whose name set we couldn't
    // enumerate at build time. Forward them verbatim through the merged
    // module (which itself emitted the same `export *` line for the entry).
    out += sep();
    out += "export * from ";
    out += target;
    out += ";";
  }
  if (out.length === 0) {
    // Defensive fallback for entries whose export set is empty (rare;
    // side-effect-only modules). `import "specifier"` still works.
    out = "import " + target + ";";
  }
  return out + "\n";
}

/**
 * Build the renamed-slot mapping for one entry's named exports.
 * Identifier names get a readable slot (`__precooked_<i>__name`);
 * non-identifier names get a counter-based fallback slot. See
 * {@link namedSlot} for the encoding.
 */
function buildEntryExports(entryIndex: number, names: readonly string[]): SubpathExport[] {
  const len = names.length;
  const result: SubpathExport[] = new Array(len);
  let nonIdentifierCounter = 0;
  for (let i = 0; i < len; ++i) {
    const name = names[i] as string;
    const slot = namedSlot(entryIndex, name, nonIdentifierCounter);
    if (!isIdentifier(name)) {
      nonIdentifierCounter += 1;
    }
    result[i] = { name, slot };
  }
  return result;
}

function classifyEntryExports(entryPath: string, all: readonly string[], entryIndex: number): ClassifiedEntry {
  const allLen = all.length;
  const isEmpty = allLen === 0;
  const pkg = readNearestPackageJson(entryPath);
  const cjsLike =
    isEmpty && (isCjsSource(entryPath, pkg?.json.type as string | undefined) || isJsonExtension(entryPath));
  let hasDefault = false;
  let hasWildcard = false;
  const named: string[] = [];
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
  return {
    hasDefault: hasDefault || cjsLike,
    wildcards: hasWildcard || isEmpty,
    exports: buildEntryExports(entryIndex, named),
  };
}

/**
 * Emit `export { a as A, b as B, … } from <target>;` — used both for the
 * `name → slot` rename in {@link emitMergedSource} and (with arguments
 * swapped) for the `slot → name` rename in {@link generateProxyCode}.
 */
function emitNamedExportGroup(
  out: string,
  exports: readonly SubpathExport[],
  target: string,
  /** When true, emit `name as slot`; when false, `slot as name`. */
  nameToSlot: boolean
): string {
  out += "export { ";
  for (let k = 0, len = exports.length; k < len; ++k) {
    const e = exports[k] as SubpathExport;
    if (k > 0) {
      out += ", ";
    }
    const safeName = isIdentifier(e.name) ? e.name : JSON.stringify(e.name);
    if (nameToSlot) {
      out += safeName;
      out += " as ";
      out += e.slot;
    } else {
      out += e.slot;
      out += " as ";
      out += safeName;
    }
  }
  out += " } from ";
  out += target;
  out += ";";
  return out;
}

/**
 * Emit the merged module's source: for each unique entry path, lift
 * its named exports into renamed slots, lift its default into a slot,
 * and forward any `export *` declarations verbatim. `export { x as y }
 * from "..."` preserves ESM live bindings end-to-end.
 *
 * Hot path: called once per cache miss. Single-pass string concat
 * (no intermediate arrays, no templates) keeps allocations to one
 * growing string + one `JSON.stringify` per entry.
 */
function emitMergedSource(
  uniqueEntryPaths: readonly string[],
  classified: ReadonlyMap<string, ClassifiedEntry>
): string {
  let out = "";
  const sep = (): string => (out.length > 0 ? "\n" : "");
  for (let i = 0, ePathsLen = uniqueEntryPaths.length; i < ePathsLen; ++i) {
    const entryPath = uniqueEntryPaths[i] as string;
    const c = classified.get(entryPath);
    if (!c) {
      continue;
    }
    const target = JSON.stringify(entryPath);
    if (c.exports.length > 0) {
      out += sep();
      out = emitNamedExportGroup(out, c.exports, target, true);
    }
    if (c.hasDefault) {
      out += sep();
      out += "export { default as ";
      out += defaultSlot(i);
      out += " } from ";
      out += target;
      out += ";";
    }
    if (c.wildcards) {
      out += sep();
      out += "export * from ";
      out += target;
      out += ";";
    }
  }
  return out;
}

type RolldownPluginLoadCtx = {
  load(opts: { id: string }): Promise<{ exports?: string[] } | null>;
};

type RolldownPluginEndCtx = {
  getModuleInfo(id: string): { exports?: string[] } | null;
};

export interface BuildMergePluginOptions {
  entries: Record<string, string>;
  mergedInputId: string;
  uniqueEntryPaths: readonly string[];
  entryIndexByPath: ReadonlyMap<string, number>;
  /** Output: filled at buildEnd with one record per declared specifier. */
  subpathInfo: Map<string, SubpathInfo>;
}

/**
 * The merge plugin: turns the synthetic `mergedInputId` into ESM source
 * that re-exports each entry as its own opaque namespace, and collects
 * per-specifier export-name lists at buildEnd into the shared
 * `subpathInfo` map (read later by the proxy generator).
 */
export function buildMergePlugin(opts: BuildMergePluginOptions) {
  const { entries, mergedInputId, uniqueEntryPaths, entryIndexByPath, subpathInfo } = opts;
  const filter = { id: new RegExp(`^${escapeRegex(mergedInputId)}$`) };
  // Populated during the merge load (when `this.load` is available) and
  // re-read during buildEnd to populate `subpathInfo`.
  const classified = new Map<string, ClassifiedEntry>();
  return {
    name: "vite-plugin-precooked:merge",
    resolveId: { filter, handler: (s: string) => s },
    load: {
      filter,
      async handler(this: RolldownPluginLoadCtx): Promise<string> {
        // Force-load each entry through rolldown's pipeline so we can
        // read its export list authoritatively. The merge module's load
        // runs before buildEnd, so we need `default` presence and the
        // named-export list up front to emit the renamed-slot re-exports.
        //
        // Rolldown exposes `export * from "..."` as one literal `"*"` per
        // declaration in `info.exports` — it doesn't resolve the wildcard
        // chain through the public hook API. For entries with wildcards
        // we forward them verbatim through the merged module.
        await Promise.all(
          uniqueEntryPaths.map(async (entryPath, i) => {
            const info = await this.load({ id: entryPath });
            classified.set(entryPath, classifyEntryExports(entryPath, info?.exports ?? [], i));
          })
        );
        return emitMergedSource(uniqueEntryPaths, classified);
      },
    },
    buildEnd(this: RolldownPluginEndCtx) {
      const specifiers = Object.keys(entries);
      for (let i = 0, len = specifiers.length; i < len; ++i) {
        const specifier = specifiers[i] as string;
        const entryPath = entries[specifier] as string;
        const entryIndex = entryIndexByPath.get(entryPath) ?? 0;
        const c = classified.get(entryPath);
        subpathInfo.set(specifier, {
          exports: c?.exports ?? [],
          entryIndex,
          hasDefault: c?.hasDefault ?? false,
          wildcards: c?.wildcards ?? false,
        });
      }
    },
  };
}
