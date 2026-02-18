/**
 * Pure utility functions for package configuration validation
 * and import specifier matching / normalisation.
 */

import { LOG_PREFIX } from "./logger";
import type { FusePackageConfig } from "./types";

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
    if (typeof pkg.subpaths !== "boolean" && !Array.isArray(pkg.subpaths)) {
      throw new Error(`${LOG_PREFIX} Package "${pkg.name}": "subpaths" must be a boolean or string[].`);
    }
    if (pkg.entryPoint !== undefined && typeof pkg.entryPoint !== "string" && !Array.isArray(pkg.entryPoint)) {
      throw new Error(`${LOG_PREFIX} Package "${pkg.name}": "entryPoint" must be a string, string[], or omitted.`);
    }
  }
}

/**
 * Builds the set of import specifiers managed by the plugin.
 * Uses {@link FusePackageConfig.aliases | aliases} when specified,
 * otherwise the package {@link FusePackageConfig.name | name}.
 */
export function buildManagedSpecifierSet(configs: readonly FusePackageConfig[]): ReadonlySet<string> {
  const managed = new Set<string>();
  for (let i = 0, len = configs.length; i < len; ++i) {
    const cfg = configs[i];
    const aliases = cfg.aliases;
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
 * Returns the bare module path.
 */
export function stripImportSuffix(source: string): string {
  const qIdx = source.indexOf("?");
  const hIdx = source.indexOf("#");
  if (qIdx < 0 && hIdx < 0) {
    return source;
  }
  if (qIdx >= 0 && (hIdx < 0 || qIdx < hIdx)) {
    return source.slice(0, qIdx);
  }
  return source.slice(0, hIdx);
}
