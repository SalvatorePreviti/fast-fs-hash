import { digestString, toRelativePath } from "fast-fs-hash";

import type {
  CjsResolutionOption,
  ExtraFingerprint,
  PrecookedAlias,
  PrecookedBundleConfig,
  PrecookedImportHook,
  PrecookedTarget,
  ResolvedConditions,
  ResolvedSourceMaps,
  RolldownConfigure,
  TransitivePackagesOption,
} from "./define-bundles-types.ts";
import type { ProjectMarkers } from "./project-markers.ts";

/**
 * Append `transitivePackages` encoding with a type-discriminator prefix
 * so `"external"`/`"bundle"`/list/function/undefined produce distinct outputs.
 *
 * A function contributes only its source text — nothing here can see what it
 * closes over, so a callback reading a mutable set is invisible to this hash.
 * That is what the list form exists to avoid; a closure over state needs
 * `extraFingerprint`.
 */
function appendTransitive(s: string, v: TransitivePackagesOption | undefined): string {
  if (v === undefined) {
    return s + "u";
  }
  if (typeof v === "function") {
    return s + "f" + v.toString();
  }
  if (typeof v === "string") {
    return s + "s" + v;
  }
  // Sorted so a set's iteration order — insertion order, in JS — cannot change the hash.
  const names = [...v].sort();
  return s + "l" + names.length + ":" + names.join("\0");
}

/** Same discriminated encoding as {@link appendTransitive}, and the same blind spot for closures. */
function appendCjsResolution(s: string, v: CjsResolutionOption | undefined): string {
  if (v === undefined) {
    return s + "u";
  }
  if (typeof v === "boolean") {
    return s + (v ? "1" : "0");
  }
  if (typeof v === "function") {
    return s + "f" + v.toString();
  }
  const names = [...v].sort();
  return s + "l" + names.length + ":" + names.join("\0");
}

/**
 * Append `onImport`. In the fingerprint although a check-only hook cannot change a byte of output: a
 * cache hit skips the build, and with it every check the build would have run — so a rule tightened
 * after the artifact was written would never fire, and the boundary would read as held untested.
 *
 * Order is semantic here only in that it decides which rule reports first, so it is NOT sorted.
 */
function appendOnImport(s: string, v: PrecookedImportHook | undefined): string {
  return v === undefined ? s + "u" : s + "f" + v.toString();
}

/** Order is semantic for conditions, so this one is NOT sorted. */
function appendConditions(s: string, c: ResolvedConditions): string {
  s += c.firstPartyOnly ? "1" : "0";
  s += c.names.length + ":";
  return s + c.names.join("\0");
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

/** An alias changes what the bundle is built from, so it belongs in the fingerprint. */
function appendAliases(s: string, aliases: readonly PrecookedAlias[] | undefined): string {
  if (!aliases) {
    return s + "u";
  }
  for (let i = 0, len = aliases.length; i < len; ++i) {
    const a = aliases[i] as PrecookedAlias;
    s += String(a.find);
    s += "\0";
    s += a.replacement;
    s += "\0";
  }
  return s;
}

export interface ContextDigestInput {
  globalConfigure: RolldownConfigure | undefined;
  globalExtraFingerprint: ExtraFingerprint | undefined;
  handleTransitivePackages: TransitivePackagesOption | undefined;
  /** Handle-level aliases — they change what the bundle is built from. */
  handleAliases: readonly PrecookedAlias[] | undefined;
  /** Only its {@link ProjectMarkers.identity} — WHICH files are markers. Their contents are tracked
   *  inputs of every bundle's cache entry, so they invalidate without naming anything. */
  projectMarkers: ProjectMarkers;
  /**
   * rolldown's `VERSION`. Bundle bytes depend on it (minify/codegen), and a
   * lockfile marker can't catch upgrades on Bun / lockfile-less projects.
   */
  rolldownVersion: string;
  /** This plugin's version — its code decides the artifact's bytes. See `loadPrecookedVersion`. */
  precookedVersion: string;
}

/** Build the handle-level fingerprint prefix. Computed once per handle. */
export function computeContextDigest(input: ContextDigestInput): string {
  const { globalConfigure, globalExtraFingerprint, handleAliases, handleTransitivePackages, projectMarkers } = input;
  // No `NODE_ENV`: it is the default `profile`, which is a directory rather than a hash input — so
  // development and production are separate WARM caches instead of one entry they evict each other
  // from. Anything else the build reads from the environment is `profile`'s or `extraFingerprint`'s.
  let s = input.rolldownVersion;
  s += "\0";
  s += input.precookedVersion;
  s += "\0";
  if (globalConfigure) {
    s += globalConfigure.toString();
  }
  s += "\0";
  s = appendExtra(s, globalExtraFingerprint);
  s += "\0";
  s = appendTransitive(s, handleTransitivePackages);
  s += "\0";
  s = appendAliases(s, handleAliases);
  s += "\0";
  s += projectMarkers.identity;
  return s;
}

export interface BundleFingerprintInput {
  /** Precomputed handle-level prefix from {@link computeContextDigest}. */
  contextDigest: string;
  /** Per-bundle extraInputFiles, already realpath-resolved. */
  extraInputs: readonly string[];
  /** Used to make absolute paths project-relative for portability. */
  projectMarkers: ProjectMarkers;
  /** Normalized source-map config; toggling any field invalidates the cache. */
  sourceMaps: ResolvedSourceMaps;
  /** Normalized extra conditions — they change which files the bundle is built from. */
  conditions: ResolvedConditions;
  /** Target runtime — targets resolve differently, so they must not share a cache entry. */
  target: PrecookedTarget;
}

/**
 * 16-byte fingerprint over a bundle's *configuration* (source files
 * are tracked separately by FileHashCache). Paths are project-relative
 * for relocation portability.
 */
export async function computeBundleFingerprint(
  config: PrecookedBundleConfig,
  input: BundleFingerprintInput,
): Promise<Uint8Array> {
  // Hoist fields read repeatedly below out of the property-lookup chain.
  const root = input.projectMarkers.projectRoot;
  const entries = config.entries;
  const extras = input.extraInputs;
  const subOpt = config.subpaths;
  const preservePaths = config.preservePaths;
  const rolldown = config.rolldown;
  const transitivePackages = config.transitivePackages;
  const extraFingerprint = config.extraFingerprint;
  const sourceMaps = input.sourceMaps;

  let s = input.contextDigest;
  s += "\0";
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
  // Shape-tagged: `"f"`/`"t"` collapse boolean-or-undefined; `"a<len>:"`
  // tags the array form so `["f"]` doesn't alias `false`.
  if (subOpt === undefined || subOpt === false) {
    s += "f";
  } else if (subOpt === true) {
    s += "t";
  } else {
    const subLen = subOpt.length;
    s += "a" + subLen + ":";
    for (let i = 0; i < subLen; ++i) {
      if (i > 0) {
        s += "\0";
      }
      s += subOpt[i];
    }
  }
  s += "\0";
  s += preservePaths === false ? "0" : "1";
  s += "\0";
  // Changes the bytes (mangled names) independently of the source-map mode below.
  s += config.vendor ? "1" : "0";
  s += "\0";
  s += config.css ?? "";
  s += "\0";
  s = appendCjsResolution(s, config.cjsResolution);
  s += "\0";
  s = appendAliases(s, config.aliases);
  s += "\0";
  if (rolldown) {
    s += rolldown.toString();
  }
  s += "\0";
  s = appendTransitive(s, transitivePackages);
  s += "\0";
  s = appendOnImport(s, config.onImport);
  s += "\0";
  s = appendExtra(s, extraFingerprint);
  s += "\0";
  s += sourceMaps.mode;
  s += "\0";
  s += sourceMaps.includeSourceMappingURL ? "1" : "0";
  s += sourceMaps.includeSourcesContent ? "1" : "0";
  s += "\0";
  s = appendConditions(s, input.conditions);
  s += "\0";
  s += input.target;

  return digestString(s);
}
