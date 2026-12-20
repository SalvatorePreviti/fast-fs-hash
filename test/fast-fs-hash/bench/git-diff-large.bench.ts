/**
 * Benchmark: GitRepository.diff counting objects past core.bigFileThreshold against git diff --numstat.
 *
 * Two commits of two blobs of 513 MiB each, all changed: git takes each for binary by its size and reads none. A
 * reader that inflates them to count lines is many times slower here (once 50×), long before any fixed row notices.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitRepository } from "fast-fs-hash";
import { describe, test } from "vite-plus/test";

import { zeroBlob } from "../_sparse-file";
import { getBenchOptions } from "./_bench-options";

const ROOT = join(tmpdir(), `fast-fs-hash-git-diff-large-bench-${process.pid}`);
const ENV = { PATH: process.env.PATH ?? "", HOME: ROOT, GIT_CONFIG_NOSYSTEM: "1" };
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: ROOT, env: ENV, stdio: ["ignore", "pipe", "pipe"] });

describe("GitRepository.diff past core.bigFileThreshold", () => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  git("init", "-q");
  for (const head of ["1\n", "2\n"]) {
    for (const name of ["a", "b"]) {
      git("update-index", "--add", "--cacheinfo", `100644,${zeroBlob(ROOT, `${name}${head}`, 513)},${name}`);
    }
    git("-c", "user.name=a", "-c", "user.email=a@b.c", "commit", "-q", "-m", head);
  }
  const repository = new GitRepository({ root: ROOT, env: ENV });

  test("numstat between two commits of blobs over 512 MiB", async ({ bench }) => {
    await bench.compare(
      bench("GitRepository.diffSync", () =>
        void repository.diffSync({ from: "HEAD~1", to: "HEAD", format: "numstat" })),
      bench("git diff --numstat", () => void git("diff", "--numstat", "-z", "HEAD~1", "HEAD")),
      getBenchOptions(),
    );
  });
});
