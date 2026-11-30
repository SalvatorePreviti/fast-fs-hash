#!/usr/bin/env node

/**
 * Builds everything in parallel: native C++ addon + JS/TS bundles.
 * Native is built in release mode by default.
 *
 * Usage:
 *   node scripts/build-all.js           # release native + TS
 *   node scripts/build-all.js --debug   # debug native + TS
 */

import { writeBuildHash } from "./build-hash.js";
import { elapsed, getPackage, logError, logOk, logTitle, ROOT_DIR, runScript } from "./lib/utils.js";

const { distDir: DIST_DIR } = getPackage("fast-fs-hash");

const debug = process.argv.includes("--debug");
// Each child skips rebuilding the other half: this builds both.
const nativeArgs = [debug ? "--debug" : "--release", "--skip-other-half"];

const t0 = performance.now();

const results = await Promise.allSettled([
  runScript("build-native.js", nativeArgs),
  runScript("build-ts.js", ["--skip-other-half"]),
]);

const failures = results.filter((r) => r.status === "rejected");
if (failures.length > 0) {
  for (const f of failures) {
    logError(f.reason?.message ?? f.reason);
  }
  logError(`Build failed after ${elapsed(t0)}`);
  process.exit(1);
}

await writeBuildHash();

// Smoke test: the built dist, end to end. build-all builds for this machine only (a cross build runs build-native.js
// --arch), so a dist that cannot load here is a failed build.
{
  const s = performance.now();
  const { fork } = await import("node:child_process");
  const { resolve } = await import("node:path");
  const smokeTest = resolve(ROOT_DIR, "test/fast-fs-hash/smoke-test/smoke-test.mjs");
  const modulePath = resolve(DIST_DIR, "index.mjs");
  await new Promise((res, rej) => {
    const child = fork(smokeTest, [], {
      stdio: "inherit",
      env: { ...process.env, FAST_FS_HASH_MODULE: modulePath, SMOKE_TEST_QUIET: "1" },
    });
    child.on("exit", (code) => (code === 0 ? res() : rej(new Error(`Smoke test failed (exit code ${code})`))));
    child.on("error", rej);
  });
  logOk(`Smoke test (${elapsed(s)})`);
}

await Promise.all([runScript("build-readme.js"), runScript("update-versions.js")]);

logTitle(`All builds completed in ${elapsed(t0)}`);
