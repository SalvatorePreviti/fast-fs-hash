#!/usr/bin/env node

/**
 * Builds the JS/TS artifacts of the workspace packages (each one's settings: BUILD_RECIPES in lib/build-package.js);
 * with fast-fs-hash, then rebuilds its local addon when that was built from other native sources, unless
 * --skip-other-half (build-all.js builds it beside this).
 *
 *   node scripts/build-ts.js                        every package
 *   node scripts/build-ts.js fast-fs-hash           just one
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { buildPackage } from "./lib/build-package.js";
import { holdsOtherBuildId, nativeBuildId } from "./lib/native-build-id.js";
import { elapsed, getPackage, logInfo, logOk, logTitle, PACKAGE_NAMES, runScript } from "./lib/utils.js";

const requested = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const names = requested.length > 0 ? requested : PACKAGE_NAMES;

const t0 = performance.now();
logTitle(`Building TypeScript (${names.join(", ")})...`);

for (const name of names) {
  await buildPackage(name);
}

logOk(`TS build completed (${elapsed(t0)})`);

// The addon the loader would take (build/Release, else build/Debug; build-native.js keeps one), rebuilt in its own
// mode when this dist refuses it. No addon is no pair: CI builds the TS alone too.
if (names.includes("fast-fs-hash") && !process.argv.includes("--skip-other-half")) {
  const buildDir = resolve(getPackage("fast-fs-hash").dir, "build");
  const type = ["Release", "Debug"].find((t) => existsSync(resolve(buildDir, t, "fast_fs_hash.node")));
  if (type && holdsOtherBuildId(resolve(buildDir, type, "fast_fs_hash.node"), nativeBuildId())) {
    logInfo("The native addon was built from other sources: rebuilding it...");
    await runScript("build-native.js", [type === "Debug" ? "--debug" : "--release"]);
  }
}
