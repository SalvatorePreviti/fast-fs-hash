/**
 * The pre-commit job (lefthook.yml): fixes and checks the staged tree with unstaged changes set aside,
 * and stages its fixes. A partly staged file gets them in the index only and its working copy back
 * byte for byte, as lefthook's line-number restore onto a fixed file misplaced hunks.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";

import { CPP_EXTS, findClangFormat, isWin, logError, logInfo, NATIVE_DIR, ROOT_DIR } from "./lib/utils.js";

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
/** Where the set-aside changes live while the tools run: a ref, so a killed run loses nothing. */
const BACKUP_REF = "refs/worktree/pre-commit-backup";

/** Runs git in the root with literal pathspecs; throws on a non-zero exit unless `allowFail`. */
function git(args, { input, allowFail = false } = {}) {
  const r = spawnSync("git", args, {
    cwd: ROOT_DIR,
    input,
    encoding: "utf8",
    env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
  });
  if (r.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  }
  return r.status === 0 ? r.stdout : null;
}

/** Paths of a `-z` listing. */
const paths = (out) => (out ? out.split("\0").filter(Boolean) : []);

/** git with the paths on stdin, NUL-separated: no command-line length limit. */
const gitPaths = (args, list) =>
  list.length > 0 && git([...args, "--pathspec-from-file=-", "--pathspec-file-nul"], { input: list.join("\0") });

/** Runs a tool to completion, output inherited; resolves true on exit 0. */
function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT_DIR, stdio: "inherit", shell: isWin });
  return r.status === 0;
}

/**
 * The staged files whose unstaged hunks lefthook hid before this job: lefthook keeps them in a
 * "lefthook auto backup" stash entry whose index is the current one, and restores them after.
 */
function hiddenByLefthook(indexTree) {
  const top = git(["log", "-g", "-1", "--format=%gs%x00%H", "refs/stash"], { allowFail: true });
  const [subject, commit] = (top ?? "").trim().split("\0");
  if (subject !== "lefthook auto backup" || git(["rev-parse", `${commit}^2^{tree}`]).trim() !== indexTree) {
    return [];
  }
  return paths(git(["diff", "--name-only", "-z", `${commit}^2`, commit]));
}

if (git(["rev-parse", "-q", "--verify", BACKUP_REF], { allowFail: true })) {
  logError(
    `A killed pre-commit left your unstaged changes in ${BACKUP_REF}. Restore them with\n` +
      `  git restore --source=${BACKUP_REF} --worktree -- . && git update-ref -d ${BACKUP_REF}`,
  );
  process.exit(1);
}

// A Ctrl-C stops the tools, and this process lives on to give the working copy back.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {});
}

const staged = paths(git(["diff", "--cached", "--name-only", "-z", "--diff-filter=d"]));
const stagedSet = new Set(staged);
const unstaged = paths(git(["diff", "--name-only", "-z"]));
const indexTree = git(["write-tree"]).trim();
const partlyStaged = [...new Set([...unstaged.filter((f) => stagedSet.has(f)), ...hiddenByLefthook(indexTree)])];

const backup = unstaged.length > 0 ? git(["stash", "create"]).trim() : "";
if (backup) {
  git(["update-ref", BACKUP_REF, backup]);
  gitPaths(["restore", "--worktree"], unstaged);
}

let ok = false;
try {
  const vpFiles = staged.filter((f) => VP_EXTS.has(path.extname(f)));
  const cppFiles = staged.filter((f) => f.startsWith(NATIVE_PREFIX) && CPP_EXTS.has(path.extname(f)));
  ok =
    vpFiles.length === 0 ||
    run(path.resolve(ROOT_DIR, "node_modules/.bin/vp"), [
      "check",
      "--fix",
      "--no-error-on-unmatched-pattern",
      ...vpFiles,
    ]);
  if (cppFiles.length > 0) {
    const clang = findClangFormat();
    if (clang) {
      ok = run(clang, ["-i", ...cppFiles]) && ok;
    } else {
      logInfo("clang-format not found on PATH — skipping C++ formatting");
    }
  }
  if (ok) {
    gitPaths(["add"], staged);
  }
} finally {
  // Back to what lefthook set aside, which it restores itself; then to what this job set aside.
  gitPaths(
    ["restore", `--source=${indexTree}`, "--worktree"],
    partlyStaged.filter((f) => !unstaged.includes(f)),
  );
  if (backup) {
    gitPaths(["restore", `--source=${backup}`, "--worktree"], unstaged);
    git(["update-ref", "-d", BACKUP_REF]);
  }
}
process.exit(ok ? 0 : 1);
