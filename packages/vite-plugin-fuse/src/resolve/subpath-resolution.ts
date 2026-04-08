/**
 * Subpath resolution helpers for wildcard and direct export
 * pattern matching in `package.json` `exports` fields.
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { hasTreeShake } from "../core/build-config";
import type { FusedPackage } from "../core/FusedPackage";
import { FusedPackageSubpaths } from "../core/FusedPackageSubpaths";
import { eventTypes } from "../events";
import type { SubpathExportInfo } from "../types";
import { VIRTUAL_PREFIX } from "../utils/utils";
import type { NearestPackageJson } from "./subpath-exports";
import { readNearestPackageJson, resolveExportTarget } from "./subpath-exports";

/** Creates a SubpathExportInfo, pushes it into subpaths, and registers it in subpathMap for all specifiers. Returns the next index. */
export function registerSubpath(
  name: string,
  subpathSuffix: string,
  resolvedEntry: string,
  specifiers: readonly string[],
  index: number,
  subpaths: SubpathExportInfo[],
  subpathMap: Map<string, SubpathExportInfo>
): number {
  const specifier = name + "/" + subpathSuffix;
  const info: SubpathExportInfo = {
    specifier,
    virtualId: VIRTUAL_PREFIX + specifier,
    entryPoint: resolvedEntry,
    namespaceKey: "__vf$" + index,
    exportNames: [],
    hasDefaultExport: false,
    liveBindingExports: [],
  };
  subpaths.push(info);
  for (let j = 0, slen = specifiers.length; j < slen; ++j) {
    subpathMap.set(specifiers[j] + "/" + subpathSuffix, info);
  }
  return index + 1;
}

/**
 * Resolves a single filesystem entry against a wildcard target suffix.
 * Returns the matched wildcard value and resolved path, or `null`.
 */
function matchWildcardEntry(
  name: string,
  targetAfter: string,
  scanDir: string
): { wildcard: string; path: string } | null {
  if (targetAfter.includes("/")) {
    // Directory pattern: "./locale/star/index.js" -- check name/index.js
    const remaining = targetAfter.slice(targetAfter.indexOf("/") + 1);
    const candidate = path.resolve(scanDir, name, remaining);
    return existsSync(candidate) ? { wildcard: name, path: candidate } : null;
  }
  if (targetAfter) {
    // Extension pattern: "./*.js" -- files ending with .js
    if (!name.endsWith(targetAfter)) {
      return null;
    }
    const wildcard = name.slice(0, -targetAfter.length);
    return wildcard ? { wildcard, path: path.resolve(scanDir, name) } : null;
  }
  // Bare pattern: "./*" -> JS files (strip ext) and dirs with index.js/mjs
  const extIdx = name.lastIndexOf(".");
  if (extIdx > 0) {
    const ext = name.slice(extIdx);
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      return { wildcard: name.slice(0, extIdx), path: path.resolve(scanDir, name) };
    }
    return null;
  }
  const indexJs = path.join(scanDir, name, "index.js");
  if (existsSync(indexJs)) {
    return { wildcard: name, path: indexJs };
  }
  const indexMjs = path.join(scanDir, name, "index.mjs");
  return existsSync(indexMjs) ? { wildcard: name, path: indexMjs } : null;
}

/**
 * Resolves wildcard subpath export patterns by scanning the filesystem.
 *
 * Supports extension patterns (e.g. `./*.js`), directory-with-index patterns
 * (e.g. `./locale/star/index.js`), and bare identity patterns (`"./*"`).
 * Bare patterns scan for `.js`/`.mjs`/`.cjs` files and directories with
 * `index.js`/`index.mjs`.
 *
 * Only single-wildcard patterns are supported. Returns `null` when the pattern
 * is unsupported or the scan directory does not exist.
 */
export function resolveWildcardPattern(
  key: string,
  value: unknown,
  pkgDir: string,
  entryPoint: string
): { subpathSuffix: string; resolvedEntry: string }[] | null {
  if (key.indexOf("*") !== key.lastIndexOf("*")) {
    return null;
  }

  const target = resolveExportTarget(value);
  if (typeof target !== "string" || !target.includes("*") || target.indexOf("*") !== target.lastIndexOf("*")) {
    return null;
  }

  const keyStarIdx = key.indexOf("*");
  const keyPrefix = key.slice(2, keyStarIdx); // strip leading "./"
  const keySuffix = key.slice(keyStarIdx + 1);

  const targetStarIdx = target.indexOf("*");
  const targetBefore = target.slice(0, targetStarIdx);
  const targetAfter = target.slice(targetStarIdx + 1);

  const scanDir = path.resolve(pkgDir, targetBefore);
  let entries: string[];
  try {
    entries = readdirSync(scanDir).sort();
  } catch {
    return null;
  }

  const results: { subpathSuffix: string; resolvedEntry: string }[] = [];
  for (let d = 0, dlen = entries.length; d < dlen; ++d) {
    const match = matchWildcardEntry(entries[d], targetAfter, scanDir);
    if (match && match.path !== entryPoint) {
      results.push({ subpathSuffix: keyPrefix + match.wildcard + keySuffix, resolvedEntry: match.path });
    }
  }
  return results.length > 0 ? results : null;
}

/**
 * Populates a {@link FusedPackageSubpaths} with only the main entry proxy.
 * Used when no subpath exports are available or the package is CJS.
 */
export function populateMainEntryOnly(pkg: FusedPackage, si: FusedPackageSubpaths, entryPoint: string): void {
  const info: SubpathExportInfo = {
    specifier: pkg.name,
    virtualId: VIRTUAL_PREFIX + pkg.name,
    entryPoint,
    namespaceKey: "",
    exportNames: [],
    hasDefaultExport: false,
    liveBindingExports: [],
  };
  const map = new Map<string, SubpathExportInfo>();
  const { specifiers } = pkg;
  for (let i = 0, len = specifiers.length; i < len; ++i) {
    map.set(specifiers[i], info);
  }
  si.subpaths = [info];
  si.subpathMap = map;
}

/**
 * Parses subpath export entries from a `package.json` `exports` object.
 * Populates the subpath list and specifier map on the given {@link FusedPackageSubpaths}.
 * The main entry (".") is always the first element.
 *
 * Handles both direct (e.g. `"./utils"`) and wildcard (e.g. `"./*"`) entries.
 * Direct entries that don't exist on disk or resolve to the main entry point are skipped.
 * Wildcard entries are expanded by scanning the filesystem.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: merged wildcard + direct paths intentionally
export function parseExportsField(
  pkg: FusedPackage,
  si: FusedPackageSubpaths,
  exportsField: Record<string, unknown>,
  entryPoint: string,
  pkgDir: string
): void {
  const { name, specifiers } = pkg;
  const subpathFilter = si.subpathFilter;

  // Create the main entry subpath info.
  const mainSubpath: SubpathExportInfo = {
    specifier: name,
    virtualId: VIRTUAL_PREFIX + name,
    entryPoint,
    namespaceKey: "",
    exportNames: [],
    hasDefaultExport: false,
    liveBindingExports: [],
  };
  const subpaths: SubpathExportInfo[] = [mainSubpath];
  const subpathMap = new Map<string, SubpathExportInfo>();

  // Register the main entry for all base specifiers.
  for (let j = 0, slen = specifiers.length; j < slen; ++j) {
    subpathMap.set(specifiers[j], mainSubpath);
  }

  let index = 0;
  const keys = Object.keys(exportsField);
  for (let k = 0, klen = keys.length; k < klen; ++k) {
    const key = keys[k];
    try {
      if (key === "." || key === "./" || !key.startsWith("./")) {
        continue;
      }
      if (key.includes("*")) {
        const wildcardResults = resolveWildcardPattern(key, exportsField[key], pkgDir, entryPoint);
        if (wildcardResults) {
          for (let w = 0, wlen = wildcardResults.length; w < wlen; ++w) {
            const wc = wildcardResults[w];
            if (subpathFilter && !subpathFilter.has(wc.subpathSuffix)) {
              continue;
            }
            if (subpathMap.has(`${specifiers[0]}/${wc.subpathSuffix}`)) {
              continue;
            }
            index = registerSubpath(name, wc.subpathSuffix, wc.resolvedEntry, specifiers, index, subpaths, subpathMap);
          }
        }
      } else {
        const target = resolveExportTarget(exportsField[key]);
        if (!target) {
          continue;
        }
        const resolvedEntry = path.resolve(pkgDir, target);
        if (!existsSync(resolvedEntry) || resolvedEntry === entryPoint) {
          continue;
        }
        const subpathSuffix = key.slice(2);
        if (subpathFilter && !subpathFilter.has(subpathSuffix)) {
          continue;
        }
        index = registerSubpath(name, subpathSuffix, resolvedEntry, specifiers, index, subpaths, subpathMap);
      }
    } catch (err) {
      pkg.emit(new eventTypes.ExportsFieldParseFailedEvent(pkg.owner, pkg, key, err));
    }
  }

  si.subpaths = subpaths;
  si.subpathMap = subpathMap;
}

/**
 * Discovers and wires up subpath exports for a package.
 * Sets `pkg.subpathInfo` when subpaths are configured.
 * @internal
 */
export function resolveSubpathsCore(pkg: FusedPackage, nearestPkg?: NearestPackageJson | null | undefined): void {
  const subpathsCfg = pkg.config.subpaths ?? pkg.owner.options.subpaths ?? true;
  if (subpathsCfg !== true && !(Array.isArray(subpathsCfg) && subpathsCfg.length > 0)) {
    return;
  }

  const entryPoint = pkg.resolvedEntryPoint;

  // Skip subpath bundling when tree-shaking is explicitly enabled.
  if (hasTreeShake(pkg.config.viteOptions) || hasTreeShake(pkg.owner.options.viteOptions)) {
    return;
  }

  const subpathFilter = Array.isArray(subpathsCfg) ? new Set(subpathsCfg) : null;
  const si = new FusedPackageSubpaths(pkg, subpathFilter);
  pkg.subpathInfo = si;

  // When subpaths is true but subpathsPackageExports is not enabled,
  // only set up the main entry proxy without reading the exports field.
  if (subpathsCfg === true && !(pkg.config.subpathsPackageExports ?? pkg.owner.options.subpathsPackageExports)) {
    populateMainEntryOnly(pkg, si, entryPoint);
    return;
  }

  // Use pre-read package.json when provided (avoids duplicate filesystem work
  // when the caller already read it for CJS detection); fall back to reading it here.
  const pkgData = nearestPkg !== undefined ? nearestPkg : readNearestPackageJson(entryPoint);
  if (!pkgData) {
    populateMainEntryOnly(pkg, si, entryPoint);
    return;
  }

  const exportsField = pkgData.json.exports;
  if (!exportsField || typeof exportsField !== "object" || Array.isArray(exportsField)) {
    populateMainEntryOnly(pkg, si, entryPoint);
    return;
  }

  parseExportsField(pkg, si, exportsField as Record<string, unknown>, entryPoint, pkgData.dir);
}
