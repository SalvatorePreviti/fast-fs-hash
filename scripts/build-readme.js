#!/usr/bin/env node

/**
 * Syncs the files each publishable package carries; the publish job runs it too. The root README goes nowhere.
 *   packages/fast-fs-hash/README.md  ->  npm/<platform>/README.md  (+ notice; ignored, written every run)
 *   LICENSE, NOTICES.md              ->  packages/fast-fs-hash, npm/<platform>  (committed; in CI: checked)
 */

import fs from "node:fs";
import path from "node:path";

import { elapsed, getPackage, getPlatforms, logInfo, logOk, NPM_DIR, ROOT_DIR, SyncTracker } from "./lib/utils.js";

const t0 = performance.now();

const ffh = getPackage("fast-fs-hash");
const platformDirs = getPlatforms().map((p) => path.resolve(NPM_DIR, p));

/** Notice prepended to README.md in platform-specific binary packages. */
function platformReadmeNotice(pkgName) {
  return [
    `> **⚠️ This is a platform-specific binary package.**`,
    `>`,
    `> You should not install \`${pkgName}\` directly.`,
    `> Instead, install the main package which will automatically select the correct binary for your platform:`,
    `>`,
    `> \`\`\`sh`,
    `> npm install fast-fs-hash`,
    `> \`\`\``,
    `>`,
    `> See [fast-fs-hash on npm](https://www.npmjs.com/package/fast-fs-hash) for documentation.`,
    "",
    "---",
    "",
  ].join("\n");
}

const sync = new SyncTracker();
sync.quiet = process.env.CI !== "true";

logInfo(`Syncing shared files -> ${platformDirs.length + 1} packages`);

//  - fast-fs-hash's README is what the platform packages show: not committed, so a README change
//    never conflicts ten times
const ffhReadme = fs.readFileSync(path.resolve(ffh.dir, "README.md"), "utf8");
for (const dir of platformDirs) {
  const pkgName = `@fast-fs-hash/${path.basename(dir)}`;
  fs.writeFileSync(path.resolve(dir, "README.md"), platformReadmeNotice(pkgName) + ffhReadme);
}

//  - Legal files come from the root and are identical everywhere
const license = fs.readFileSync(path.resolve(ROOT_DIR, "LICENSE"), "utf8");
const notices = fs.readFileSync(path.resolve(ROOT_DIR, "NOTICES.md"), "utf8");

for (const dir of [ffh.dir, ...platformDirs]) {
  sync.syncFile(path.resolve(dir, "LICENSE"), license);
  sync.syncFile(path.resolve(dir, "NOTICES.md"), notices);
}

sync.logSummary();
sync.throwIfOutOfDate("Shared files are out of date. Run `npm run build` locally and commit the result.");

logOk(`Shared files synced (${elapsed(t0)})`);
