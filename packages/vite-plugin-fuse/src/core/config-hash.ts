/**
 * Config hash computation for cache key derivation.
 * Lives in `core/` because it depends on {@link FusedPackage}.
 * @internal
 */

import { createHash } from "node:crypto";
import { hashValue } from "../utils/serialize";
import type { FusedPackage } from "./FusedPackage";

/**
 * Computes the MD5 hash of a package's build-affecting configuration.
 * Hashes per-package config, resolved entry point, resolved bundler name,
 * subpath entries, and global Vite options in a single MD5 pass.
 * @internal
 */
export function computeConfigHash(pkg: FusedPackage): string {
  const hash = createHash("md5");
  hashValue(hash, pkg.config);
  hash.update("\0");
  hash.update(pkg.entryPoint);
  hash.update("\0");
  // Include the resolved bundler name so switching the global default
  // bundler (e.g. from "vite" to "rolldown") properly invalidates caches.
  const bundlerName = pkg.config.bundler ?? pkg.owner.options.bundler ?? "vite";
  hash.update(`b:${bundlerName}\0`);
  // Include the resolved preservePaths value so that toggling it
  // invalidates the cache even when the user config doesn't explicitly
  // specify preservePaths.
  hash.update(`pp:${pkg.preservePaths ? "1" : "0"}\0`);
  const si = pkg.subpathInfo;
  if (si) {
    const subs = si.subpaths;
    for (let i = 0, len = subs.length; i < len; ++i) {
      const sub = subs[i];
      hash.update(sub.specifier);
      hash.update(":");
      hash.update(sub.entryPoint);
      hash.update("\0");
    }
  }
  hash.update(pkg.owner.optionsHash);
  return hash.digest("hex");
}
