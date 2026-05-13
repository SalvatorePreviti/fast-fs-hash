import type {
  ExtraFingerprint,
  PrecookedBundleConfig,
  RolldownConfigure,
  TransitivePackagesOption,
} from "./define-bundles-types.ts";
import { loadFastFsHash } from "./lazy-loaders.ts";
import type { ProjectMarkers } from "./project-markers.ts";

/**
 * Append `transitivePackages` encoding with a type-discriminator prefix
 * so `"external"`/`"bundle"`/function/undefined produce distinct outputs.
 */
function appendTransitive(s: string, v: TransitivePackagesOption | undefined): string {
  if (v === undefined) {
    return s + "u";
  }
  if (typeof v === "function") {
    return s + "f" + v.toString();
  }
  return s + "s" + v;
}

/**
 * Append `extraFingerprint` encoding with a shape-discriminator prefix.
 * Distinguishes `undefined` / `string` / `string[]` so `"foo"` and
 * `["foo"]` produce distinct hashes.
 */
function appendExtra(s: string, v: ExtraFingerprint | undefined): string {
  if (v === undefined) {
    return s + "u";
  }
  if (typeof v === "string") {
    return s + "s" + v;
  }
  s += "a" + v.length + ":";
  for (let i = 0, len = v.length; i < len; ++i) {
    if (i > 0) {
      s += "\0";
    }
    s += v[i];
  }
  return s;
}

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
 * 16-byte fingerprint over a bundle's *configuration* (source files
 * are tracked separately by FileHashCache). Paths are project-relative
 * for relocation portability.
 */
export async function computeBundleFingerprint(
  config: PrecookedBundleConfig,
  input: BundleFingerprintInput
): Promise<Uint8Array> {
  const { digestString, toRelativePath } = await loadFastFsHash();
  const root = input.projectMarkers.projectRoot;

  let s = input.contextDigest;
  s += "\0";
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
  const subOpt = config.subpaths;
  // Shape-tagged: `"f"`/`"t"` collapse boolean-or-undefined; `"a<len>:"`
  // tags the array form so `["f"]` doesn't alias `false`.
  if (subOpt === undefined || subOpt === false) {
    s += "f";
  } else if (subOpt === true) {
    s += "t";
  } else {
    s += "a" + subOpt.length + ":";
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

  return digestString(s);
}
