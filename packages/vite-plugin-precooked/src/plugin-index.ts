/**
 * Everything the plugin derives from a handle's DECLARATIONS alone: its two rust pre-filters, the
 * specifier lookups behind them, and the cherry-pick roots.
 *
 * Split out because none of it depends on a build, a target or a request — it settles once per plugin
 * instance and is never touched again, which is exactly what the state machine around it is not. The
 * caller destructures the result into consts, so the hot hooks still read a closed-over binding rather
 * than a property of an object.
 */
import { dirname } from "node:path";

import type { PrecookedBundlesHandle } from "./define-bundles-types.ts";
import { VIRTUAL_PREFIX } from "./merge-plugin.ts";
import { createPackageJsonReader, entryPackageRoot } from "./package-json.ts";
import { escapeRegex, pathPattern, SEP_PATTERN, safeRealpath, toComparablePath } from "./path-utils.ts";

type Bundles = PrecookedBundlesHandle["bundles"];

/** A cherry-pick package: the root its modules sit under, and the bundle that serves them. */
export interface CherryRoot {
  root: string;
  name: string;
  specifiers: string[];
}

/**
 * A declared key's bundle and entry file. A deep specifier resolves from its own key's entry: in a
 * merged bundle another entry's package may not see it.
 */
export interface DeclaredOwner {
  name: string;
  entryFile: string;
  entryDir: string;
}

export interface PluginIndex {
  /** `resolveId`'s rust pre-filter: declared-key head segments plus our virtual prefix. */
  resolveIdFilter: RegExp;
  /** `load`'s rust pre-filter: our virtual prefix, the cherry-pick roots, the declared entry files. */
  loadFilter: RegExp;
  /** Bundles opted into building at `configResolved` instead of on first matching resolve. */
  prebuildNames: string[];
  /** Declared entry FILE → its specifier, under both the declared spelling and its realpath. */
  specifierByEntryFile: Map<string, string>;
  /**
   * The declared entry owning `source`: exact declared key, or the longest `/`-boundary prefix that
   * is one (which covers arbitrarily deep cherry-pick paths). {@link resolveIdFilter} has already
   * gated entry to plausibly-precooked specifiers.
   */
  ownerOfSource: (source: string) => DeclaredOwner | undefined;
  /** The cherry-pick package `file` sits inside, if any. */
  cherryRootForFile: (file: string) => CherryRoot | undefined;
}

/**
 * Every declared entry FILE → its specifier, for all bundles rather than only cherry-pick ones. A
 * consumer that imports the barrel by path (`../../packages/pkg/src/main.ts`) as well as by name
 * would otherwise get the chunk's copy for one and a freshly loaded one for the other — two
 * module-level states, no error. Cherry-pick already covered this for its own packages; a bundle
 * without `subpaths` had no `load` reach at all.
 *
 * Both the declared path and its realpath are registered, since either spelling can reach `load`.
 */
function collectEntryFiles(bundles: Bundles): { files: string[]; specifierByFile: Map<string, string> } {
  const files: string[] = [];
  const specifierByFile = new Map<string, string>();
  for (let i = 0, len = bundles.length; i < len; ++i) {
    for (const [specifier, entryPath] of Object.entries((bundles[i] as Bundles[number]).entries)) {
      const spellings = [entryPath, safeRealpath(entryPath)];
      for (let s = 0; s < spellings.length; ++s) {
        const spelling = spellings[s] as string;
        const key = toComparablePath(spelling);
        if (!specifierByFile.has(key)) {
          specifierByFile.set(key, specifier);
          files.push(spelling);
        }
      }
    }
  }
  return { files, specifierByFile };
}

/**
 * Package root → bundle, for cherry-pick bundles: a relative deep import is known only by `load`'s resolved id.
 * Each root as its realpath and as declared, as entry files are: `resolve.preserveSymlinks` keeps the spelling.
 */
function collectCherryRoots(bundles: Bundles): CherryRoot[] {
  const readNearestPackageJson = createPackageJsonReader();
  const roots: CherryRoot[] = [];
  for (let i = 0, bLen = bundles.length; i < bLen; ++i) {
    const b = bundles[i] as Bundles[number];
    if (b.subpaths === undefined || b.subpaths === false) {
      continue;
    }
    for (const [specifier, entryPath] of Object.entries(b.entries)) {
      // The same derivation the merge plugin slots by — see `entryPackageRoot`: the realpath.
      const root = entryPackageRoot(entryPath, readNearestPackageJson);
      if (root === undefined) {
        continue;
      }
      let owner = roots.find((r) => r.root === root);
      if (owner) {
        owner.specifiers.push(specifier);
      } else {
        owner = { root, name: b.name, specifiers: [specifier] };
        roots.push(owner);
      }
      // The declared spelling: the entry's highest folder whose realpath lies in the root (the root, or a folder a
      // link below it reaches). The real root's bundle and list: `routedPaths` is keyed by the list.
      let declared: string | undefined;
      for (let dir = dirname(entryPath), up = dirname(dir); ; dir = up, up = dirname(dir)) {
        const real = toComparablePath(safeRealpath(dir));
        if (real !== root && !(real.charCodeAt(root.length) === 47 /* / */ && real.startsWith(root))) {
          break;
        }
        declared = toComparablePath(dir);
        if (up === dir) {
          break;
        }
      }
      if (declared !== undefined && !roots.some((r) => r.root === declared)) {
        roots.push({ root: declared, name: owner.name, specifiers: owner.specifiers });
      }
    }
  }
  return roots;
}

/** Longest first, so a key that is another's prefix cannot win the alternation and force backtracking. */
function longestFirstAlternation(values: readonly string[], pattern: (value: string) => string): string {
  return [...values]
    .sort((a, b) => b.length - a.length)
    .map(pattern)
    .join("|");
}

export function createPluginIndex(handle: PrecookedBundlesHandle): PluginIndex {
  const bundles = handle.bundles;

  // Declared key → its owner, so lazy resolveId maps a bare specifier (or `pkg/subpath`) to its
  // bundle before any build. Last-declared wins on collision.
  const ownerByDeclaredKey = new Map<string, DeclaredOwner>();
  const prebuildNames: string[] = [];
  for (let i = 0, bLen = bundles.length; i < bLen; ++i) {
    const b = bundles[i] as Bundles[number];
    for (const [key, entryFile] of Object.entries(b.entries)) {
      ownerByDeclaredKey.set(key, { name: b.name, entryFile, entryDir: dirname(entryFile) });
    }
    // Per-bundle wins over handle-level, already merged onto `b.prebuild` by definePrecookedBundles.
    if (b.prebuild === true) {
      prebuildNames.push(b.name);
    }
  }

  const escapedVirtualPrefix = escapeRegex(VIRTUAL_PREFIX);
  // A declared key matches only at a `/`, `?`, `#`, or end boundary so `react` can't swallow `react-dom`.
  const resolveIdFilter =
    handle._declaredKeys.length > 0
      ? new RegExp(
          `^(?:(?:${longestFirstAlternation(handle._declaredKeys, escapeRegex)})(?:/[^?#]*|(?=[?#]|$))|${escapedVirtualPrefix})`,
        )
      : new RegExp(`^${escapedVirtualPrefix}`);

  const cherryRoots = collectCherryRoots(bundles);
  const { files: declaredEntryFiles, specifierByFile: specifierByEntryFile } = collectEntryFiles(bundles);

  const loadAlternatives = [escapedVirtualPrefix];
  if (cherryRoots.length > 0) {
    const roots = longestFirstAlternation(
      cherryRoots.map((r) => r.root),
      pathPattern,
    );
    loadAlternatives.push(`(?:${roots})${SEP_PATTERN}`);
  }
  if (declaredEntryFiles.length > 0) {
    // Anchored at both ends (bar a `?query`/`#hash`) so a longer path that merely starts with an
    // entry file's name cannot enter `load`.
    loadAlternatives.push(`(?:${declaredEntryFiles.map(pathPattern).join("|")})(?:[?#]|$)`);
  }

  return {
    resolveIdFilter,
    loadFilter: new RegExp(`^(?:${loadAlternatives.join("|")})`),
    prebuildNames,
    specifierByEntryFile,

    ownerOfSource(source: string): DeclaredOwner | undefined {
      const exact = ownerByDeclaredKey.get(source);
      if (exact !== undefined) {
        return exact;
      }
      let i = source.lastIndexOf("/");
      while (i > 0) {
        const hit = ownerByDeclaredKey.get(source.slice(0, i));
        if (hit !== undefined) {
          return hit;
        }
        i = source.lastIndexOf("/", i - 1);
      }
      return undefined;
    },

    cherryRootForFile(file: string): CherryRoot | undefined {
      // The roots are comparable paths, and so must the id be: vite spells it `C:/x`, a path `C:\x`.
      const comparable = toComparablePath(file);
      for (let i = 0, len = cherryRoots.length; i < len; ++i) {
        const r = cherryRoots[i] as CherryRoot;
        if (comparable.charCodeAt(r.root.length) === 47 /* / */ && comparable.startsWith(r.root)) {
          return r;
        }
      }
      return undefined;
    },
  };
}
