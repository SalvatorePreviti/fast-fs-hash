import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { holdsOtherBuildId, nativeBuildId } from "../scripts/lib/native-build-id.js";

const BUILD_DIR = resolve(import.meta.dirname, "../packages/fast-fs-hash/build");

/** Fails the run up front when the addon is missing (the loader would only say to install the platform package) or
 *  older than its sources (a green run would prove the old code). */
export default function setup() {
  // CI sets this to `fatal` to mean "the addon must load" — that still wants the
  // check. Any other truthy value opts out of the native paths entirely.
  const optOut = process.env.FAST_FS_HASH_NO_NATIVE;
  if (optOut && optOut !== "fatal") {
    return;
  }
  const addon = ["Release", "Debug"].map((c) => resolve(BUILD_DIR, c, "fast_fs_hash.node")).find((f) => existsSync(f));
  if (addon === undefined) {
    throw new Error(
      "fast-fs-hash native addon is not built.\n" +
        "  Run `npm run build:native` first, or set FAST_FS_HASH_NO_NATIVE=1 to skip the native paths.",
    );
  }
  if (holdsOtherBuildId(addon, nativeBuildId())) {
    throw new Error(
      `${addon} was built from other sources than packages/fast-fs-hash/src/native holds now.\n` +
        "  Run `npm run build:native` first.",
    );
  }
}
