import { existsSync } from "node:fs";
import { resolve } from "node:path";

const BUILD_DIR = resolve(import.meta.dirname, "../packages/fast-fs-hash/build");

/**
 * Both suites resolve `fast-fs-hash` to source, so a missing addon surfaces as
 * "install the platform-specific package" — right for consumers, useless to a
 * contributor. Fail up front with the instruction that actually applies here.
 */
export default function setup(): void {
  if (process.env.FAST_FS_HASH_NO_NATIVE) {
    return;
  }
  const built = ["Release", "Debug"].some((c) => existsSync(resolve(BUILD_DIR, c, "fast_fs_hash.node")));
  if (!built) {
    throw new Error(
      "fast-fs-hash native addon is not built.\n" +
        "  Run `npm run build:native` first, or set FAST_FS_HASH_NO_NATIVE=1 to skip the native paths."
    );
  }
}
