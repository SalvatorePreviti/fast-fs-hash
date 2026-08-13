import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { toComparablePath } from "fast-fs-hash";

// One canonical form across both packages: `Watcher` keys its watched set the same
// way, so our maps agree with the paths it reports. Comparison keys only.
export { toComparablePath };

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

/**
 * {@link safeRealpath} for a path whose tail may not exist yet: canonicalizes the
 * deepest existing ancestor and re-appends the missing segments.
 *
 * A directory we compare against realpath'd paths has to live in the same path
 * space or the comparison silently fails — on macOS a `/var/...` cache dir shares
 * no prefix at all with the `/private/var/...` files it should contain.
 */
export function realpathAllowingMissing(p: string): string {
  let current = resolve(p);
  const missing: string[] = [];
  for (;;) {
    const real = safeRealpath(current);
    if (real !== current || existsSync(current)) {
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    }
    const parent = dirname(current);
    if (parent === current) {
      return resolve(p); // reached the filesystem root without finding anything
    }
    missing.push(basename(current));
    current = parent;
  }
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const IS_WINDOWS = process.platform === "win32";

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
