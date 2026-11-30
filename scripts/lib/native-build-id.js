/**
 * The native build id: a hash of the addon's C++ sources, compiled into the addon (build-native.js) and into the
 * dist (build-package.js), so a dist loading an addon built from other sources fails with one clear error. Each half's
 * build rebuilds the other when their ids differ (build-native.js, build-ts.js), so a checkout never holds such a pair.
 */

import crypto from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { getPackage } from "./utils.js";

/** The first 16 hex digits of SHA-256 over each native source's path and text, line endings normalized. */
export function nativeBuildId() {
  const nativeDir = join(getPackage("fast-fs-hash").srcDir, "native");
  const files = readdirSync(nativeDir, { recursive: true, encoding: "utf8" })
    .filter((rel) => rel.endsWith(".h") || rel.endsWith(".cpp"))
    .map((rel) => relative(nativeDir, join(nativeDir, rel)).replaceAll("\\", "/"))
    .sort();
  const hash = crypto.createHash("sha256");
  for (const rel of files) {
    // A checkout's line endings (autocrlf on Windows) must not change the id the other platforms' builds compute.
    hash
      .update(rel)
      .update("\0")
      .update(readFileSync(join(nativeDir, rel), "utf8").replaceAll("\r", ""))
      .update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/** Whether the built half `file` (the dist bundle or the addon) exists and was built from other sources than `id`:
 *  each holds its id's 16 hex digits as written, the bundle in a string literal, the addon in its data. */
export function holdsOtherBuildId(file, id) {
  return existsSync(file) && !readFileSync(file).includes(id);
}
