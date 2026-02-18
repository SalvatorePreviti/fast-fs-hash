/**
 * Subpath resolution helpers for wildcard and direct export
 * pattern matching in `package.json` `exports` fields.
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { resolveExportTarget } from "./subpath-exports";
import type { SubpathExportInfo } from "./types";

/** @internal Null-byte prefix for all virtual module IDs emitted by vite-fuse. */
const _VIRTUAL_PREFIX = "\0vite-fuse:";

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
  const specifier = `${name}/${subpathSuffix}`;
  const info: SubpathExportInfo = {
    specifier,
    virtualId: `${_VIRTUAL_PREFIX}${specifier}`,
    entryPoint: resolvedEntry,
    namespaceKey: `__vf$${index}`,
    exportNames: [],
    hasDefaultExport: false,
    liveBindingExports: [],
  };
  subpaths.push(info);
  for (let j = 0, slen = specifiers.length; j < slen; ++j) {
    subpathMap.set(`${specifiers[j]}/${subpathSuffix}`, info);
  }
  return index + 1;
}

// ── Wildcard subpath resolution ─────────────────────────────────────────────

/**
 * Resolves a single filesystem entry against a wildcard target suffix.
 * Returns the matched wildcard value and resolved path, or `null`.
 */
function _matchWildcardEntry(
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
  // Bare pattern: "./*" → JS files (strip ext) and dirs with index.js/mjs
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
    const match = _matchWildcardEntry(entries[d], targetAfter, scanDir);
    if (match && match.path !== entryPoint) {
      results.push({ subpathSuffix: keyPrefix + match.wildcard + keySuffix, resolvedEntry: match.path });
    }
  }
  return results.length > 0 ? results : null;
}
