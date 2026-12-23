#!/usr/bin/env node

/**
 * Copies the version and shared metadata of packages/fast-fs-hash/package.json to the npm/<platform> packages, which
 * publish in lockstep with it, and the root's LICENSE and NOTICES.md to every published package. Writes what changed
 * alone; in CI writes nothing and throws where a file is out of date. optionalDependencies come at publish time, by
 * prepublish.js.
 */

import fs from "node:fs";
import path from "node:path";

import {
  elapsed,
  getPackage,
  getPlatforms,
  getPublishDirs,
  logInfo,
  logOk,
  NPM_DIR,
  ROOT_DIR,
  SyncTracker,
} from "./lib/utils.js";

const t0 = performance.now();

const { dir: PKG_DIR } = getPackage("fast-fs-hash");
const mainPkgPath = path.resolve(PKG_DIR, "package.json");
const mainPkg = JSON.parse(fs.readFileSync(mainPkgPath, "utf8"));

const { version, homepage, bugs, engines, repository, license } = mainPkg;
if (!version) {
  throw new Error("packages/fast-fs-hash/package.json is missing a version field");
}

logInfo(`fast-fs-hash version: ${version}`);

/**
 * Apply the synced fields to a platform package.json object.
 *
 * `homepage` intentionally points at fast-fs-hash's README, not the repo root:
 * the root README is the monorepo landing page, and these packages exist only
 * to carry a binary for fast-fs-hash. `directory` is derived from the package's
 * own location so npm deep-links to it.
 */
function syncFields(pkg, dirName) {
  pkg.version = version;
  if (license) {
    pkg.license = license;
  }
  if (homepage) {
    pkg.homepage = homepage;
  }
  if (bugs) {
    pkg.bugs = bugs;
  }
  if (engines) {
    pkg.engines = engines;
  }
  if (repository) {
    pkg.repository = { ...repository, directory: `npm/${dirName}` };
  }
}

const sync = new SyncTracker();
sync.quiet = process.env.CI !== "true"; // Only log summary, not every single file check

for (const platform of getPlatforms()) {
  const pkgPath = path.resolve(NPM_DIR, platform, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  syncFields(pkg, platform);
  sync.syncJson(pkgPath, pkg);
}

for (const name of ["LICENSE", "NOTICES.md"]) {
  const text = fs.readFileSync(path.resolve(ROOT_DIR, name), "utf8");
  for (const dir of getPublishDirs()) {
    sync.syncFile(path.resolve(dir, name), text);
  }
}

sync.logSummary();
sync.throwIfOutOfDate(
  "Package versions or legal files are out of date. Run `npm run build` locally and commit the result.",
);

logOk(`Versions synced (${elapsed(t0)})`);
