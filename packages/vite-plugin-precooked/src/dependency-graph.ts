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

/** The two static lookups every build reads: reverse edges, and each bundle's forbidden specifiers. */
export function buildDependencyGraph(bundles: readonly PrecookedBundleConfig[]): {
  dependentsOf: Map<string, string[]>;
  siblingsByName: Map<string, ReadonlyMap<string, string>>;
} {
  /** Reverse edges. A dependent's artifact embeds a path derived from its dependency's content, so
   *  every invalidation and watch rebuild has to travel this way too. */
  const dependentsOf = new Map<string, string[]>();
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
      let list = dependentsOf.get(dep);
      if (!list) {
        list = [];
        dependentsOf.set(dep, list);
      }
      list.push(b.name);
    }
  }
  return { dependentsOf, siblingsByName };
}
