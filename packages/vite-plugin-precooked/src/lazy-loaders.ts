/**
 * Lazy native-addon loaders. Cold plugin import doesn't pay for native
 * addons users may never touch:
 *   - `rolldown` (~23 ms native addon)            → first `buildBundle`.
 *   - `rolldown/experimental` (ResolverFactory)   → only when a bundle
 *     uses `subpaths: true` or a `string[]` allow-list. Carries the
 *     same native addon as `rolldown` (negligible incremental cost).
 *   - `fast-fs-hash` (~5 ms native addon)         → cache / fingerprint
 *     / project-markers / watcher-root paths.
 *   - `@parcel/watcher` (~3 ms native addon)      → first watcher start.
 *
 * Each loader is a memoized `??=` promise — concurrent calls share one
 * `import(...)` (stampede-safe by construction). Types come in eagerly
 * via type-only imports (erased at runtime).
 */

import type ParcelWatcherNs from "@parcel/watcher";
import type * as FastFsHashNs from "fast-fs-hash";
import type * as RolldownExperimentalNs from "rolldown/experimental";

let _rolldownPromise: Promise<typeof import("rolldown")> | undefined;
export function loadRolldown(): Promise<typeof import("rolldown")> {
  return (_rolldownPromise ??= import("rolldown"));
}

let _experimentalPromise: Promise<typeof RolldownExperimentalNs> | undefined;
export function loadRolldownExperimental(): Promise<typeof RolldownExperimentalNs> {
  return (_experimentalPromise ??= import("rolldown/experimental"));
}

/**
 * Module-level singleton `ResolverFactory`. Constructed once per Node
 * process and shared by every {@link definePrecookedBundles} call —
 * rolldown's resolver holds an internal resolution cache, so two
 * handles in the same process (typical for vitest workspaces) share
 * the warmed-up state.
 *
 * Forward-compatibility: tries the **stable** `rolldown` entry first
 * (in case rolldown graduates `ResolverFactory` out of `/experimental`
 * in a future minor), falls back to `rolldown/experimental`. As of
 * rolldown@1.0.0 only the experimental entry exports it, but the
 * try-stable-first order means we transparently follow upstream when
 * it stabilizes — no plugin update needed.
 *
 * `conditionNames: ["import", "node", "default"]` matches Node's
 * ESM-loader defaults; without explicit conditions every modern
 * `exports`-keyed package fails with "not exported under no conditions".
 */
let _resolverFactoryPromise: Promise<RolldownExperimentalNs.ResolverFactory> | undefined;
export function loadResolverFactory(): Promise<RolldownExperimentalNs.ResolverFactory> {
  return (_resolverFactoryPromise ??= (async () => {
    // 1. Probe the stable entry first. If `ResolverFactory` ever moves
    //    there, we're future-proof with no version bump.
    const stable = (await loadRolldown()) as unknown as {
      ResolverFactory?: typeof RolldownExperimentalNs.ResolverFactory;
    };
    const Ctor = stable.ResolverFactory ?? (await loadRolldownExperimental()).ResolverFactory;
    return new Ctor({ conditionNames: ["import", "node", "default"] });
  })());
}

let _fastFsHashPromise: Promise<typeof FastFsHashNs> | undefined;
export function loadFastFsHash(): Promise<typeof FastFsHashNs> {
  return (_fastFsHashPromise ??= import("fast-fs-hash"));
}

let _parcelWatcherPromise: Promise<typeof ParcelWatcherNs> | undefined;
export function loadParcelWatcher(): Promise<typeof ParcelWatcherNs> {
  // `@parcel/watcher` is CJS; under ESM the namespace import lands on
  // `.default`. Normalize so callers see the same shape both ways.
  return (_parcelWatcherPromise ??= import("@parcel/watcher").then((m) => (m.default ?? m) as typeof ParcelWatcherNs));
}
