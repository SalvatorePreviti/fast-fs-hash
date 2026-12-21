import { spawnSync } from "node:child_process";
import path from "node:path";

// npm "prepare": at the top of a git work tree with no hooks path set, points git at the committed .githooks (relative:
// each worktree runs its own). Never fails an install; elsewhere (a tarball, Docker, CI without .git) does nothing.

const HOOKS = ".githooks";
const ROOT = path.resolve(import.meta.dirname, "..");
const git = (...args) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
const USE = `to run the repository's pre-commit hook: git config core.hooksPath ${HOOKS}`;

const prefix = git("rev-parse", "--show-prefix");
if (prefix.status === 0 && prefix.stdout.trim() === "") {
  const current = git("config", "--get", "core.hooksPath").stdout.trim();
  if (current === "") {
    if (git("config", "core.hooksPath", HOOKS).status !== 0) {
      console.warn(`prepare: could not set core.hooksPath; ${USE}`);
    }
  } else if (current !== HOOKS) {
    console.warn(`prepare: core.hooksPath is ${current}, left as is; ${USE}`);
  }
}
