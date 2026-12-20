/**
 * Lint runner — `vp check` (format, lint, types) and clang-format (C++) in parallel.
 *
 *   node scripts/lint.js           check only; non-zero exit on any diff
 *   node scripts/lint.js --write   fix in place
 *
 * clang-format is optional: if it isn't on PATH we log a note and skip the C++
 * pass rather than failing, so contributors without it can still lint JS/TS.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { CPP_EXTS, findClangFormat, isWin, logError, logInfo, logOk, NATIVE_DIR, ROOT_DIR } from "./lib/utils.js";

const write = process.argv.includes("--write");
const VP_BIN = path.resolve(ROOT_DIR, "node_modules/.bin/vp");

/** All first-party C++ sources under src/native (vendored deps live elsewhere). */
function collectCpp(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      collectCpp(p, out);
    } else if (CPP_EXTS.has(path.extname(e.name))) {
      out.push(p);
    }
  }
  return out;
}

/** Run a command to completion, inheriting stdio; resolves with its exit code (never rejects). */
function run(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ROOT_DIR, stdio: "inherit", shell: isWin });
    child.on("exit", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
}

// vp check + clang-format run concurrently; we await both and OR their exit codes.
const tasks = [run(VP_BIN, ["check", ...(write ? ["--fix"] : [])]).then((code) => ({ label: "vp check", code }))];

const clang = findClangFormat();
if (clang) {
  const files = collectCpp(NATIVE_DIR);
  if (files.length > 0) {
    logInfo(`clang-format: ${write ? "formatting" : "checking"} ${files.length} C++ files`);
    const args = write ? ["-i", ...files] : ["--dry-run", "--Werror", ...files];
    tasks.push(run(clang, args).then((code) => ({ label: "clang-format", code })));
  }
} else {
  logInfo("clang-format not found on PATH — skipping C++ formatting");
}

const failed = (await Promise.all(tasks)).filter((r) => r.code !== 0);
if (failed.length > 0) {
  logError(`lint failed: ${failed.map((f) => f.label).join(", ")}; npm run lint:fix formats and fixes what it can`);
  process.exit(1);
}
logOk(write ? "lint:fix complete" : "lint passed");
