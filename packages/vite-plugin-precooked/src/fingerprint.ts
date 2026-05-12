/**
 * Bundle-fingerprint encoding.
 *
 * The fingerprint is a 16-byte xxhash3-128 over a flat string that
 * captures every input affecting bundle output. Two halves:
 *
 *   1. Handle-level (constant across every bundle in one handle):
 *      `NODE_ENV`, the global rolldown configurer source, the global
 *      `extraFingerprint`, the handle-level `transitivePackages`, and
 *      the project-markers digest. Precomputed once via
 *      {@link computeContextDigest} and prefixed onto every bundle's
 *      input string — an N-bundle handle pays the constant block once.
 *
 *   2. Per-bundle: entries (project-relative), extraInputs, subpaths
 *      option, preservePaths, the per-bundle configurer source,
 *      transitivePackages, and extraFingerprint.
 *
 * Encoding: plain string concat with `\0` separators. JSON.stringify
 * is ~2× slower for no extra uniqueness — keys, escapes, and
 * recursive walking aren't needed for a one-way hash. POSIX paths,
 * npm package names, and JS source from `.toString()` can't contain
 * a literal null, so a single separator is unambiguous.
 *
 * What's NOT in the fingerprint, and why:
 *
 *   - `process.platform` / `arch` / Node major / rolldown version:
 *     `node_modules` is itself platform-specific (npm rebuilds native
 *     addons per OS), and `package.json` + `package-lock.json` (in
 *     project markers) pin the rolldown version + Node engine. Adding
 *     these would only catch cases where someone moves a populated
 *     `node_modules` between OSes — a workflow that's broken for
 *     other reasons.
 *
 *   - `name`: the .fsh filename already includes the bundle name, so
 *     two bundles with otherwise-identical configs read distinct
 *     files. Hashing the name in just adds bytes for no isolation.
 */

import type {
  ExtraFingerprint,
  PrecookedBundleConfig,
  RolldownConfigure,
  TransitivePackagesOption,
} from "./define-bundles-types.ts";
import { loadFastFsHash } from "./lazy-loaders.ts";
import type { ProjectMarkers } from "./project-markers.ts";

// ─── Encoders ────────────────────────────────────────────────────────────

/** Append `transitivePackages` encoding to `s`. Functions via `.toString()`. */
function appendTransitive(s: string, v: TransitivePackagesOption | undefined): string {
  if (v === undefined) {
    return s;
  }
  return typeof v === "function" ? s + "fn:" + v.toString() : s + v;
}

/** Append `extraFingerprint` encoding to `s`. */
function appendExtra(s: string, v: ExtraFingerprint | undefined): string {
  if (v === undefined) {
    return s;
  }
  if (typeof v === "string") {
    return s + v;
  }
  // string[]
  for (let i = 0, len = v.length; i < len; ++i) {
    if (i > 0) {
      s += "\0";
    }
    s += v[i];
  }
  return s;
}

// ─── Handle-level prefix ─────────────────────────────────────────────────

export interface ContextDigestInput {
  globalConfigure: RolldownConfigure | undefined;
  globalExtraFingerprint: ExtraFingerprint | undefined;
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /** Already hashed at handle scope. */
  projectMarkers: ProjectMarkers;
}

/** Build the handle-level fingerprint prefix. Computed once per handle. */
export function computeContextDigest(input: ContextDigestInput): string {
  let s = process.env.NODE_ENV ?? "";
  s += "\0";
  if (input.globalConfigure) {
    s += input.globalConfigure.toString();
  }
  s += "\0";
  s = appendExtra(s, input.globalExtraFingerprint);
  s += "\0";
  s = appendTransitive(s, input.handleTransitivePackages);
  s += "\0";
  s += input.projectMarkers.digest;
  return s;
}

// ─── Per-bundle hash ─────────────────────────────────────────────────────

export interface BundleFingerprintInput {
  /** Precomputed handle-level prefix from {@link computeContextDigest}. */
  contextDigest: string;
  /** Per-bundle extraInputFiles, already realpath-resolved. */
  extraInputs: readonly string[];
  /** Used to make absolute paths project-relative for portability. */
  projectMarkers: ProjectMarkers;
  /** Resolved per-bundle sourcemap-emission flag. */
  emitSourceMap: boolean;
}

/**
 * 16-byte fingerprint identifying a bundle's *configuration*. Source
 * files are tracked separately by FileHashCache; the fingerprint
 * changes only when something that affects build output changes.
 *
 * Paths are stored project-relative so the fingerprint survives
 * project relocations. We DO NOT use `normalizeFilePaths` here — it
 * silently drops outside-root paths, which would let extraInputs
 * changes escape the fingerprint.
 */
export async function computeBundleFingerprint(
  config: PrecookedBundleConfig,
  input: BundleFingerprintInput
): Promise<Uint8Array> {
  const { digestString, toRelativePath } = await loadFastFsHash();
  const root = input.projectMarkers.projectRoot;

  let s = input.contextDigest;
  s += "\0";
  // entries: sorted by key, joined as `key "\0" relpath` items.
  const entries = config.entries;
  const entryKeys = Object.keys(entries).sort();
  for (let i = 0, len = entryKeys.length; i < len; ++i) {
    if (i > 0) {
      s += "\0";
    }
    const k = entryKeys[i] as string;
    s += k;
    s += "\0";
    const abs = entries[k] as string;
    s += toRelativePath(root, abs) ?? abs;
  }
  s += "\0";
  // extraInputs: project-relative, sorted.
  const extras = input.extraInputs;
  const xLen = extras.length;
  if (xLen > 0) {
    const rels = new Array<string>(xLen);
    for (let i = 0; i < xLen; ++i) {
      const abs = extras[i] as string;
      rels[i] = toRelativePath(root, abs) ?? abs;
    }
    rels.sort();
    for (let i = 0; i < xLen; ++i) {
      if (i > 0) {
        s += "\0";
      }
      s += rels[i];
    }
  }
  s += "\0";
  // subpaths: false / true / array.
  const subOpt = config.subpaths;
  if (subOpt === undefined || subOpt === false) {
    s += "f";
  } else if (subOpt === true) {
    s += "t";
  } else {
    for (let i = 0, len = subOpt.length; i < len; ++i) {
      if (i > 0) {
        s += "\0";
      }
      s += subOpt[i];
    }
  }
  s += "\0";
  s += config.preservePaths === false ? "0" : "1";
  s += "\0";
  if (config.rolldown) {
    s += config.rolldown.toString();
  }
  s += "\0";
  s = appendTransitive(s, config.transitivePackages);
  s += "\0";
  s = appendExtra(s, config.extraFingerprint);
  s += "\0";
  s += input.emitSourceMap ? "1" : "0";

  // `digestString` already returns exactly 16 bytes (xxhash3-128).
  return digestString(s);
}
