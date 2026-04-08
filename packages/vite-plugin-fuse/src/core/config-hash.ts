/**
 * Config hash computation for cache key derivation.
 * Lives in `core/` because it depends on {@link FusedPackage}.
 * @internal
 */

import { XxHash128Stream } from "fast-fs-hash";
import { hashValue } from "../utils/serialize";
import type { FusedPackage } from "./FusedPackage";

/**
 * Computes the xxHash3-128 hex string of a package's build-affecting configuration.
 * Hashes per-package config, resolved entry point, resolved bundler name,
 * subpath entries, and global Vite options in a single pass.
 * @internal
 */
export function computeConfigHash(pkg: FusedPackage): string {
  const hasher = new XxHash128Stream();
  hashValue(hasher, pkg.config);
  hasher.addString("\0");
  hasher.addString(pkg.entryPoint);
  hasher.addString("\0");
  // Include the resolved bundler name so switching the global default
  // bundler (e.g. from "vite" to "rolldown") properly invalidates caches.
  const bundlerName = pkg.config.bundler ?? pkg.owner.options.bundler ?? "vite";
  hasher.addString(`b:${bundlerName}\0`);
  // Include the resolved preservePaths value so that toggling it
  // invalidates the cache even when the user config doesn't explicitly
  // specify preservePaths.
  hasher.addString(`pp:${pkg.preservePaths ? "1" : "0"}\0`);
  const si = pkg.subpathInfo;
  if (si) {
    const subs = si.subpaths;
    for (let i = 0, len = subs.length; i < len; ++i) {
      const sub = subs[i];
      hasher.addString(sub.specifier);
      hasher.addString(":");
      hasher.addString(sub.entryPoint);
      hasher.addString("\0");
    }
  }
  hasher.addString(pkg.owner.optionsHash);
  return hasher.digest().toString("hex");
}
