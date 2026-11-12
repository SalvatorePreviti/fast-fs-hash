import { existsSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  join,
  isAbsolute as pathIsAbsolute,
  relative as pathRelative,
  sep as pathSep,
  resolve,
} from "node:path";
import { pathToFileURL } from "node:url";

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
 * Banner-decision sub-filter: the three rare tokens (everything in
 * {@link INTRINSICS_CODE_RE} except `require`). Only reachable on a host that
 * skips the rust `code` pre-filter — there, it is what keeps a file with no
 * intrinsic at all from getting a banner.
 */
export const NON_REQUIRE_INTRINSIC_RE = /import\.meta|__dirname|__filename/;

const NODE_MODULES_SEGMENT_RE = /[/\\]node_modules[/\\]/;

const IS_WINDOWS = process.platform === "win32";

/** Second separator code unit, so `\` counts only where `path.extname` counts it. */
const ALT_SEP = IS_WINDOWS ? 92 /* \ */ : 47;

/** Lowercase ASCII code units packed into one int, so an extension is one compare. */
const ext3 = (a: number, b: number, c: number): number => (a << 16) | (b << 8) | c;

const EXT_CJS = ext3(99, 106, 115);
const EXT_CTS = ext3(99, 116, 115);
const EXT_MJS = ext3(109, 106, 115);
const EXT_MTS = ext3(109, 116, 115);
const EXT_TSX = ext3(116, 115, 120);
const EXT_JSX = ext3(106, 115, 120);
const EXT_JSON = (ext3(106, 115, 111) << 8) | 110;

const EXT_OTHER = 0;
const EXT_CJS_LIKE = 1;
const EXT_ESM_LIKE = 2;
const EXT_JSON_LIKE = 3;

/**
 * Module kind implied by the file extension, mirroring `extname().toLowerCase()`
 * (a dotfile has no extension, a dot in a directory name doesn't count) without
 * its two per-call string allocations — measured 2.2× faster, and this runs on
 * every module in the graph. Case-folds with `| 32`, safe because only letters
 * have two preimages under it.
 */
function extensionKind(entryPoint: string): number {
  const len = entryPoint.length;
  let dot = len - 1;
  for (; dot >= 0; --dot) {
    const c = entryPoint.charCodeAt(dot);
    if (c === 46 /* . */) {
      break;
    }
    if (c === 47 /* / */ || c === ALT_SEP) {
      return EXT_OTHER;
    }
  }
  const prev = dot > 0 ? entryPoint.charCodeAt(dot - 1) : 47;
  if (prev === 47 || prev === ALT_SEP) {
    return EXT_OTHER; // no dot at all, or a dotfile
  }
  const n = len - dot - 1;
  if (n === 2) {
    // `.ts` is ESM whatever the package `type` says — rolldown parses TypeScript
    // as a module, so a CJS package's `.ts` has no synthesized `default`. `.cts`
    // is the CommonJS spelling. `.js` still defers to `type`, hence only this one.
    return (entryPoint.charCodeAt(dot + 1) | 32) === 116 /* t */ &&
      (entryPoint.charCodeAt(dot + 2) | 32) === 115 /* s */
      ? EXT_ESM_LIKE
      : EXT_OTHER;
  }
  if (n !== 3 && n !== 4) {
    return EXT_OTHER;
  }
  const key = ext3(
    entryPoint.charCodeAt(dot + 1) | 32,
    entryPoint.charCodeAt(dot + 2) | 32,
    entryPoint.charCodeAt(dot + 3) | 32,
  );
  if (n === 4) {
    return ((key << 8) | (entryPoint.charCodeAt(dot + 4) | 32)) === EXT_JSON ? EXT_JSON_LIKE : EXT_OTHER;
  }
  switch (key) {
    case EXT_CJS:
    case EXT_CTS:
      return EXT_CJS_LIKE;
    case EXT_MJS:
    case EXT_MTS:
    case EXT_TSX:
    case EXT_JSX:
      return EXT_ESM_LIKE;
    default:
      return EXT_OTHER;
  }
}

/**
 * True if `entryPoint` should be treated as CJS for intrinsics banner
 * generation. Extension wins; otherwise package `type` decides
 * ("module" → ESM, anything else → CJS).
 */
export function isCjsSource(entryPoint: string, packageType: string | undefined): boolean {
  const kind = extensionKind(entryPoint);
  return kind === EXT_CJS_LIKE || (kind !== EXT_ESM_LIKE && packageType !== "module");
}

/**
 * True if `entryPoint` is CJS-like or JSON. Both shapes have rolldown
 * synthesize `default` + named keys at codegen time without surfacing
 * them through `info.exports`, so the merge plugin treats them uniformly.
 */
export function isCjsOrJsonSource(entryPoint: string, packageType: string | undefined): boolean {
  const kind = extensionKind(entryPoint);
  return kind === EXT_CJS_LIKE || kind === EXT_JSON_LIKE || (kind !== EXT_ESM_LIKE && packageType !== "module");
}

export function isUnderNodeModules(absPath: string): boolean {
  return NODE_MODULES_SEGMENT_RE.test(absPath);
}

/** Code units rather than `startsWith`: measured ~2× cheaper, and this runs on
 *  every bare specifier resolved and every module in the graph walk. */
export function isNodeBuiltin(id: string): boolean {
  return (
    id.charCodeAt(0) === 110 /* n */ &&
    id.charCodeAt(1) === 111 /* o */ &&
    id.charCodeAt(2) === 100 /* d */ &&
    id.charCodeAt(3) === 101 /* e */ &&
    id.charCodeAt(4) === 58 /* : */
  );
}

/**
 * POSIX `/…` (incl. `//`-UNC), a `\\server\share` UNC path, or a Windows drive
 * (`C:\` / `C:/`). Code units rather than a regex: measured ~4× cheaper.
 */
/**
 * `target` as a `./`-prefixed path relative to `fromDir`, or `undefined` when either sits outside
 * `root`. Both must be under it for the distance between them to be the same in every checkout —
 * which is what makes an artifact that names it portable. Outside, absolute is the only stable answer.
 */
export function relativeUnder(root: string, fromDir: string, target: string): string | undefined {
  if (!isAbsoluteId(target) || !isUnder(root, target) || !isUnder(root, fromDir)) {
    return undefined;
  }
  const rel = pathRelative(fromDir, target).split(pathSep).join("/");
  return rel.charCodeAt(0) === 46 /* . */ ? rel : `./${rel}`;
}

/** Containment without the `/a/bc` vs `/a/b` false positive a bare `startsWith` gives. */
function isUnder(root: string, file: string): boolean {
  const rel = pathRelative(root, file);
  return rel !== "" && !rel.startsWith("..") && !pathIsAbsolute(rel);
}

/**
 * The ids that are not bare specifiers, as a resolve-hook filter (rolldown runs it in rust): relative (`./`, `../`),
 * absolute as {@link isAbsoluteId} judges it (`/`, `C:\` or `C:/`, `\\server`), and virtual (`\0`).
 */
export const NOT_BARE_ID = /^(?:[./\0]|[A-Za-z]:[\\/]|\\\\)/;

export function isAbsoluteId(id: string): boolean {
  const c0 = id.charCodeAt(0);
  if (c0 === 47 /* / */) {
    return true;
  }
  if (c0 === 92 /* \ */) {
    return id.charCodeAt(1) === 92;
  }
  const c2 = id.charCodeAt(2);
  return ((c0 | 32) - 97) >>> 0 < 26 && id.charCodeAt(1) === 58 /* : */ && (c2 === 92 || c2 === 47);
}

/**
 * `id` as an artifact's `import` names it: node's ESM loader takes a Windows absolute path only as a `file:` URL
 * ("Received protocol 'c:'"). Not for a `require()`, which takes the path and rejects the URL.
 */
export const importSpecifier: (id: string) => string =
  process.platform === "win32" ? (id) => (isAbsoluteId(id) ? pathToFileURL(id).href : id) : (id) => id;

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

/** A path separator in a regex source: either one on Windows, where ids reach a hook spelled both ways. */
export const SEP_PATTERN = IS_WINDOWS ? "[/\\\\]" : "/";

/**
 * Regex source matching `p` however a hook's id spells it: on Windows either separator and either case
 * of the drive letter (vite's ids are `C:/x`, rolldown's and `path.resolve`'s `C:\x`); POSIX the path.
 */
export function pathPattern(p: string): string {
  const escaped = escapeRegex(toComparablePath(p));
  if (!IS_WINDOWS) {
    return escaped;
  }
  const drive = escaped.charCodeAt(1) === 58 /* : */ ? `[${escaped[0]}${escaped[0]?.toLowerCase()}]` : "";
  return drive + escaped.slice(drive === "" ? 0 : 1).replaceAll("/", SEP_PATTERN);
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
