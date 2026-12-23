/**
 * The pre-commit hook (.githooks/pre-commit): checks the staged files and writes nothing. vp check and clang-format
 * read a copy of the index under .git, so no unstaged edit is seen; the legal copies must be staged as their root file.
 * A failure stops the commit, naming the tool or the stale copies and the command that fixes them.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  CPP_EXTS,
  findClangFormat,
  getPublishDirs,
  logError,
  logInfo,
  NATIVE_DIR,
  ROOT_DIR,
  VP_ENTRY,
} from "./lib/utils.js";

const VP_EXTS = new Set([
  ".js",
  ".ts",
  ".jsx",
  ".tsx",
  ".json",
  ".jsonc",
  ".css",
  ".md",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
]);
const NATIVE_PREFIX = `${path.relative(ROOT_DIR, NATIVE_DIR).split(path.sep).join("/")}/`;
/** Root files whose copies each publishable package commits (update-versions.js writes them). */
const LEGAL = ["LICENSE", "NOTICES.md"];

/** Runs git in the root; throws on a non-zero exit. */
function git(args, input) {
  const r = spawnSync("git", args, { cwd: ROOT_DIR, input, encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  }
  return r.stdout;
}

/** Fields of a `-z` listing. */
const fields = (out) => out.split("\0").filter(Boolean);

/** The copy of the index the tools read. */
const TREE = path.resolve(ROOT_DIR, git(["rev-parse", "--git-path", "pre-commit-tree"]).trim());

/** Runs a tool to completion in the copy, output inherited, no shell; true on exit 0, false on a spawn error. */
function run(cmd, args) {
  return spawnSync(cmd, args, { cwd: TREE, stdio: "inherit" }).status === 0;
}

// The staged regular files and executables (no links, no submodules): mode, blob, path.
const staged = new Set(fields(git(["diff", "--cached", "--name-only", "-z"])));
const entries = [];
/** Every index entry's blob, by path. */
const index = new Map();
for (const line of fields(git(["ls-files", "-s", "-z"]))) {
  const [mode, blob] = line.split(" ");
  const file = line.slice(line.indexOf("\t") + 1);
  index.set(file, blob);
  if (staged.has(file) && (mode === "100644" || mode === "100755")) {
    entries.push({ mode, blob, file });
  }
}
const vpFiles = entries.filter((e) => VP_EXTS.has(path.extname(e.file))).map((e) => e.file);
const cppFiles = entries
  .filter((e) => e.file.startsWith(NATIVE_PREFIX) && CPP_EXTS.has(path.extname(e.file)))
  .map((e) => e.file);
const clang = cppFiles.length > 0 ? findClangFormat() : null;
if (cppFiles.length > 0 && !clang) {
  logInfo("clang-format not found on PATH — skipping the C++ check");
}

const problems = [];
if (vpFiles.length > 0 || clang) {
  fs.rmSync(TREE, { recursive: true, force: true });
  try {
    git(["checkout-index", "--all", `--prefix=${TREE}${path.sep}`]);
    fs.symlinkSync(path.resolve(ROOT_DIR, "node_modules"), path.join(TREE, "node_modules"), "junction");
    if (
      vpFiles.length > 0 &&
      !run(process.execPath, [VP_ENTRY, "check", "--no-error-on-unmatched-pattern", ...vpFiles])
    ) {
      problems.push("vp check failed on the staged files (its output above names them)");
    }
    if (clang && !run(clang, ["--dry-run", "--Werror", ...cppFiles])) {
      problems.push("clang-format rejects staged C/C++ files (its output above names them)");
    }
  } finally {
    fs.rmSync(TREE, { recursive: true, force: true });
  }
  if (problems.length > 0) {
    problems.push(
      "Run npm run lint:fix, then stage the fixed lines (git add -p for a partly staged file) and commit again.",
    );
  }
}

// When a legal root file or one of its package copies is staged, every copy must be staged as the root's blob.
for (const root of LEGAL) {
  const copies = getPublishDirs().map((dir) => path.relative(ROOT_DIR, path.join(dir, root)).split(path.sep).join("/"));
  if (!staged.has(root) && !copies.some((c) => staged.has(c))) {
    continue;
  }
  const stale = copies.filter((c) => index.get(c) !== index.get(root));
  if (stale.length > 0) {
    problems.push(
      `The staged package copies of ${root} differ from the staged ${root}: ${stale.join(", ")}\n` +
        `  Run node scripts/update-versions.js, then stage them (git add ${stale.join(" ")}).`,
    );
  }
}

if (problems.length > 0) {
  logError(`pre-commit: ${problems.join("\n  ")}`);
  process.exit(1);
}
