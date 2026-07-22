import type ParcelWatcherNs from "@parcel/watcher";
import type * as RolldownExperimentalNs from "rolldown/experimental";

let _rolldownPromise: Promise<typeof import("rolldown")> | undefined;
export function loadRolldown(): Promise<typeof import("rolldown")> {
  return (_rolldownPromise ??= import("rolldown"));
}

/**
 * Load `rolldown/experimental`, or `undefined` if the subpath was removed in a
 * future rolldown. Only a resolution miss is swallowed; other errors reject.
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
 * The `ResolverFactory` constructor. Probes stable `rolldown` first (forward-compat
 * for when it graduates out of `/experimental`), then falls back; throws with a
 * clear message if neither exposes it.
 */
let _resolverCtorPromise: Promise<typeof RolldownExperimentalNs.ResolverFactory> | undefined;
function loadResolverCtor(): Promise<typeof RolldownExperimentalNs.ResolverFactory> {
  return (_resolverCtorPromise ??= (async () => {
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
    return Ctor;
  })());
}

// One singleton factory per target: browser resolves the `browser` export
// condition (matching the browser build's platform), node keeps `node`.
let _resolverFactoryNode: Promise<RolldownExperimentalNs.ResolverFactory> | undefined;
let _resolverFactoryBrowser: Promise<RolldownExperimentalNs.ResolverFactory> | undefined;

/** Process-wide singleton `ResolverFactory` for the given target's export conditions. */
export function loadResolverFactory(browser = false): Promise<RolldownExperimentalNs.ResolverFactory> {
  if (browser) {
    return (_resolverFactoryBrowser ??= loadResolverCtor().then(
      (Ctor) => new Ctor({ conditionNames: ["browser", "import", "default"] })
    ));
  }
  return (_resolverFactoryNode ??= loadResolverCtor().then(
    (Ctor) => new Ctor({ conditionNames: ["import", "node", "default"] })
  ));
}

let _parcelWatcherPromise: Promise<typeof ParcelWatcherNs> | undefined;
export function loadParcelWatcher(): Promise<typeof ParcelWatcherNs> {
  // CJS package — namespace import lands on `.default` under ESM.
  return (_parcelWatcherPromise ??= import("@parcel/watcher").then((m) => (m.default ?? m) as typeof ParcelWatcherNs));
}
