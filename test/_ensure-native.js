import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { holdsOtherBuildId, nativeBuildId } from "../scripts/lib/native-build-id.js";

const PACKAGE_DIR = resolve(import.meta.dirname, "../packages/fast-fs-hash");
const BUILD_DIR = resolve(PACKAGE_DIR, "build");

/** Fails the run up front when the addon or the built package is missing (the loader would only say to install the
 *  platform package) or older than the native sources: a green run would prove the old code, and the processes some
 *  tests start, which load the built package, would end at once and those tests wait for them. */
export default function setup() {
  const dist = resolve(PACKAGE_DIR, "dist/index.cjs");
  if (!existsSync(dist)) {
    throw new Error(
      "fast-fs-hash is not built: packages/fast-fs-hash/dist is missing.\n  Run `npm run build:ts` first.",
    );
  }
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
  const id = nativeBuildId();
  for (const built of [addon, dist]) {
    if (holdsOtherBuildId(built, id)) {
      throw new Error(
        `${built} was built from other sources than packages/fast-fs-hash/src/native holds now.\n` +
          "  Run `npm run build` first.",
      );
    }
  }
}
