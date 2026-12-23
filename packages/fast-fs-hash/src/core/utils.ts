/**
 * Path normalization utilities for {@link FileHashCache}.
 *
 * Converts absolute or relative file paths to clean unix-style relative
 * paths (forward slashes, no leading `./`, absolutely no `../`).
 *
 * Paths outside the root directory are rejected — this is both for
 * portability (cache stays valid when the project directory moves) and
 * for security (prevents accessing files outside the project root).
 *
 * @module
 */

import path from "node:path";

const { sep: pathSep, resolve: pathResolve, relative: pathRelative, isAbsolute: pathIsAbsolute } = path;

export { pathResolve };

const windows = pathSep !== "/";

/** Gate for resolving paths from bytes alone: `path.win32.resolve` is not purely
 *  lexical (a drive-relative path consults that drive's cwd), so C++ can't mirror it. */
export const posixPaths = !windows;

let _resolvedPromise: Promise<void> | undefined;

export const resolvedPromise = (): Promise<void> => {
  return (_resolvedPromise ??= Promise.resolve());
};

/**
 * Resolve `filePath` relative to `rootPath` and return a clean unix-style
 * relative path, or `null` if the file is outside the root.
 *
 * - Handles both absolute and relative input paths.
 * - Resolves `.` and `..` segments via `path.resolve`.
 * - Converts backslashes to forward slashes on Windows.
 * - On POSIX, backslashes are preserved (they are valid in filenames).
 * - Strips any leading `./`.
 * - Keeps a trailing separator (`"src/"`): the caller named a directory.
 * - Returns `null` for paths that resolve outside `rootPath`.
 * - Returns `null` for empty strings.
 *
 * @param rootPath  Already-resolved absolute root directory.
 * @param filePath  Absolute or relative file path to normalize.
 * @returns Clean unix relative path (e.g. `"src/index.ts"`), or `null`.
 */
export function toRelativePath(rootPath: string, filePath: string): string | null {
  if (!filePath) {
    return null;
  }

  // Strip trailing slash from rootPath if present — the fast path below
  // needs rootPath WITHOUT trailing separator to detect the '/' boundary.
  let rlen = rootPath.length;
  if (rlen > 1 && rootPath.charCodeAt(rlen - 1) === 0x2f /* '/' */) {
    rootPath = rootPath.slice(0, --rlen);
  }

  return _toRelativePathNoStrip(rootPath, rlen, filePath);
}

/**
 * Internal: resolve filePath relative to rootPath (already slash-stripped, rlen = rootPath.length).
 * Called by both toRelativePath (after stripping) and normalizeFilePaths (which strips once before the loop).
 */
function _toRelativePathNoStrip(rootPath: string, rlen: number, filePath: string): string | null {
  if (!filePath) {
    return null;
  }

  // Fast path
  // When the file is an absolute path that directly starts with
  // rootPath + '/' and the remaining portion contains no unresolved
  // segments ( /./ , /../ , // ), we can produce the relative path
  // with a single slice — no path.resolve or path.relative needed.
  //
  // This is the overwhelmingly common case for build tools that pass
  // already-resolved absolute paths to setFiles().

  const boundary = filePath.charCodeAt(rlen);
  if (
    filePath.length > rlen + 1 &&
    (boundary === 0x2f /* '/' */ || (windows && boundary === 0x5c)) /* '\\' */ &&
    filePath.startsWith(rootPath)
  ) {
    // On Windows `\` separates too, so the checks below run on the `/` spelling.
    const rel = windows ? filePath.slice(rlen + 1).replaceAll("\\", "/") : filePath.slice(rlen + 1);
    // Dot-segments (`/.`) or empty ones (`//`) need the resolving path below; the first segment, with no '/'
    // before it, is checked on its own (`<root>/../secret` would escape the root, `<root>//b` read as `/b`).
    const first = rel.charCodeAt(0);
    if (first !== 0x2e /* '.' */ && first !== 0x2f /* '/' */ && rel.indexOf("/.") === -1 && rel.indexOf("//") === -1) {
      return rel;
    }
  }

  // Slow path
  // Handles relative inputs, paths with . or .. segments, Windows
  // drive-letter differences, and any other edge case.

  // Resolve to absolute, collapsing . and .. segments.
  const abs = pathResolve(rootPath, filePath);

  // Compute the relative path from root. On POSIX this is fast (string prefix
  // check + slice). On Windows path.relative normalizes drive letters etc.
  const rel = pathRelative(rootPath, abs);

  // Reject paths that escape the root:
  //  - starts with ".." followed by the platform separator (parent traversal)
  //  - on Windows also check "..\" since \ is a separator there
  //  - on POSIX \ is a valid filename char so "..\\foo" is NOT a traversal
  //  - is an absolute path (different drive on Windows)
  if (!rel || _isParentTraversal(rel) || pathIsAbsolute(rel)) {
    return null;
  }

  // On Windows, normalize backslash separators to forward slashes.
  // On POSIX, backslash is a valid filename character — leave it alone.
  const slashed = windows ? rel.replaceAll("\\", "/") : rel;
  // A trailing separator names a directory: kept, as the fast path keeps it (resolve drops it).
  const last = filePath.charCodeAt(filePath.length - 1);
  return last === 0x2f /* '/' */ || (windows && last === 0x5c) /* '\\' */ ? `${slashed}/` : slashed;
}

/**
 * Normalize an iterable of file paths against a root directory.
 *
 * Each path is resolved to a clean unix-style relative path under `rootPath`
 * via {@link toRelativePath}. The result is **sorted lexicographically** and
 * **deduplicated**. Files that resolve outside `rootPath` are dropped.
 *
 * The returned array is allocated once at the input length and trimmed at the
 * end — no intermediate allocations or array resizes occur.
 *
 * @param rootPath  Already-resolved absolute root directory.
 * @param files     File paths to normalize (absolute or relative to `rootPath`).
 * @param rejected  When given, receives every dropped path. A dropped path is
 *   untrackable, so a caller relying on this list for change detection would
 *   otherwise go silently stale — pass one whenever that matters.
 * @returns Sorted, deduplicated array of clean unix relative paths.
 */
export function normalizeFilePaths(rootPath: string, files: Iterable<string>, rejected?: string[] | null): string[] {
  const raw = Array.isArray(files) ? files : Array.from(files);
  const len = raw.length;
  if (len === 0) {
    return [];
  }

  // Strip trailing slash once before the loop — _toRelativePathNoStrip
  // expects rootPath WITHOUT trailing separator.
  let rlen = rootPath.length;
  if (rlen > 1 && rootPath.charCodeAt(rlen - 1) === 0x2f /* '/' */) {
    rootPath = rootPath.slice(0, --rlen);
  }

  // Pre-allocate at full input length.  Write pointer `w` tracks how many
  // entries survived the toRelativePath filter.
  // Uses _toRelativePathNoStrip to avoid re-stripping the trailing slash on every call.
  const arr = new Array<string>(len);
  let w = 0;
  for (let i = 0; i < len; i++) {
    const rel = _toRelativePathNoStrip(rootPath, rlen, raw[i]);
    if (rel !== null) {
      arr[w++] = rel;
    } else if (rejected) {
      rejected.push(raw[i] as string);
    }
  }

  if (w === 0) {
    return [];
  }

  // Trim the pre-allocated array to the actual number of valid entries.
  arr.length = w;

  // Check if already sorted and unique — common for build tools that pass
  // pre-sorted absolute paths. O(n) check vs O(n log n) sort.
  if (w > 1) {
    let sorted = true;
    for (let i = 1; i < w; i++) {
      if (arr[i] <= arr[i - 1]) {
        sorted = false;
        break;
      }
    }

    if (!sorted) {
      arr.sort();

      // In-place deduplication on the freshly-sorted array.
      let dw = 1;
      for (let r = 1; r < w; r++) {
        if (arr[r] !== arr[r - 1]) {
          arr[dw++] = arr[r];
        }
      }
      arr.length = dw;
    }
  }

  return arr;
}

/**
 * Given a list of file paths, find the longest common parent directory.
 *
 * Each element is treated as a **file** path — the last segment is the
 * filename, not a directory.  Empty strings are silently ignored.
 *
 * - On Windows, backslash separators are normalized to forward slashes
 *   before comparison.
 * - If the common prefix is a POSIX root (`/`), returns `"/"`.
 * - If no common root exists (e.g. different Windows drives, or all
 *   paths are relative with no shared prefix), returns `""`.
 *
 * The function performs **no I/O** and does **not** call `path.resolve` —
 * it is a pure string operation.  For best results, pass already-resolved
 * absolute paths.
 *
 * @param files       File paths to inspect (absolute paths recommended).
 * @param baseRoot    When provided, the result is the common ancestor of all
 *   file directories AND this path.  This prevents the result from being
 *   deeper than `baseRoot` — use it to set a "minimum root" for the
 *   computation.  Has no effect on which files are included.
 * @param allowedRoot When provided, files whose directory is not under this
 *   path are silently excluded from the computation.  Acts as a security
 *   boundary — the result is always this path or a sub-directory of it
 *   (assuming at least one file is inside it). A file whose directory has a
 *   `..` segment below this path is excluded too: only resolving it could
 *   tell whether it stays inside.
 * @returns The longest common parent directory, or `""` if none exists.
 */
export function findCommonRootPath(files: Iterable<string>, baseRoot?: string, allowedRoot?: string): string {
  // `allowedRoot` without a trailing slash; `""` means the filesystem root, which
  // every absolute path is under.
  let allowed: string | null = null;
  let allowedLen = 0;
  if (allowedRoot) {
    const norm = windows ? allowedRoot.replaceAll("\\", "/") : allowedRoot;
    allowedLen = norm.length;
    while (allowedLen > 0 && norm.charCodeAt(allowedLen - 1) === 0x2f /* '/' */) {
      allowedLen--;
    }
    allowed = norm;
  }

  // The common directory is `common.slice(0, len)`. `len === 0` is the root `/`;
  // `len < 0` means the paths share nothing, which is distinct from it.
  let common: string | null = null;
  let len = -1;

  for (const file of files) {
    if (!file) {
      continue;
    }
    const norm = windows ? file.replaceAll("\\", "/") : file;
    // Last segment is the filename, not a directory. A path with no separator at
    // all contributes no directory, so nothing can be common.
    const dirEnd = norm.lastIndexOf("/");
    if (dirEnd < 0) {
      return "";
    }
    if (allowed !== null && !_isUnderRoot(norm, dirEnd, allowed, allowedLen)) {
      continue;
    }
    if (common === null) {
      common = norm;
      len = dirEnd;
      continue;
    }
    len = _commonDirLen(common, len, norm, dirEnd);
    if (len < 0) {
      return "";
    }
  }

  if (common === null || len < 0) {
    return "";
  }

  // Intersect with baseRoot: the result is the common ancestor of every file
  // directory AND baseRoot, so it can never be deeper than baseRoot.
  if (baseRoot && len > 0) {
    const norm = windows ? baseRoot.replaceAll("\\", "/") : baseRoot;
    let baseLen = norm.length;
    if (baseLen > 1 && norm.charCodeAt(baseLen - 1) === 0x2f /* '/' */) {
      baseLen--;
    }
    len = _commonDirLen(common, len, norm, baseLen);
    if (len < 0) {
      return "";
    }
  }

  if (len === 0) {
    return "/";
  }
  const result = common.slice(0, len);

  // On Windows, a bare drive like "C:" needs a trailing slash to form a
  // valid directory path.  path.resolve handles this anyway, but returning
  // "C:/" is cleaner for callers that don't resolve.
  if (windows && result.charCodeAt(result.length - 1) === 0x3a /* ':' */) {
    return result + "/";
  }

  return result;
}

/**
 * Longest common prefix of two directory paths, in characters, aligned to a
 * segment boundary so `/a/b` and `/a/bb` share `/a` rather than `/a/b`.
 * `0` is the root; `-1` is "nothing in common" (relative paths, or different
 * Windows drives).
 */
function _commonDirLen(a: string, aLen: number, b: string, bLen: number): number {
  const max = aLen < bLen ? aLen : bLen;
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) {
    i++;
  }
  // Already at a boundary in both (one path is a parent of the other).
  if ((i === aLen || a.charCodeAt(i) === 0x2f) /* '/' */ && (i === bLen || b.charCodeAt(i) === 0x2f) /* '/' */) {
    return i;
  }
  // Divergence mid-segment: fall back to the separator before it.
  return a.lastIndexOf("/", i - 1);
}

/** Whether `dir` (the first `dirLen` chars of `path`) is `allowed` or below it; a `..` segment below `allowed` could
 *  climb out of it, which only resolving could tell, so it is not. */
function _isUnderRoot(path: string, dirLen: number, allowed: string, allowedLen: number): boolean {
  if (allowedLen > dirLen) {
    return false;
  }
  for (let i = 0; i < allowedLen; i++) {
    if (path.charCodeAt(i) !== allowed.charCodeAt(i)) {
      return false;
    }
  }
  if (dirLen === allowedLen) {
    return true;
  }
  if (path.charCodeAt(allowedLen) !== 0x2f /* '/' */) {
    return false;
  }
  for (let i = path.indexOf("/..", allowedLen); i !== -1 && i < dirLen; i = path.indexOf("/..", i + 1)) {
    if (i + 3 === dirLen || path.charCodeAt(i + 3) === 0x2f /* '/' */) {
      return false;
    }
  }
  return true;
}

/**
 * Encode paths as one NUL-separated UTF-8 buffer (trailing NUL included) for C++
 * `PathIndex` — either already-normalized ones on their way to the cache, or raw
 * ones on their way to the native normalizer.
 */
export function encodeNormalizedPaths(files: readonly string[]): Buffer {
  const len = files.length;
  if (len === 0) {
    return Buffer.alloc(0);
  }
  // One join + one write beats N × byteLength + N × write for large file sets.
  const joined = (files as string[]).join("\0");
  const buf = Buffer.allocUnsafe(Buffer.byteLength(joined, "utf-8") + 1);
  buf.write(joined, 0, "utf-8");
  buf[buf.length - 1] = 0;
  return buf;
}

/** The metacharacters the vendored wildmatch acts on. `]`/`{`/`}` are literal to
 *  it, so escaping them would only add noise. */
const GLOB_META_RE = /[\\*?[]/g;

/**
 * Escape glob metacharacters so `s` matches itself literally.
 *
 * Use it whenever a pattern is built from a value you don't control — a package
 * name, a bundle name, a user-supplied prefix — since an unescaped `*` or `[`
 * silently widens the match. Escaping a name that will be interpolated into a
 * pattern is the only safe way to build one:
 *
 * @example
 * ```ts
 * await pruneFiles(cacheDir, { match: `${escapeGlob(name)}.*`, maxCount: 8 });
 * ```
 *
 * @param s Literal text to embed in a glob pattern.
 */
export function escapeGlob(s: string): string {
  return s.replace(GLOB_META_RE, "\\$&");
}

/**
 * Canonical key for comparing paths that originate in **different** subsystems —
 * a bundler's module ids, a resolver's output, user-supplied paths — which on
 * Windows disagree on separator (`\` vs `/`) and drive-letter case, so a
 * `Set.has`/`Map.get` between them silently misses.
 *
 * A comparison key only: never build a real filesystem path from the result.
 * Identity (and free) on POSIX, where paths are case-sensitive and `/` is already
 * the separator; the input is not resolved, so pass absolute paths.
 *
 * The drive letter is upper-cased to agree with {@link Watcher}, which
 * canonicalizes its watched set the same way.
 *
 * @param p Absolute path to canonicalize.
 */
export function toComparablePath(p: string): string {
  if (!windows) {
    return p;
  }
  const s = p.replaceAll("\\", "/");
  return s.length >= 2 && s.charCodeAt(1) === 0x3a /* ':' */ ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** True for `".."` / `"../"` — and `"..\"` only on Windows, where `\` is a separator. */
function _isParentTraversal(rel: string): boolean {
  if (rel.charCodeAt(0) !== 0x2e /* '.' */ || rel.charCodeAt(1) !== 0x2e /* '.' */) {
    return false;
  }
  if (rel.length === 2) {
    return true;
  }
  const c = rel.charCodeAt(2);
  // On Windows both / and \ are separators; on POSIX only / is.
  return c === 0x2f /* '/' */ || (windows && c === 0x5c); /* '\\' */
}

/** Resolve to the absolute, forward-slash form the native layer expects — which is
 *  {@link toComparablePath}, so a caller can key its own maps the same way. */
export function toAbsPosix(p: string): string {
  return toComparablePath(pathResolve(p));
}

/** A path given in place of the options would silently stand for the working directory, or for nothing to watch. */
export function refusePath(options: object | undefined, key: string): void {
  if (typeof options === "string") {
    throw new TypeError(`expected options, got a string: give a path as { ${key}: path }`);
  }
}

/** `options.root`, else the working directory, but not where `options` has one that is none of `known`: a wrong name
 *  for `root`. */
export function rootOf(options: { readonly root?: string | undefined } | undefined, known: readonly string[]): string {
  refusePath(options, "root");
  const other = options?.root === undefined && Object.keys(options ?? {}).find((name) => !known.includes(name));
  if (other) {
    throw new TypeError(`no root given, and no such option: ${other}`);
  }
  return toAbsPosix(options?.root ?? ".");
}
