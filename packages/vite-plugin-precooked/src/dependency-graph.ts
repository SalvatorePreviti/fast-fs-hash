/**
 * The static relationships between bundles: which may depend on which, and which specifier a bundle
 * must externalize to a sibling rather than inline. All of it is a function of the declarations alone,
 * so it settles once per handle and no build recomputes any of it.
 */
import type { PrecookedBundleConfig } from "./define-bundles-types.ts";

/** Shared empty list, so a bundle with no `dependsOn` allocates nothing on every build. */
export const NO_DEPENDENCIES: readonly string[] = [];

/**
 * Reject unknown `dependsOn` names and cycles before anything builds.
 *
 * Only covers *declared* edges. An auto-wired one is discovered mid-build, and two bundles that import
 * each other's entries deadlock rather than erroring — each side's build waits on the other's proxies.
 * Left as a hang on purpose: packages that import each other in a loop are already broken by design,
 * and paying a wait-for graph on every build to name one would cost more than it saves.
 */
export function validateDependencies(
  bundles: readonly PrecookedBundleConfig[],
  byName: Map<string, PrecookedBundleConfig>
): void {
  /** 1 = on the current path, 2 = fully explored. */
  const visitState = new Map<string, number>();
  const stack: string[] = [];
  const visit = (name: string): void => {
    const seen = visitState.get(name);
    if (seen === 2) {
      return;
    }
    if (seen === 1) {
      const cycle = [...stack.slice(stack.indexOf(name)), name];
      throw new Error(`definePrecookedBundles: dependsOn cycle ${cycle.map((n) => JSON.stringify(n)).join(" -> ")}`);
    }
    visitState.set(name, 1);
    stack.push(name);
    const deps = byName.get(name)?.dependsOn;
    if (deps) {
      for (let i = 0, len = deps.length; i < len; ++i) {
        const dep = deps[i] as string;
        if (!byName.has(dep)) {
          throw new Error(
            `definePrecookedBundles: bundle ${JSON.stringify(name)} dependsOn unknown bundle ${JSON.stringify(dep)}`
          );
        }
        visit(dep);
      }
    }
    stack.pop();
    visitState.set(name, 2);
  };
  for (let i = 0, len = bundles.length; i < len; ++i) {
    visit((bundles[i] as PrecookedBundleConfig).name);
  }
}

/**
 * Specifier -> owning bundle, for every bundle `cfg` neither is nor depends on. Importing one of these
 * used to be the silent-double-copy bug; it now wires the same edge `dependsOn` would have.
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
  const deps = cfg.dependsOn;
  const out = new Map<string, string>();
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const other = bundles[i] as PrecookedBundleConfig;
    if (other.name === cfg.name || deps?.includes(other.name)) {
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

/** The static lookups every build reads. */
export function buildDependencyGraph(bundles: readonly PrecookedBundleConfig[]): {
  dependentsOf: Map<string, string[]>;
  declaredDependencies: Set<string>;
  siblingsByName: Map<string, ReadonlyMap<string, string>>;
} {
  /**
   * Reverse edges: who has to be told when this bundle rebuilds. Seeded from the declarations and
   * added to as a build discovers an auto-wired import, because the failure it prevents — a dependent
   * whose workers hold a stale copy — does not care how the edge got there.
   */
  const dependentsOf = new Map<string, string[]>();
  /**
   * Bundles some other bundle declares a `dependsOn` for. Narrower than {@link dependentsOf} on
   * purpose: this decides whether a build materializes a proxy for EVERY subpath it exposes, which is
   * thousands of files for a cherry-pick bundle. An auto edge writes only the specifiers it imports.
   */
  const declaredDependencies = new Set<string>();
  const siblingsByName = new Map<string, ReadonlyMap<string, string>>();
  for (let i = 0, len = bundles.length; i < len; ++i) {
    const b = bundles[i] as PrecookedBundleConfig;
    const siblings = siblingSpecifiersFor(b, bundles);
    if (siblings) {
      siblingsByName.set(b.name, siblings);
    }
    const deps = b.dependsOn ?? NO_DEPENDENCIES;
    for (let j = 0, dLen = deps.length; j < dLen; ++j) {
      const dep = deps[j] as string;
      declaredDependencies.add(dep);
      addDependent(dependentsOf, dep, b.name);
    }
  }
  return { dependentsOf, declaredDependencies, siblingsByName };
}
