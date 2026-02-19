/**
 * Pure utility functions for subpath export discovery, parsing, and proxy generation.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { InlineConfig } from "vite";
import type { SubpathExportInfo } from "../types";
import { isIdentifier } from "../utils/utils";

/** Parsed result from {@link readNearestPackageJson}. */
export interface NearestPackageJson {
  /** Absolute path to the `package.json` file. */
  readonly path: string;
  /** Directory containing the `package.json`. */
  readonly dir: string;
  /** Parsed `package.json` contents. */
  readonly json: Record<string, unknown>;
}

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
 * Finds and reads the nearest `package.json` by walking up from the given file path.
 * Combines {@link findNearestPackageJson} with reading and parsing in a single call
 * so callers that need both the path and contents avoid duplicate filesystem work.
 *
 * @returns The path, directory, and parsed JSON, or `null` when no `package.json` is found or it cannot be parsed.
 */
export function readNearestPackageJson(startPath: string): NearestPackageJson | null {
  const pkgJsonPath = findNearestPackageJson(startPath);
  if (!pkgJsonPath) {
    return null;
  }
  try {
    const json = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
    return { path: pkgJsonPath, dir: path.dirname(pkgJsonPath), json };
  } catch {
    return null;
  }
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
    // Prefer import → require → default for broadest coverage (ESM + CJS).
    return (
      resolveExportTarget(obj.import) ?? resolveExportTarget(obj.require) ?? resolveExportTarget(obj.default) ?? null
    );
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
function classifyExports(subpath: SubpathExportInfo): {
  liveNamed: string[];
  deadNamed: string[];
  liveSet: ReadonlySet<string>;
} {
  const liveSet = new Set(subpath.liveBindingExports);
  const liveNamed: string[] = [];
  const deadNamed: string[] = [];
  for (const name of subpath.exportNames) {
    if (name !== "default" && isIdentifier(name)) {
      (liveSet.has(name) ? liveNamed : deadNamed).push(name);
    }
  }
  return { liveNamed, deadNamed, liveSet };
}

/** Builds proxy module code for a non-main-entry subpath export. */
function buildSubpathProxyCode(outfile: string, subpath: SubpathExportInfo): string {
  const { liveNamed, deadNamed, liveSet } = classifyExports(subpath);
  const nsKey = subpath.namespaceKey;
  let code = "";
  let hasNsImport = false;

  if (liveNamed.length > 0) {
    let items = nsKey + "$" + liveNamed[0] + " as " + liveNamed[0];
    for (let i = 1, len = liveNamed.length; i < len; ++i) {
      items += ", " + nsKey + "$" + liveNamed[i] + " as " + liveNamed[i];
    }
    code += "export { " + items + " } from " + outfile + ";\n";
  }

  if (subpath.hasDefaultExport) {
    if (liveSet.has("default")) {
      code += "export { " + nsKey + "$default as default } from " + outfile + ";\n";
    } else {
      code += "import { " + nsKey + " as __ns } from " + outfile + ";\n";
      hasNsImport = true;
      code += "export default __ns.default;\n";
    }
  }

  if (deadNamed.length > 0) {
    if (!hasNsImport) {
      code += "import { " + nsKey + " as __ns } from " + outfile + ";\n";
    }
    let items = deadNamed[0];
    for (let i = 1, len = deadNamed.length; i < len; ++i) {
      items += ", " + deadNamed[i];
    }
    code += "export const { " + items + " } = __ns;\n";
  }

  return code;
}

/**
 * Generates the proxy module code for a subpath or main entry export.
 *
 * For CJS bundles: generates CommonJS proxy code so vitest's SSR runtime
 * provides module/exports/require interop and automatically maps named
 * imports to module.exports properties.
 *
 * For ESM bundles:
 * - Main entries: explicit named re-exports from the bundle (filtering out
 *   internal `__vf$` symbols so they are never exposed to consumers).
 *   Falls back to `export *` when export metadata is not yet available.
 * - Subpaths: individual prefixed re-exports for live ESM bindings,
 *   with namespace destructuring fallback for late-discovered exports.
 *
 * Export names that are not valid ECMAScript identifiers (e.g. ES2022 arbitrary
 * string exports like `"foo-bar"`) are silently skipped — the generated proxy
 * code uses bare identifiers and cannot represent non-identifier bindings.
 *
 * @param outfilePath Absolute path to the bundle output file.
 * @param subpath The subpath export metadata.
 * @param isMainEntry Whether this is the main entry point.
 * @param isCjsBundle Whether the bundle uses CJS format.
 */
export function generateSubpathProxyCode(
  outfilePath: string,
  subpath: SubpathExportInfo,
  isMainEntry: boolean,
  isCjsBundle?: boolean
): string {
  const outfile = JSON.stringify(outfilePath);
  if (isCjsBundle) {
    return buildCjsProxyCode(outfile, subpath, isMainEntry);
  }
  if (isMainEntry) {
    return buildMainEntryProxyCode(outfile, subpath);
  }
  return buildSubpathProxyCode(outfile, subpath);
}

/**
 * Builds CJS proxy code for both main and subpath entries.
 *
 * For the main entry: `module.exports = require(bundleId);`
 * For subpaths: `module.exports = require(bundleId).__vf$N;`
 *
 * Vitest's SSR runtime evaluates CJS code and automatically maps
 * `import { name }` to `module.exports.name`, so no static name
 * enumeration is required.
 */
function buildCjsProxyCode(outfile: string, subpath: SubpathExportInfo, isMainEntry: boolean): string {
  if (isMainEntry) {
    return "module.exports = require(" + outfile + ");\n";
  }
  const nsKey = subpath.namespaceKey;
  return "module.exports = require(" + outfile + ")." + nsKey + ";\n";
}

/**
 * Builds proxy module code for the main entry.
 * Uses explicit named exports to avoid leaking internal __vf$ re-export symbols.
 * Falls back to `export *` when exportNames is empty (before buildEnd populates it).
 */
function buildMainEntryProxyCode(outfile: string, subpath: SubpathExportInfo): string {
  // Filter out "default" and internal __vf$ symbols from the public exports.
  const exportNames = subpath.exportNames;
  let names = "";
  for (let i = 0, len = exportNames.length; i < len; ++i) {
    const name = exportNames[i];
    if (name !== "default" && !name.startsWith("__vf$") && isIdentifier(name)) {
      if (names.length > 0) {
        names += ", ";
      }
      names += name;
    }
  }

  let code = "";
  if (names.length > 0) {
    code = "export { " + names + " } from " + outfile + ";\n";
  } else if (exportNames.length === 0) {
    // exportNames not yet populated (e.g. error recovery) — fall back to export *
    code = "export * from " + outfile + ";\n";
  }
  if (subpath.hasDefaultExport) {
    code += "export { default } from " + outfile + ";\n";
  }
  return code;
}
