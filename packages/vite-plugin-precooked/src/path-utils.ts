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

/**
 * Banner-decision sub-filter: matches the three rare tokens (everything in
 * {@link INTRINSICS_CODE_RE} except `require`). Used to detect comment-only
 * matches when `require` itself isn't present in a file.
 */
export const NON_REQUIRE_INTRINSIC_RE = /import\.meta|__dirname|__filename/;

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

const IS_WINDOWS = process.platform === "win32";

/**
 * Canonical form for comparing paths that originate in DIFFERENT subsystems —
 * rolldown module ids, @parcel/watcher events, the oxc resolver, user input —
 * which on Windows disagree on separator (`\` vs `/`) and drive-letter case, so
 * `Set.has`/`Map.get` between them silently miss. Forward-slash + lowercased
 * drive letter on win32; identity on posix (case-sensitive, native `/`). This is
 * a COMPARISON key only — never build a real filesystem path from it.
 */
export function toComparablePath(p: string): string {
  if (!IS_WINDOWS) {
    return p;
  }
  const s = p.replace(/\\/g, "/");
  return s.length > 1 && s.charCodeAt(1) === 58 /* : */ ? s[0].toLowerCase() + s.slice(1) : s;
}

/**
 * `files.has(filePath)`, but separator/drive-case robust on Windows (the set and
 * the query can come from different subsystems). Fast path is a direct `has`;
 * only a win32 miss pays the comparable scan.
 */
export function inputFilesContain(files: ReadonlySet<string>, filePath: string): boolean {
  if (files.has(filePath)) {
    return true;
  }
  if (!IS_WINDOWS) {
    return false;
  }
  const cmp = toComparablePath(filePath);
  for (const f of files) {
    if (toComparablePath(f) === cmp) {
      return true;
    }
  }
  return false;
}
