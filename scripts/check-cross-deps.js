#!/usr/bin/env node

/**
 * Guards the one thing the workspace cannot test: vite-plugin-precooked declares
 * `"fast-fs-hash": "<range>"`, but npm symlinks the local copy, so every test in
 * this repo passes no matter what that range says. A range that resolves to
 * nothing — or to a version without the exports the plugin uses — breaks only
 * for users, only after publish.
 *
 *   node scripts/check-cross-deps.js                     range resolves on npm
 *   node scripts/check-cross-deps.js --version 0.0.5     ...and admits 0.0.5
 *   node scripts/check-cross-deps.js --offline           skip the registry call
 *
 * Run in the publish job before `npm publish`, with --version when fast-fs-hash
 * is being published in the same run.
 */

import path from "node:path";

import semver from "semver";

import { elapsed, getPackage, logError, logInfo, logOk, logTitle, readJson, readPackageVersion } from "./lib/utils.js";

const args = process.argv.slice(2);
const offline = args.includes("--offline");
const versionArg = args.includes("--version") ? args[args.indexOf("--version") + 1] : null;

const t0 = performance.now();
logTitle("Checking cross-package dependency...");

const plugin = getPackage("vite-plugin-precooked");
const pluginPkg = readJson(path.resolve(plugin.dir, "package.json"));
const range = pluginPkg.dependencies?.["fast-fs-hash"];

const failures = [];

if (!range) {
  failures.push("vite-plugin-precooked does not declare a dependency on fast-fs-hash");
} else if (!semver.validRange(range)) {
  failures.push(`"${range}" is not a valid semver range`);
} else {
  logInfo(`vite-plugin-precooked depends on fast-fs-hash@${range}`);

  // The version in the workspace is what every test actually ran against. If the
  // declared range excludes it, the tests prove nothing about what users install.
  const local = readPackageVersion("fast-fs-hash");
  if (!semver.satisfies(local, range, { includePrerelease: true })) {
    failures.push(
      `the workspace copy (${local}) does not satisfy "${range}" — ` +
        `the whole suite runs against a version users would never get`,
    );
  } else {
    logOk(`workspace fast-fs-hash ${local} satisfies the declared range`);
  }

  if (versionArg) {
    if (!semver.satisfies(versionArg, range, { includePrerelease: true })) {
      failures.push(
        `fast-fs-hash ${versionArg} is being published but does not satisfy "${range}" — ` +
          `installing the plugin would silently pull an older fast-fs-hash`,
      );
    } else {
      logOk(`publish candidate ${versionArg} satisfies the declared range`);
    }
  }

  if (!offline) {
    const res = await fetch("https://registry.npmjs.org/fast-fs-hash", {
      headers: { accept: "application/vnd.npm.install-v1+json" },
    }).catch((err) => {
      throw new Error(`could not reach the npm registry: ${err.message}`);
    });
    if (!res.ok) {
      throw new Error(`npm registry returned ${res.status} for fast-fs-hash`);
    }
    const published = Object.keys((await res.json()).versions ?? {});
    const match = semver.maxSatisfying(published, range, { includePrerelease: true });
    if (match) {
      logOk(`range resolves to published fast-fs-hash ${match}`);
    } else if (versionArg) {
      // Publishing both in one run: fast-fs-hash goes first, so by the time the
      // plugin lands the range resolves. Already asserted versionArg fits above.
      logInfo(`nothing published satisfies "${range}" yet — this run publishes fast-fs-hash ${versionArg} first`);
    } else {
      failures.push(
        `no published fast-fs-hash version satisfies "${range}" — the plugin would be uninstallable.\n` +
          `      Publish fast-fs-hash first (target "both"), or widen the range.\n` +
          `      Registry has ${published.length} versions, latest: ${published.slice(-3).join(", ")}`,
      );
    }
  }
}

if (failures.length > 0) {
  for (const f of failures) {
    logError(f);
  }
  process.exit(1);
}

logOk(`cross-package dependency ok (${elapsed(t0)})`);
