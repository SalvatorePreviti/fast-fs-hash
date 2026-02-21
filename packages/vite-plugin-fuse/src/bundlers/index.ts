/**
 * Bundler engine registry and factory.
 *
 * Re-exports all bundler classes and provides {@link createBundler} for
 * instantiating the appropriate engine from a {@link FuseBundler} string.
 *
 * Each call to {@link createBundler} returns a **new instance** — bundler
 * instances are intended to be owned by a single {@link FusedPackage}.
 * Shared state (e.g. the lazily loaded `rolldown` or `esbuild` module)
 * lives as static fields on each bundler class.
 */

import type { FuseBundler } from "../types";
import { BaseBundler } from "./BaseBundler";
import { EsbuildBundler } from "./EsbuildBundler";
import { RolldownBundler } from "./RolldownBundler";
import { ViteBundler } from "./ViteBundler";

export { BaseBundler, EsbuildBundler, RolldownBundler, ViteBundler };

/**
 * Creates a new bundler instance for the given engine name.
 *
 * Each call returns a **fresh instance** so that each package owns its
 * own bundler.  Shared resources (e.g. the lazily loaded `rolldown` or
 * `esbuild` module) are cached as static fields on the bundler classes.
 *
 * @param name The bundler engine identifier (`"vite"`, `"esbuild"`, or `"rolldown"`).
 * @returns A new bundler instance.
 */
export function createBundler(name: FuseBundler): BaseBundler {
  switch (name) {
    case "esbuild":
      return new EsbuildBundler();
    case "rolldown":
      return new RolldownBundler();
    default:
      return new ViteBundler();
  }
}
