import { realpathSync } from "node:fs";
import { extname } from "node:path";

/** Files the intrinsics rewriter applies to. */
export const INTRINSICS_FILE_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/;

/**
 * Rolldown `transform.code` pre-filter — matches any of `require`,
 * `import.meta`, `__dirname`, `__filename`. Files with none of these
 * skip the JS round-trip entirely.
 */
export const INTRINSICS_CODE_RE = /require|import\.meta|__dirname|__filename/;

/** Sub-filter for files where `require.resolve` / `require.cache` is reachable. */
export const RUNTIME_REQUIRE_RE = /require\.(?:resolve|cache)/;

const NODE_MODULES_SEGMENT_RE = /[/\\]node_modules[/\\]/;

/**
 * True if `entryPoint` should be treated as CJS for intrinsics banner
 * generation. Extension wins; otherwise package `type` decides
 * ("module" → ESM, anything else → CJS).
 */
export function isCjsSource(entryPoint: string, packageType: string | undefined): boolean {
  switch (extname(entryPoint).toLowerCase()) {
    case ".cjs":
    case ".cts":
      return true;
    case ".mjs":
    case ".mts":
    case ".tsx":
    case ".jsx":
      return false;
    default:
      return packageType !== "module";
  }
}

/**
 * True if `entryPoint` is CJS-like or JSON. Both shapes have rolldown
 * synthesize `default` + named keys at codegen time without surfacing
 * them through `info.exports`, so the merge plugin treats them uniformly.
 */
export function isCjsOrJsonSource(entryPoint: string, packageType: string | undefined): boolean {
  switch (extname(entryPoint).toLowerCase()) {
    case ".cjs":
    case ".cts":
    case ".json":
      return true;
    case ".mjs":
    case ".mts":
    case ".tsx":
    case ".jsx":
      return false;
    default:
      return packageType !== "module";
  }
}

export function isUnderNodeModules(absPath: string): boolean {
  return NODE_MODULES_SEGMENT_RE.test(absPath);
}

/**
 * Realpath if the path exists; otherwise return it unchanged. Symlink-
 * crossing paths (e.g. macOS `/var → /private/var`) must agree with the
 * project-root walker's realpath'd form for cross-source comparisons.
 */
export function safeRealpath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
