#!/usr/bin/env node

/**
 * Builds the native C++ addon via cmake-js into packages/fast-fs-hash/build/{Release,Debug}, where the loader finds
 * it from both src/ and dist/; then rebuilds the dist when that was built from other native sources, unless
 * --skip-other-half (build-all.js builds it beside this).
 *
 *   node scripts/build-native.js           # release build
 *   node scripts/build-native.js --debug   # debug build
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { buildPackage } from "./lib/build-package.js";
import { holdsOtherBuildId, nativeBuildId } from "./lib/native-build-id.js";
import { getPackage, logInfo, logOk, ROOT_DIR } from "./lib/utils.js";

const { dir: PKG_DIR, distDir: DIST_DIR } = getPackage("fast-fs-hash");

const OUT_DIR = path.resolve(PKG_DIR, "build");

const isDebug = process.argv.includes("--debug");
const wantType = isDebug ? "Debug" : "Release";

// Wipe a build tree a build would not mend: cmake keeps its cached CMAKE_BUILD_TYPE and the sources of the checkout it
// was copied from, cmake-js the headers of the node that configured it, and a failed configure leaves nothing to build.
try {
  const cache = readFileSync(path.resolve(OUT_DIR, "CMakeCache.txt"), "utf8");
  const cached = /CMAKE_BUILD_TYPE:\w+=(\w+)/.exec(cache)?.[1];
  const madeIn = /^CMAKE_HOME_DIRECTORY:\w+=(.+?)\r?$/m.exec(cache)?.[1];
  const madeBy = /^CMAKE_JS_INC:\w+=.*?[\\/](v\d+\.\d+\.\d+)[\\/]/m.exec(cache)?.[1];
  let why = "";
  if (cached && cached !== wantType) {
    why = `Switching native build ${cached} → ${wantType}`;
  } else if (!existsSync(path.resolve(OUT_DIR, "CMakeFiles", "TargetDirectories.txt"))) {
    why = "Unfinished configure";
  } else if (madeIn && path.resolve(madeIn) !== ROOT_DIR) {
    why = `Build tree made in ${madeIn}`;
  } else if (madeBy && madeBy !== process.version) {
    why = `Build tree made by node ${madeBy}`;
  }
  if (why) {
    logInfo(`${why}; clearing ${OUT_DIR}`);
    rmSync(OUT_DIR, { recursive: true, force: true });
  }
} catch {
  // no existing cache — nothing to reconcile
}

// The build id, as a header the addon includes: rewritten only when it changes, so the build tracks it as a source.
const idHeader = path.resolve(OUT_DIR, "generated", "fsh_build_id.h");
const buildId = nativeBuildId();
const idText = `#define FSH_BUILD_ID "${buildId}"\n`;
if (!existsSync(idHeader) || readFileSync(idHeader, "utf8") !== idText) {
  mkdirSync(path.dirname(idHeader), { recursive: true });
  writeFileSync(idHeader, idText);
}

// Not "compile": after a failure that wipes OUT_DIR, the id header too, and builds it all again.
const args = ["build", "--out", OUT_DIR];

// cmake-js defaults to Release, so debug must be requested explicitly (sets
// CMAKE_BUILD_TYPE=Debug, which CMakeLists uses to keep symbols + skip LTO/strip).
args.push(isDebug ? "--debug" : "--release");

// Pass through any --arch flag (for cross-compilation)
const archIdx = process.argv.indexOf("--arch");
if (archIdx !== -1 && process.argv[archIdx + 1]) {
  args.push("--arch", process.argv[archIdx + 1]);
}

const cmakeJs = path.resolve(ROOT_DIR, "node_modules/.bin/cmake-js");

logInfo(`Building native addon (${isDebug ? "debug" : "release"})...`);

execFileSync(cmakeJs, args, {
  cwd: ROOT_DIR,
  stdio: "inherit",
  env: process.env,
  shell: process.platform === "win32",
});

// Print binary sizes (baseline + x64 variants) from the config that was built
const releaseDir = path.resolve(OUT_DIR, wantType);
try {
  for (const f of readdirSync(releaseDir)) {
    if (f.startsWith("fast_fs_hash") && f.endsWith(".node")) {
      const { size } = statSync(path.resolve(releaseDir, f));
      const kb = (size / 1024).toFixed(1);
      logOk(`${f}: ${kb} KB (${size} bytes)`);
    }
  }
} catch {
  // cross-compile or missing — skip
}

// A dist built from other sources refuses this addon. No dist is no pair: CI builds it next.
if (!process.argv.includes("--skip-other-half") && holdsOtherBuildId(path.resolve(DIST_DIR, "index.cjs"), buildId)) {
  logInfo("The dist was built from other native sources: rebuilding it...");
  await buildPackage("fast-fs-hash");
}
