/**
 * Typechecks every project in the workspace, in parallel.
 *
 * One tsc per project rather than one over the union: their compiler options
 * differ (see tsconfig.base.json).
 *
 *   node scripts/typecheck.js          all projects
 *   node scripts/typecheck.js --dist   fast-fs-hash's built declarations, as a consumer reads them
 */

import { spawn } from "node:child_process";
import path from "node:path";

import { elapsed, logError, logOk, logTitle, ROOT_DIR } from "./lib/utils.js";

const isWin = process.platform === "win32";
const TSC = path.resolve(ROOT_DIR, "node_modules/.bin/tsc");

const PROJECTS = [
  { name: "fast-fs-hash", project: "packages/fast-fs-hash/tsconfig.json" },
  { name: "test", project: "test/tsconfig.json" },
  { name: "root configs", project: "tsconfig.json" },
];

const DIST_PROJECT = {
  name: "fast-fs-hash (built declarations)",
  project: "packages/fast-fs-hash/tsconfig.dist-check.json",
};

function run({ name, project }) {
  return new Promise((resolve) => {
    const child = spawn(TSC, ["-p", project, "--noEmit", "--pretty"], {
      cwd: ROOT_DIR,
      stdio: ["ignore", "pipe", "pipe"],
      shell: isWin,
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (err) => resolve({ name, code: 1, out: err.message }));
    child.on("exit", (code) => resolve({ name, code: code ?? 1, out }));
  });
}

const t0 = performance.now();
logTitle("Typechecking...");

const targets = process.argv.includes("--dist") ? [DIST_PROJECT] : PROJECTS;
const results = await Promise.all(targets.map(run));

const failed = results.filter((r) => r.code !== 0);
for (const r of results) {
  if (r.code === 0) {
    logOk(r.name);
  } else {
    logError(r.name);
    console.error(r.out.trimEnd());
  }
}

if (failed.length > 0) {
  logError(`typecheck failed: ${failed.map((f) => f.name).join(", ")}`);
  process.exit(1);
}
logOk(`typecheck passed (${elapsed(t0)})`);
