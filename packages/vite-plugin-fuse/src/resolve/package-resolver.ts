/**
 * Pure utility functions for package configuration validation
 * and import specifier matching / normalisation.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { LOG_PREFIX } from "../core/FuseLogHandler";
import type { FuseExternalOption, FusePackageConfig, ViteFuseOptions } from "../types";
import { resolveExportTarget } from "./subpath-exports";

const EXTERNAL_TYPE_ERROR = `"external" must be a string, RegExp, (string | RegExp)[], Record<string, boolean>, function, or omitted.`;

/**
 * Returns `true` when `value` is a valid {@link FuseExternalOption}.
 * Accepts everything Rollup does plus negated strings and Record<string, boolean>.
 */
function isValidExternalOption(value: unknown): value is FuseExternalOption | null | undefined {
  if (value == null) {
    return true;
  }
  if (typeof value === "string" || typeof value === "function" || value instanceof RegExp) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every((v) => typeof v === "string" || v instanceof RegExp);
  }
  // Record<string, boolean>
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).every((v) => typeof v === "boolean");
  }
  return false;
}

/**
 * Validates global plugin options.
 * Throws on invalid `cacheCompressionLevel` or `external`.
 * @throws {Error} On invalid configuration.
 */
export function validateOptions(options: ViteFuseOptions): void {
  validatePackageConfigs(options.packages);
  if (
    options.cacheCompressionLevel !== undefined &&
    (typeof options.cacheCompressionLevel !== "number" ||
      !Number.isInteger(options.cacheCompressionLevel) ||
      options.cacheCompressionLevel < 0 ||
      options.cacheCompressionLevel > 9)
  ) {
    throw new Error(`${LOG_PREFIX} "cacheCompressionLevel" must be an integer between 0 and 9.`);
  }
  if (!isValidExternalOption(options.external)) {
    throw new Error(`${LOG_PREFIX} ${EXTERNAL_TYPE_ERROR}`);
  }
}

/**
 * Validates an array of package configurations.
 * Throws if the array is empty, any entry is missing a valid `name`,
 * any name appears twice, `subpaths` is missing/invalid, or `entryPoint`
 * has an unexpected type.
 * @throws {Error} On invalid configuration.
 */
export function validatePackageConfigs(configs: FusePackageConfig[]): void {
  if (!configs?.length) {
    throw new Error(`${LOG_PREFIX} "packages" must be a non-empty array.`);
  }
  const seenNames = new Set<string>();
  for (let i = 0, len = configs.length; i < len; ++i) {
    const pkg = configs[i];
    if (!pkg.name || typeof pkg.name !== "string") {
      throw new Error(`${LOG_PREFIX} Every package must have a non-empty "name" string.`);
    }
    if (seenNames.has(pkg.name)) {
      throw new Error(`${LOG_PREFIX} Duplicate package name "${pkg.name}".`);
    }
    seenNames.add(pkg.name);
    if (pkg.subpaths !== undefined && typeof pkg.subpaths !== "boolean" && !Array.isArray(pkg.subpaths)) {
      throw new Error(`${LOG_PREFIX} Package "${pkg.name}": "subpaths" must be a boolean, string[], or omitted.`);
    }
    if (pkg.entryPoint !== undefined && typeof pkg.entryPoint !== "string" && !Array.isArray(pkg.entryPoint)) {
      throw new Error(`${LOG_PREFIX} Package "${pkg.name}": "entryPoint" must be a string, string[], or omitted.`);
    }
    if (
      pkg.cacheCompressionLevel !== undefined &&
      (typeof pkg.cacheCompressionLevel !== "number" ||
        !Number.isInteger(pkg.cacheCompressionLevel) ||
        pkg.cacheCompressionLevel < 0 ||
        pkg.cacheCompressionLevel > 9)
    ) {
      throw new Error(
        `${LOG_PREFIX} Package "${pkg.name}": "cacheCompressionLevel" must be an integer between 0 and 9.`
      );
    }
    if (!isValidExternalOption(pkg.external)) {
      throw new Error(`${LOG_PREFIX} Package "${pkg.name}": ${EXTERNAL_TYPE_ERROR}`);
    }
  }
}

/**
 * Builds the set of import specifiers managed by the plugin.
 * Uses per-package {@link FusePackageConfig.aliases | aliases} when specified,
 * falling back to global {@link FuseSharedOptions.aliases | aliases},
 * otherwise the package {@link FusePackageConfig.name | name}.
 */
export function buildManagedSpecifierSet(
  configs: readonly FusePackageConfig[],
  globalAliases?: readonly string[]
): ReadonlySet<string> {
  const managed = new Set<string>();
  for (let i = 0, len = configs.length; i < len; ++i) {
    const cfg = configs[i];
    const aliases = cfg.aliases ?? globalAliases;
    if (aliases?.length) {
      for (let j = 0, alen = aliases.length; j < alen; ++j) {
        managed.add(aliases[j]);
      }
    } else {
      managed.add(cfg.name);
    }
  }
  return managed;
}

/**
 * Matches an import source to a value in the specifier map.
 *
 * Handles scoped (`@scope/pkg/sub`), unscoped (`pkg/sub`), and multi-segment
 * specifiers (`preact/compat/jsx-runtime` → registered specifier `preact/compat`).
 * Relative paths, absolute paths, and virtual module IDs (null-byte prefix) are
 * short-circuited as non-matching.
 *
 * @returns The matched value, or `undefined` if no match.
 */
export function matchFusedPackage<T>(source: string, specifierMap: ReadonlyMap<string, T>): T | undefined {
  const exact = specifierMap.get(source);
  if (exact !== undefined) {
    return exact;
  }

  if (!source) {
    return undefined;
  }
  const firstChar = source.charCodeAt(0);
  if (firstChar === 46 /* . */ || firstChar === 47 /* / */ || firstChar === 0 /* \0 */) {
    return undefined;
  }

  // For scoped packages (@scope/pkg), start searching after the scope prefix.
  let searchFrom: number;
  if (firstChar === 64 /* @ */) {
    const scopeEnd = source.indexOf("/");
    if (scopeEnd < 0) {
      return undefined;
    }
    searchFrom = scopeEnd + 1;
  } else {
    searchFrom = 0;
  }

  // Try each "/" position as a package name boundary.
  // Progressively longer prefixes handle multi-segment specifiers
  // (e.g. "preact/compat" registered as an alias, with subpath "preact/compat/jsx-runtime").
  let slashIdx = source.indexOf("/", searchFrom);
  while (slashIdx >= 0) {
    const match = specifierMap.get(source.slice(0, slashIdx));
    if (match !== undefined) {
      return match;
    }
    slashIdx = source.indexOf("/", slashIdx + 1);
  }

  return undefined;
}

/**
 * Strips query string (`?...`) and/or hash (`#...`) suffixes from an import specifier.
 * Returns the bare module path. Single-pass scan for the hot path.
 */
export function stripImportSuffix(source: string): string {
  for (let i = 0, len = source.length; i < len; ++i) {
    const ch = source.charCodeAt(i);
    if (ch === 63 /* ? */ || ch === 35 /* # */) {
      return source.slice(0, i);
    }
  }
  return source;
}

/**
 * Resolves a package specifier to its filesystem entry path.
 * Uses `require.resolve` first (CJS resolution), then falls back to
 * manually reading `package.json` for ESM-only packages whose `exports`
 * field lacks a `require` condition.
 *
 * @param root Project root directory.
 * @param req Node require function scoped to the project root.
 * @param specifier Package name or subpath specifier to resolve.
 * @returns Absolute path to the resolved entry file, or `null` if unresolvable.
 * @internal
 */
export function resolvePackageEntry(root: string, req: NodeJS.Require, specifier: string): string | null {
  // Fast path: CJS resolution works for most packages.
  try {
    return req.resolve(specifier);
  } catch {
    // ESM-only packages may not expose a `require` condition.
  }

  // Fallback: locate the package.json and read exports/module/main fields.
  try {
    let pkgJsonPath: string | null = null;
    // Try require.resolve for package.json — works if exports includes ./package.json.
    try {
      pkgJsonPath = req.resolve(`${specifier}/package.json`);
    } catch {
      // If package.json is not in exports, look in node_modules directly.
      const candidate = path.join(root, "node_modules", specifier, "package.json");
      if (existsSync(candidate)) {
        pkgJsonPath = candidate;
      }
    }
    if (!pkgJsonPath) {
      return null;
    }
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    const pkgDir = path.dirname(pkgJsonPath);

    // Try exports["."] first (prefers import → default via resolveExportTarget).
    const exportsField = pkgJson.exports;
    if (exportsField) {
      const target =
        typeof exportsField === "string"
          ? exportsField
          : (resolveExportTarget(exportsField["."]) ?? resolveExportTarget(exportsField));
      if (target) {
        return path.resolve(pkgDir, target);
      }
    }
    // Fall back to module → main.
    if (typeof pkgJson.module === "string") {
      return path.resolve(pkgDir, pkgJson.module);
    }
    if (typeof pkgJson.main === "string") {
      return path.resolve(pkgDir, pkgJson.main);
    }
    // Last resort: index.js
    const indexPath = path.resolve(pkgDir, "index.js");
    if (existsSync(indexPath)) {
      return indexPath;
    }
  } catch {
    // Resolution failed completely.
  }
  return null;
}
