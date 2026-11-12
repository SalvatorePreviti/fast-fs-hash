import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import type * as RolldownExperimentalNs from "rolldown/experimental";

let _rolldownPromise: Promise<typeof import("rolldown")> | undefined;
export function loadRolldown(): Promise<typeof import("rolldown")> {
  return (_rolldownPromise ??= import("rolldown"));
}

let _rolldownUtilsPromise: Promise<typeof import("rolldown/utils")> | undefined;
/** rolldown's utilities (`parseModuleId`): ~2 ms more once rolldown is loaded, so only a build asks. */
export function loadRolldownUtils(): Promise<typeof import("rolldown/utils")> {
  return (_rolldownUtilsPromise ??= import("rolldown/utils"));
}

/**
 * rolldown's version, for the fingerprint. Read from its `package.json` (~0.7ms)
 * instead of importing the module for `VERSION` (~20ms) — that import is the only
 * thing a fully-cached run would need rolldown for, so this is what lets a cache
 * hit skip it entirely. Falls back to the module if a future rolldown stops
 * exporting `./package.json`, or ships a package.json without a version.
 */
let _versionPromise: Promise<string> | undefined;
export function loadRolldownVersion(): Promise<string> {
  return (_versionPromise ??= (async () => {
    try {
      const path = createRequire(import.meta.url).resolve("rolldown/package.json");
      const version = (JSON.parse(await readFile(path, "utf8")) as { version?: unknown }).version;
      if (typeof version === "string" && version !== "") {
        return version;
      }
    } catch {
      // Not exported / unreadable / unparsable — fall back to the module below.
    }
    return ((await loadRolldown()) as unknown as { VERSION?: string }).VERSION ?? "";
  })());
}

/**
 * This plugin's own version, for the fingerprint. Its code decides the artifact's bytes — the
 * merged surface, the slot scheme, the intrinsics runtime — so an upgrade has to invalidate every
 * cached bundle. A consumer's lockfile usually moves too, but not for a linked or workspace
 * install, which is exactly where the plugin gets upgraded most often.
 *
 * `../package.json` resolves the same from `src/` and from `dist/`. Editing the plugin WITHOUT
 * bumping the version still goes unnoticed; that is a development concern, and `cache: false` is
 * the answer to it.
 */
let _ownVersionPromise: Promise<string> | undefined;
export function loadPrecookedVersion(): Promise<string> {
  return (_ownVersionPromise ??= (async () => {
    try {
      const path = new URL("../package.json", import.meta.url);
      const version = (JSON.parse(await readFile(path, "utf8")) as { version?: unknown }).version;
      return typeof version === "string" ? version : "";
    } catch {
      return ""; // Unreadable: the lockfile marker is still in the digest.
    }
  })());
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
export function loadResolverCtor(): Promise<typeof RolldownExperimentalNs.ResolverFactory> {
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
          "or `rolldown/experimental`. Update vite-plugin-precooked or pin a compatible rolldown version.",
      );
    }
    return Ctor;
  })());
}
