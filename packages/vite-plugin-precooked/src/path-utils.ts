/**
 * Path / extension / regex utilities. Pure synchronous helpers — no I/O
 * beyond what `realpathSync` does.
 */

import { realpathSync } from "node:fs";
import { dirname, extname, join } from "node:path";

/** Files the intrinsics rewriter applies to. */
export const INTRINSICS_FILE_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/;

/**
 * Path segment matcher for "this path lives inside a `node_modules` directory."
 * Bound by separators on both sides so `mynode_modules/foo` doesn't match.
 */
export const NODE_MODULES_SEGMENT_RE = /[/\\]node_modules[/\\]/;

/** Extensions that are unambiguously CJS regardless of package.json `type`. */
const CJS_EXTENSIONS = new Set([".cjs", ".cts"]);
/** Extensions that are unambiguously ESM. */
const ESM_EXTENSIONS = new Set([".mjs", ".mts", ".tsx", ".jsx"]);

/**
 * Rolldown's plugin API doesn't surface `default` (or named keys) for JSON
 * entries via `info.exports`, but rolldown's built-in JSON loader still
 * synthesizes both at codegen time. Use the extension as the signal.
 */
export function isJsonExtension(entryPath: string): boolean {
  return extname(entryPath).toLowerCase() === ".json";
}

/**
 * Determine whether `entryPoint` should be treated as CJS for intrinsics
 * banner generation. Extension wins; otherwise fall back to package
 * `type` field. ("commonjs" / undefined → CJS, "module" → ESM).
 */
export function isCjsSource(entryPoint: string, packageType: string | undefined): boolean {
  const ext = extname(entryPoint).toLowerCase();
  if (CJS_EXTENSIONS.has(ext)) {
    return true;
  }
  if (ESM_EXTENSIONS.has(ext)) {
    return false;
  }
  return packageType !== "module";
}

export function isUnderNodeModules(absPath: string): boolean {
  return NODE_MODULES_SEGMENT_RE.test(absPath);
}

/**
 * Realpath a path if it exists; otherwise return the resolved-but-not-realpath'd
 * form. Needed because user-supplied paths can pass through symlinks (notably
 * `/var → /private/var` on macOS) that the project-root walker realpaths,
 * causing identical files to compare unequal across the two sources.
 */
export function safeRealpath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

/**
 * Like `fs.realpathSync(dir)`, but falls back to walking up to the
 * closest existing ancestor when `dir` itself doesn't exist yet. Used
 * for the cacheDir on a cold first run — the directory is about to be
 * created and we need its canonical path NOW (for the externalize
 * regex) before any disk write happens. Resolves the existing portion,
 * then re-appends the missing tail.
 */
export function realpathishDir(dir: string): string {
  let current = dir;
  const tail: string[] = [];
  while (true) {
    try {
      return tail.length === 0 ? realpathSync(current) : join(realpathSync(current), ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return dir;
      }
      tail.push(current.slice(parent.length + 1));
      current = parent;
    }
  }
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
