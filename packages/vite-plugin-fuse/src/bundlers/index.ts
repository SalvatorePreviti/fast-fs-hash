/**
 * Bundler engine registry and factory.
 *
 * Re-exports all bundler classes and provides {@link createBundler} for
 * instantiating the appropriate engine from a {@link FuseBundler} string.
 */

import type { FuseBundler } from "../types";
import { BaseBundler } from "./BaseBundler";
import { EsbuildBundler } from "./EsbuildBundler";
import { RolldownBundler } from "./RolldownBundler";
import { ViteBundler } from "./ViteBundler";

export { BaseBundler, EsbuildBundler, RolldownBundler, ViteBundler };

/** Singleton bundler instances — one per engine type. */
const _viteBundler = new ViteBundler();
const _esbuildBundler = new EsbuildBundler();
const _rolldownBundler = new RolldownBundler();

/**
 * Returns the bundler instance for the given engine name.
 *
 * Bundler instances are singletons — they hold no per-package state, so
 * sharing them across packages is safe and avoids unnecessary allocations.
 *
 * @param name The bundler engine identifier.
 * @returns The corresponding bundler instance.
 */
export function createBundler(name: FuseBundler): BaseBundler {
  switch (name) {
    case "esbuild":
      return _esbuildBundler;
    case "rolldown":
      return _rolldownBundler;
    default:
      return _viteBundler;
  }
}
