/**
 * The pre-commit hook (lefthook.yml): checks the staged files, never fixing them. vp check and clang-format
 * read a copy of the index under .git, so no unstaged edit is seen; a failure stops the commit, naming the files and
 * `npm run lint:fix`. The hook writes neither the index nor the working copy, but for the generated legal copies.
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
/** Root files whose copies each publishable package commits (build-readme.js writes them outside the hook). */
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
const staged = new Set(fields(git(["diff", "--cached", "--name-only", "-z", "--diff-filter=d"])));
const entries = [];
for (const line of fields(git(["ls-files", "-s", "-z"]))) {
  const [mode, blob] = line.split(" ");
  const file = line.slice(line.indexOf("\t") + 1);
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

if (vpFiles.length > 0 || clang) {
  const failed = [];
  fs.rmSync(TREE, { recursive: true, force: true });
  try {
    git(["checkout-index", "--all", `--prefix=${TREE}${path.sep}`]);
    fs.symlinkSync(path.resolve(ROOT_DIR, "node_modules"), path.join(TREE, "node_modules"), "junction");
    if (
      vpFiles.length > 0 &&
      !run(process.execPath, [VP_ENTRY, "check", "--no-error-on-unmatched-pattern", ...vpFiles])
    ) {
      failed.push(...vpFiles);
    }
    if (clang && !run(clang, ["--dry-run", "--Werror", ...cppFiles])) {
      failed.push(...cppFiles);
    }
  } finally {
    fs.rmSync(TREE, { recursive: true, force: true });
  }
  if (failed.length > 0) {
    logError(
      `pre-commit: the staged files fail the check: ${failed.join(", ")}\n` +
        "  Run npm run lint:fix (it formats and fixes what it can), stage the result and commit again.",
    );
    process.exit(1);
  }
}

// Each package's legal copy is the staged root file: staged from its blob, and checked out to match.
const copies = [];
for (const e of entries.filter((x) => LEGAL.includes(x.file))) {
  for (const dir of getPublishDirs()) {
    copies.push({ ...e, file: path.relative(ROOT_DIR, path.join(dir, e.file)).split(path.sep).join("/") });
  }
}
if (copies.length > 0) {
  git(["update-index", "--add", "-z", "--index-info"], copies.map((c) => `${c.mode} ${c.blob}\t${c.file}\0`).join(""));
  git(["checkout-index", "-f", "-z", "--stdin"], copies.map((c) => c.file).join("\0"));
}
