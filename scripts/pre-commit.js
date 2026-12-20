/**
 * The commit hooks (lefthook.yml). pre-commit checks and fixes the staged files in a copy of the index under
 * .git, and writes the fixes into the index only: it never writes the working copy. --post-commit then gives
 * the fixes to the working copy of each file the user had fully staged (still its pre-fix staged content).
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { CPP_EXTS, findClangFormat, logInfo, NATIVE_DIR, ROOT_DIR, VP_ENTRY } from "./lib/utils.js";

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

/** A path inside the git directory, absolute. */
const gitPath = (name) => path.resolve(ROOT_DIR, git(["rev-parse", "--git-path", name]).trim());

/** The copy of the index the tools work in, and the fixes pre-commit staged: `path NUL pre-fix blob NUL fixed blob`. */
const TREE = gitPath("pre-commit-tree");
const FIXED = gitPath("pre-commit-fixed");

/** Runs a tool to completion in the copy, output inherited, no shell; true on exit 0, false on a spawn error. */
function run(cmd, args) {
  return spawnSync(cmd, args, { cwd: TREE, stdio: "inherit" }).status === 0;
}

function preCommit() {
  // The staged regular files and executables (no links, no submodules) the tools read: mode, blob, path.
  const staged = new Set(fields(git(["diff", "--cached", "--name-only", "-z", "--diff-filter=d"])));
  const entries = [];
  for (const line of fields(git(["ls-files", "-s", "-z"]))) {
    const [mode, blob] = line.split(" ");
    const file = line.slice(line.indexOf("\t") + 1);
    if (staged.has(file) && (mode === "100644" || mode === "100755")) {
      entries.push({ mode, blob, file });
    }
  }
  const vpFiles = entries.filter((e) => VP_EXTS.has(path.extname(e.file)));
  const cppFiles = entries.filter((e) => e.file.startsWith(NATIVE_PREFIX) && CPP_EXTS.has(path.extname(e.file)));
  const clang = cppFiles.length > 0 ? findClangFormat() : null;
  if (cppFiles.length > 0 && !clang) {
    logInfo("clang-format not found on PATH — skipping C++ formatting");
  }
  if (vpFiles.length === 0 && !clang) {
    return true;
  }

  fs.rmSync(TREE, { recursive: true, force: true });
  fs.rmSync(FIXED, { force: true });
  try {
    git(["checkout-index", "--all", `--prefix=${TREE}${path.sep}`]);
    fs.symlinkSync(path.resolve(ROOT_DIR, "node_modules"), path.join(TREE, "node_modules"), "junction");
    const checked = [...vpFiles, ...(clang ? cppFiles : [])];
    // The bytes as checked out, then as the tools left them: a file whose bytes moved is fixed.
    const rawHashes = () =>
      git(
        ["hash-object", "--no-filters", "--stdin-paths"],
        checked.map((e) => path.join(TREE, e.file)).join("\n"),
      ).split("\n");
    const before = rawHashes();
    let ok =
      vpFiles.length === 0 ||
      run(process.execPath, [
        VP_ENTRY,
        "check",
        "--fix",
        "--no-error-on-unmatched-pattern",
        ...vpFiles.map((e) => e.file),
      ]);
    if (clang) {
      ok = run(clang, ["-i", ...cppFiles.map((e) => e.file)]) && ok;
    }
    if (!ok) {
      return false;
    }
    const fixed = [];
    for (const [i, hash] of rawHashes().entries()) {
      if (hash !== before[i]) {
        const e = checked[i];
        fixed.push({ ...e, fixed: git(["hash-object", "-w", `--path=${e.file}`, path.join(TREE, e.file)]).trim() });
      }
    }
    if (fixed.length > 0) {
      git(["update-index", "-z", "--index-info"], fixed.map((e) => `${e.mode} ${e.fixed}\t${e.file}\0`).join(""));
      fs.writeFileSync(FIXED, fixed.map((e) => `${e.file}\0${e.blob}\0${e.fixed}\0`).join(""));
    }
    return true;
  } finally {
    fs.rmSync(TREE, { recursive: true, force: true });
  }
}

function postCommit() {
  let record;
  try {
    record = fields(fs.readFileSync(FIXED, "utf8"));
  } catch {
    return;
  }
  fs.rmSync(FIXED, { force: true });
  const index = new Map(
    fields(git(["ls-files", "-s", "-z"])).map((l) => [l.slice(l.indexOf("\t") + 1), l.split(" ")[1]]),
  );
  const candidates = [];
  for (let i = 0; i + 2 < record.length; i += 3) {
    const [file, pre, fixed] = record.slice(i, i + 3);
    if (index.get(file) === fixed && fs.existsSync(path.join(ROOT_DIR, file))) {
      candidates.push({ file, pre });
    }
  }
  if (candidates.length === 0) {
    return;
  }
  const now = git(["hash-object", "--stdin-paths"], candidates.map((c) => c.file).join("\n")).split("\n");
  const fully = candidates.filter((c, i) => now[i] === c.pre).map((c) => c.file);
  if (fully.length > 0) {
    git(["checkout-index", "-f", "-z", "--stdin"], fully.join("\0"));
  }
}

if (process.argv.includes("--post-commit")) {
  postCommit();
} else if (!preCommit()) {
  process.exit(1);
}
