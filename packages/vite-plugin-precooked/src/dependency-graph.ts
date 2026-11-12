/**
 * The static relationships between bundles: which may depend on which, and which specifier a bundle
 * must externalize to a sibling rather than inline. All of it is a function of the declarations alone,
 * so it settles once per handle and no build recomputes any of it.
 */
import type { PrecookedBundleConfig } from "./define-bundles-types.ts";
import { packageNameOf } from "./plugins.ts";

/** A package a sibling bundle owns, and whether that sibling can serve a module *inside* it. */
export interface SiblingPackage {
  /** The bundle whose `entries` declares the package. */
  owner: string;
  /** The owner cherry-picks, so any module it reaches is addressable — see `moduleSubpaths`. */
  cherry: boolean;
}

/**
 * Specifier -> owning bundle, for every OTHER bundle. Importing one of these used to be the silent
 * double-copy bug; it now externalizes to the bundle whose `entries` declares it, which is the only
 * declaration the edge ever needed.
 *
 * Specifiers `cfg` declares itself are excluded, and that is how to keep a second copy on purpose:
 * saying so in `entries` is the explicit decision a blanket `transitivePackages` is not.
 *
 * Declared keys only. A sibling's *expanded* subpaths would need that sibling built to enumerate,
 * which is the one thing this map must not require.
 */
function siblingSpecifiersFor(
  cfg: PrecookedBundleConfig,
  bundles: readonly PrecookedBundleConfig[],
): ReadonlyMap<string, string> | undefined {
  const out = new Map<string, string>();
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const other = bundles[i] as PrecookedBundleConfig;
    if (other.name === cfg.name) {
      continue;
    }
    const keys = Object.keys(other.entries);
    for (let j = 0, kLen = keys.length; j < kLen; ++j) {
      const key = keys[j] as string;
      if (!out.has(key) && !Object.hasOwn(cfg.entries, key)) {
        out.set(key, other.name);
      }
    }
  }
  return out.size > 0 ? out : undefined;
}

/**
 * Package name -> the sibling that owns it, for a specifier reaching *inside* one of them.
 *
 * The map above answers for the exact keys a sibling declared; this one answers for everything else in
 * those packages. Without it a deep import — `pkg/deep`, which nothing declares because the package
 * exports it as a `./*` pattern — falls through to `transitivePackages` and is INLINED: a second copy
 * of the package, its module state split from the artifact everyone else loads, and the only visible
 * symptom an artifact that quietly grew by three orders of magnitude. It is served from the owner
 * instead, exactly as the serve-side cherry-pick already does for vite's graph.
 *
 * Declarations only, like the map above — `cherry` says the owner *would* be able to serve it, which is
 * a fact about its config, not about a build having happened.
 */
function siblingPackagesFor(
  cfg: PrecookedBundleConfig,
  bundles: readonly PrecookedBundleConfig[],
): ReadonlyMap<string, SiblingPackage> | undefined {
  const out = new Map<string, SiblingPackage>();
  // A package this bundle declares any part of is its own: keeping a second copy on purpose is what
  // declaring it means, and that decision has to outrank a sibling owning the same name.
  const own = new Set<string>();
  for (const key of Object.keys(cfg.entries)) {
    own.add(packageNameOf(key));
  }
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const other = bundles[i] as PrecookedBundleConfig;
    if (other.name === cfg.name) {
      continue;
    }
    const cherry = other.subpaths !== undefined && other.subpaths !== false;
    for (const key of Object.keys(other.entries)) {
      const pkg = packageNameOf(key);
      if (!out.has(pkg) && !own.has(pkg)) {
        out.set(pkg, { owner: other.name, cherry });
      }
    }
  }
  return out.size > 0 ? out : undefined;
}

/** Record `dependent` as reachable from `owner`, once. */
export function addDependent(dependentsOf: Map<string, string[]>, owner: string, dependent: string): void {
  let list = dependentsOf.get(owner);
  if (!list) {
    list = [];
    dependentsOf.set(owner, list);
  }
  if (!list.includes(dependent)) {
    list.push(dependent);
  }
}

/** Which specifiers each bundle must externalize to a sibling rather than inline. */
export function buildDependencyGraph(bundles: readonly PrecookedBundleConfig[]): {
  siblingsByName: Map<string, ReadonlyMap<string, string>>;
  siblingPackagesByName: Map<string, ReadonlyMap<string, SiblingPackage>>;
} {
  const siblingsByName = new Map<string, ReadonlyMap<string, string>>();
  const siblingPackagesByName = new Map<string, ReadonlyMap<string, SiblingPackage>>();
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const b = bundles[i] as PrecookedBundleConfig;
    const siblings = siblingSpecifiersFor(b, bundles);
    if (siblings) {
      siblingsByName.set(b.name, siblings);
    }
    const packages = siblingPackagesFor(b, bundles);
    if (packages) {
      siblingPackagesByName.set(b.name, packages);
    }
  }
  return { siblingsByName, siblingPackagesByName };
}
