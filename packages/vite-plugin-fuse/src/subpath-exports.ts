/**
 * Pure utility functions for subpath export discovery, parsing, and proxy generation.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import type { InlineConfig } from "vite";
import type { SubpathExportInfo } from "./types";
import { _isIdentifier } from "./utils";

/**
 * Finds the nearest `package.json` by walking up from the given file path.
 * Stops before reaching the filesystem root.
 * @returns The absolute path to the `package.json`, or `null` if none was found.
 */
export function findNearestPackageJson(startPath: string): string | null {
  let dir = path.dirname(startPath);
  const root = path.parse(dir).root;
  while (dir.length > root.length) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      return candidate;
    }
    dir = path.dirname(dir);
  }
  return null;
}

/**
 * Resolves the target path from a `package.json` `exports` field value.
 * Handles conditional exports by preferring `import` → `default` conditions.
 * Strings are returned as-is; objects are unwrapped recursively; arrays and
 * other types return `null`.
 * @returns The resolved target string, or `null` if the value is not resolvable.
 */
export function resolveExportTarget(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return resolveExportTarget(obj.import) ?? resolveExportTarget(obj.default) ?? null;
  }
  return null;
}

/**
 * Returns `true` if tree-shaking is explicitly enabled in the given Vite config options.
 * Checks `build.rollupOptions.treeshake`. When tree-shaking is active, subpath
 * bundling is skipped because the single-bundle approach conflicts with Rollup's
 * per-module analysis.
 */
export function hasTreeShake(opts: InlineConfig | undefined): boolean {
  const treeshake = opts?.build?.rollupOptions?.treeshake;
  return treeshake != null && treeshake !== false;
}
/** Splits export names into live-binding and dead-binding (namespace fallback) groups. */
function _classifyExports(subpath: SubpathExportInfo): {
  liveNamed: string[];
  deadNamed: string[];
  liveSet: ReadonlySet<string>;
} {
  const liveSet = new Set(subpath.liveBindingExports);
  const liveNamed: string[] = [];
  const deadNamed: string[] = [];
  for (const name of subpath.exportNames) {
    if (name !== "default" && _isIdentifier(name)) {
      (liveSet.has(name) ? liveNamed : deadNamed).push(name);
    }
  }
  return { liveNamed, deadNamed, liveSet };
}

/** Joins an array of strings with ", " separator without allocating a temporary array. */
function _commaJoin(items: readonly string[], start: number, end: number): string {
  let result = items[start];
  for (let i = start + 1; i < end; i++) {
    result += `, ${items[i]}`;
  }
  return result;
}

/** Builds proxy module code for a non-main-entry subpath export. */
function _buildSubpathProxyCode(outfile: string, subpath: SubpathExportInfo): string {
  const { liveNamed, deadNamed, liveSet } = _classifyExports(subpath);
  let code = "";
  let hasNsImport = false;

  if (liveNamed.length > 0) {
    const renamed: string[] = [];
    for (const n of liveNamed) {
      renamed.push(`${subpath.namespaceKey}$${n} as ${n}`);
    }
    code += `export { ${_commaJoin(renamed, 0, renamed.length)} } from ${outfile};\n`;
  }

  if (subpath.hasDefaultExport) {
    if (liveSet.has("default")) {
      code += `export { ${subpath.namespaceKey}$default as default } from ${outfile};\n`;
    } else {
      code += `import { ${subpath.namespaceKey} as __ns } from ${outfile};\n`;
      hasNsImport = true;
      code += "export default __ns.default;\n";
    }
  }

  if (deadNamed.length > 0) {
    if (!hasNsImport) {
      code += `import { ${subpath.namespaceKey} as __ns } from ${outfile};\n`;
    }
    code += `export const { ${_commaJoin(deadNamed, 0, deadNamed.length)} } = __ns;\n`;
  }

  return code;
}

/**
 * Generates the proxy module code for a subpath or main entry export.
 *
 * For main entries: explicit named re-exports from the bundle (filtering out
 * internal `__vf$` symbols so they are never exposed to consumers).
 * Falls back to `export *` when export metadata is not yet available.
 * For subpaths: individual prefixed re-exports for live ESM bindings,
 * with namespace destructuring fallback for late-discovered exports.
 *
 * Export names that are not valid ECMAScript identifiers (e.g. ES2022 arbitrary
 * string exports like `"foo-bar"`) are silently skipped — the generated proxy
 * code uses bare identifiers and cannot represent non-identifier bindings.
 *
 * @param outfilePath Absolute path to the bundle output file.
 * @param subpath The subpath export metadata.
 * @param isMainEntry Whether this is the main entry point.
 */
export function generateSubpathProxyCode(
  outfilePath: string,
  subpath: SubpathExportInfo,
  isMainEntry: boolean
): string {
  const outfile = JSON.stringify(outfilePath);
  if (isMainEntry) {
    return _buildMainEntryProxyCode(outfile, subpath);
  }
  return _buildSubpathProxyCode(outfile, subpath);
}

/**
 * Builds proxy module code for the main entry.
 * Uses explicit named exports to avoid leaking internal __vf$ re-export symbols.
 * Falls back to `export *` when exportNames is empty (before buildEnd populates it).
 */
function _buildMainEntryProxyCode(outfile: string, subpath: SubpathExportInfo): string {
  // Filter out "default" and internal __vf$ symbols from the public exports.
  const publicNames: string[] = [];
  for (const name of subpath.exportNames) {
    if (name !== "default" && !name.startsWith("__vf$") && _isIdentifier(name)) {
      publicNames.push(name);
    }
  }

  let code = "";
  if (publicNames.length > 0) {
    code = `export { ${_commaJoin(publicNames, 0, publicNames.length)} } from ${outfile};\n`;
  } else if (subpath.exportNames.length === 0) {
    // exportNames not yet populated (e.g. error recovery) — fall back to export *
    code = `export * from ${outfile};\n`;
  }
  if (subpath.hasDefaultExport) {
    code += `export { default } from ${outfile};\n`;
  }
  return code;
}
