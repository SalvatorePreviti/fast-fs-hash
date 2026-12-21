import { spawnSync } from "node:child_process";
import path from "node:path";

// npm "prepare": at the top of a git work tree, points git at the committed .githooks (relative: each worktree runs its
// own); elsewhere (a tarball, a Docker copy, CI without .git, a folder inside another repository) does nothing.

const ROOT = path.resolve(import.meta.dirname, "..");
const prefix = spawnSync("git", ["rev-parse", "--show-prefix"], { cwd: ROOT, encoding: "utf8" });
if (prefix.status === 0 && prefix.stdout.trim() === "") {
  const r = spawnSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: ROOT, stdio: "inherit" });
  process.exitCode = r.status ?? 1;
}
