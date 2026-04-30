/**
 * Lazy native-addon loaders. Cold plugin import doesn't pay for native
 * addons users may never touch:
 *   - `rolldown` (~23 ms native addon)            → first `buildBundle`.
 *   - `fast-fs-hash` (~5 ms native addon)         → cache / fingerprint
 *     / project-markers / watcher-root paths.
 *   - `rolldown/experimental` (ResolverFactory)   → only when a bundle
 *     uses `subpaths: true`.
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

let _fastFsHashPromise: Promise<typeof FastFsHashNs> | undefined;
export function loadFastFsHash(): Promise<typeof FastFsHashNs> {
  return (_fastFsHashPromise ??= import("fast-fs-hash"));
}

let _experimentalPromise: Promise<typeof RolldownExperimentalNs> | undefined;
export function loadRolldownExperimental(): Promise<typeof RolldownExperimentalNs> {
  return (_experimentalPromise ??= import("rolldown/experimental"));
}

let _parcelWatcherPromise: Promise<typeof ParcelWatcherNs> | undefined;
export function loadParcelWatcher(): Promise<typeof ParcelWatcherNs> {
  // `@parcel/watcher` is CJS; under ESM the namespace import lands on
  // `.default`. Normalize so callers see the same shape both ways.
  return (_parcelWatcherPromise ??= import("@parcel/watcher").then((m) => (m.default ?? m) as typeof ParcelWatcherNs));
}
