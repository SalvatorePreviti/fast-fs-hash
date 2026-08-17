/**
 * The static relationships between bundles: which may depend on which, and which specifier a bundle
 * must externalize to a sibling rather than inline. All of it is a function of the declarations alone,
 * so it settles once per handle and no build recomputes any of it.
 */
import type { PrecookedBundleConfig } from "./define-bundles-types.ts";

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
  bundles: readonly PrecookedBundleConfig[]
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
} {
  const siblingsByName = new Map<string, ReadonlyMap<string, string>>();
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const b = bundles[i] as PrecookedBundleConfig;
    const siblings = siblingSpecifiersFor(b, bundles);
    if (siblings) {
      siblingsByName.set(b.name, siblings);
    }
  }
  return { siblingsByName };
}
