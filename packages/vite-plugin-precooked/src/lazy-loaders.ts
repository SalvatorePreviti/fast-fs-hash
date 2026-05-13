import type ParcelWatcherNs from "@parcel/watcher";
import type * as FastFsHashNs from "fast-fs-hash";
import type * as RolldownExperimentalNs from "rolldown/experimental";

let _rolldownPromise: Promise<typeof import("rolldown")> | undefined;
export function loadRolldown(): Promise<typeof import("rolldown")> {
  return (_rolldownPromise ??= import("rolldown"));
}

/**
 * Try to load `rolldown/experimental`. Resolves to the namespace if the
 * subpath exists, or `undefined` if it has been removed in a future
 * rolldown release. Anything other than a module-resolution miss
 * (syntax errors, native addon load failures) still rejects.
 */
let _experimentalPromise: Promise<typeof RolldownExperimentalNs | undefined> | undefined;
function loadRolldownExperimental(): Promise<typeof RolldownExperimentalNs | undefined> {
  return (_experimentalPromise ??= import("rolldown/experimental").catch((err: unknown) => {
    if (
      err instanceof Error &&
      "code" in err &&
      (err.code === "ERR_MODULE_NOT_FOUND" || err.code === "ERR_PACKAGE_PATH_NOT_EXPORTED")
    ) {
      return undefined;
    }
    throw err;
  }));
}

/**
 * Process-wide singleton `ResolverFactory`. Probes the stable `rolldown`
 * entry first (forward-compat for when `ResolverFactory` graduates out
 * of `/experimental`) and falls back to `rolldown/experimental`. Throws
 * with a clear message if neither entry exposes it.
 */
let _resolverFactoryPromise: Promise<RolldownExperimentalNs.ResolverFactory> | undefined;
export function loadResolverFactory(): Promise<RolldownExperimentalNs.ResolverFactory> {
  return (_resolverFactoryPromise ??= (async () => {
    const stable = (await loadRolldown()) as unknown as {
      ResolverFactory?: typeof RolldownExperimentalNs.ResolverFactory;
    };
    let Ctor = stable.ResolverFactory;
    if (!Ctor) {
      const experimental = await loadRolldownExperimental();
      Ctor = experimental?.ResolverFactory;
    }
    if (!Ctor) {
      throw new Error(
        "vite-plugin-precooked: ResolverFactory is unavailable. It was not found on `rolldown` " +
          "or `rolldown/experimental`. Update vite-plugin-precooked or pin a compatible rolldown version."
      );
    }
    return new Ctor({ conditionNames: ["import", "node", "default"] });
  })());
}

let _fastFsHashPromise: Promise<typeof FastFsHashNs> | undefined;
export function loadFastFsHash(): Promise<typeof FastFsHashNs> {
  return (_fastFsHashPromise ??= import("fast-fs-hash"));
}

let _parcelWatcherPromise: Promise<typeof ParcelWatcherNs> | undefined;
export function loadParcelWatcher(): Promise<typeof ParcelWatcherNs> {
  // CJS package — namespace import lands on `.default` under ESM.
  return (_parcelWatcherPromise ??= import("@parcel/watcher").then((m) => (m.default ?? m) as typeof ParcelWatcherNs));
}
