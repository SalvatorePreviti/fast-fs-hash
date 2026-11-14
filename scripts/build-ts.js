#!/usr/bin/env node

/**
 * Builds the JS/TS artifacts of the workspace packages.
 *
 *   node scripts/build-ts.js                        every package
 *   node scripts/build-ts.js fast-fs-hash           just one
 *
 * The per-package differences live in BUILD_RECIPES (scripts/lib/build-package.js).
 */

import { buildPackage } from "./lib/build-package.js";
import { elapsed, logOk, logTitle, PACKAGE_NAMES } from "./lib/utils.js";

const requested = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const names = requested.length > 0 ? requested : PACKAGE_NAMES;

const t0 = performance.now();
logTitle(`Building TypeScript (${names.join(", ")})...`);

for (const name of names) {
  await buildPackage(name);
}

logOk(`TS build completed (${elapsed(t0)})`);
