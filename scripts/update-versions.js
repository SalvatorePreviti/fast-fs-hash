#!/usr/bin/env node

/**
 * Syncs version and shared metadata from packages/fast-fs-hash/package.json out
 * to the npm/<platform> binary packages, which must publish in lockstep with it.
 *
 * Source of truth is the package, not the repo root: the two workspace packages
 * have independent version counters, so there is nothing sensible a root version
 * could mean. vite-plugin-precooked owns its version outright and is not touched
 * here — it ships no platform packages.
 *
 * Only writes files that actually changed.
 * In CI: throws if any file is out of date (never writes).
 *
 * Note: optionalDependencies are NOT stored in source. They are injected
 * at publish time by scripts/prepublish.js.
 */

import fs from "node:fs";
import path from "node:path";

import { elapsed, getPackage, getPlatforms, logInfo, logOk, NPM_DIR, SyncTracker } from "./lib/utils.js";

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
 * own location so npm deep-links to it and the relative LICENSE/NOTICES.md
 * links in the README it carries resolve.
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

//  - Keep the plugin's declared dependency on fast-fs-hash in step
//
// The workspace symlinks the local copy, so nothing at test time depends on this
// range being right — it only bites users, after publish. Bumping fast-fs-hash
// without bumping it here would ship a plugin that resolves an older, mismatched
// version of an API it uses 11 exports of. `^` is deliberate: while fast-fs-hash
// is 0.0.x, caret pins the patch, which is the intent for a churning API.
{
  const plugin = getPackage("vite-plugin-precooked");
  const pluginPkgPath = path.resolve(plugin.dir, "package.json");
  const pluginPkg = JSON.parse(fs.readFileSync(pluginPkgPath, "utf8"));
  const wanted = `^${version}`;
  const current = pluginPkg.dependencies?.["fast-fs-hash"];

  if (current === undefined) {
    throw new Error("vite-plugin-precooked no longer declares a dependency on fast-fs-hash");
  }
  if (current !== wanted) {
    logInfo(`vite-plugin-precooked: fast-fs-hash ${current} -> ${wanted}`);
  }
  pluginPkg.dependencies["fast-fs-hash"] = wanted;
  sync.syncJson(pluginPkgPath, pluginPkg);
}

sync.logSummary();
sync.throwIfOutOfDate("Package versions are out of date. Run `npm run build` locally and commit the result.");

logOk(`Versions synced (${elapsed(t0)})`);
