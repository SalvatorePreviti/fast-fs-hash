import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

// scripts/pre-commit.js as git's pre-commit hook in a scratch repository, with a stub vp and clang-format.
const ROOT = path.resolve(import.meta.dirname, "../..");
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };

/** A stub `vp check`: fails on "fixme" or when the checked tree's dep.ts holds "BROKEN"; hangs on "HANG". */
const STUB_VP = `#!/usr/bin/env node
const fs = require("node:fs");
const files = process.argv.slice(2).filter((a) => !a.startsWith("-") && a !== "check");
let ok = !(fs.existsSync("dep.ts") && fs.readFileSync("dep.ts", "utf8").includes("BROKEN"));
for (const f of files) {
  const text = fs.readFileSync(f, "utf8");
  if (text.includes("HANG")) {
    fs.writeFileSync(process.env.STUB_HANG_MARK, "");
    setInterval(() => {}, 1000);
    return;
  }
  ok = ok && !text.includes("fixme");
}
process.exit(ok ? 0 : 1);
`;
/** A stub `clang-format --dry-run --Werror`: fails on "LONGLINE". */
const STUB_CLANG = `#!/usr/bin/env node
const fs = require("node:fs");
const files = process.argv.slice(2).filter((a) => !a.startsWith("-"));
process.exit(files.some((f) => fs.readFileSync(f, "utf8").includes("LONGLINE")) ? 1 : 0);
`;
const COPIES = ["packages/fast-fs-hash/NOTICES.md", "npm/p1/NOTICES.md", "npm/p2/NOTICES.md"];

let repo: string;
let bin: string;

function run(args: string[]) {
  return spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: hookEnv() });
}
function git(...args: string[]): string {
  const r = run(args);
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
  return r.stdout;
}
function hookEnv() {
  return { ...ENV, PATH: `${bin}${path.delimiter}${process.env.PATH}`, STUB_HANG_MARK: path.join(bin, "hang") };
}
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
};
const read = (file: string) => fs.readFileSync(path.join(repo, file), "utf8");
const commitAll = (files: Record<string, string>) => {
  for (const [f, t] of Object.entries(files)) {
    write(f, t);
  }
  git("add", "--", ...Object.keys(files));
  git("commit", "-qm", "base", "--no-verify");
};
/** The index and the bytes of every listed working file. */
const state = (...files: string[]) => ({ index: git("ls-files", "-s"), files: files.map((f) => read(f)) });
const commit = (...args: string[]) => run(["commit", "-m", "row", ...args]);
/** npm's prepare script as copied into dir: node dir/scripts/prepare.js. */
const prepare = (dir: string) =>
  spawnSync(process.execPath, [path.join(dir, "scripts/prepare.js")], { cwd: dir, encoding: "utf8", env: hookEnv() });

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "ffh-pre-commit-"));
  bin = fs.mkdtempSync(path.join(os.tmpdir(), "ffh-pre-commit-bin-"));
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  for (const f of ["scripts/pre-commit.js", "scripts/lib/utils.js", "scripts/prepare.js", ".githooks/pre-commit"]) {
    write(f, fs.readFileSync(path.join(ROOT, f), "utf8"));
  }
  write(".gitignore", "node_modules\n");
  write("node_modules/vite-plus/package.json", '{ "type": "commonjs" }\n');
  write("node_modules/vite-plus/bin/vp", STUB_VP);
  fs.symlinkSync(path.join(ROOT, "node_modules/ansis"), path.join(repo, "node_modules/ansis"), "junction");
  write("NOTICES.md", "old\n");
  for (const c of COPIES) {
    write(c, "old\n");
  }
  fs.writeFileSync(path.join(bin, "clang-format"), STUB_CLANG, { mode: 0o755 });
  fs.chmodSync(path.join(repo, ".githooks/pre-commit"), 0o755);
  git("add", ".");
  git("commit", "-qm", "scripts");
  expect(prepare(repo).status).toBe(0);
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(bin, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("pre-commit", () => {
  it("refuses a partly staged file failing the check, naming vp check, lint:fix and git add -p, touching nothing", () => {
    commitAll({ "a.ts": "keep\n" });
    write("a.ts", "fixme\nkeep\n");
    git("add", "a.ts");
    write("a.ts", "fixme\nkeep\nunstaged\n");
    const before = state("a.ts");
    const r = commit();
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toContain("vp check failed");
    expect(r.stderr + r.stdout).toContain("npm run lint:fix");
    expect(r.stderr + r.stdout).toContain("git add -p");
    expect(state("a.ts")).toEqual(before);
  });

  it("commits a clean partly staged file, its working copy byte for byte", () => {
    commitAll({ "a.ts": "keep\n" });
    write("a.ts", "top\nkeep\n");
    git("add", "a.ts");
    write("a.ts", "top\nkeep\nunstaged\n");
    expect(commit().status).toBe(0);
    expect(git("show", "HEAD:a.ts")).toBe("top\nkeep\n");
    expect(read("a.ts")).toBe("top\nkeep\nunstaged\n");
  });

  it("checks the staged tree: an unstaged edit of another file is not read", () => {
    commitAll({ "dep.ts": "ok\n" });
    write("dep.ts", "BROKEN\n");
    write("a.ts", "x\n");
    git("add", "a.ts");
    expect(commit().status).toBe(0);
    expect(read("dep.ts")).toBe("BROKEN\n");
  });

  it("commits with -o PATH, leaving a clean status", () => {
    commitAll({ "a.ts": "one\n" });
    write("a.ts", "two\n");
    expect(commit("-o", "a.ts").status).toBe(0);
    expect(git("show", "HEAD:a.ts")).toBe("two\n");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("leaves everything as it was when the commit is aborted, and commits on the retry", () => {
    write("a.ts", "x\n");
    git("add", "a.ts");
    const before = state("a.ts");
    expect(run(["commit", "-m", ""]).status).not.toBe(0);
    expect(state("a.ts")).toEqual(before);
    expect(commit().status).toBe(0);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("commits beside an intent-to-add file, which stays intent-to-add", () => {
    write("ita.ts", "fixme\n");
    git("add", "-N", "ita.ts");
    write("a.ts", "x\n");
    git("add", "a.ts");
    expect(commit().status).toBe(0);
    expect(git("ls-tree", "--name-only", "HEAD", "ita.ts")).toBe("");
    expect(git("diff", "--name-only")).toBe("ita.ts\n");
  });

  it("commits the staged submodule commit when the submodule has moved on", () => {
    const sub = path.join(repo, "sub");
    fs.mkdirSync(sub);
    const subGit = (...args: string[]) =>
      spawnSync("git", ["-C", sub, ...args], { encoding: "utf8", env: ENV }).stdout.trim();
    subGit("init", "-q");
    for (const n of ["1", "2"]) {
      fs.writeFileSync(path.join(sub, "f"), n);
      subGit("add", "f");
      subGit("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", n);
    }
    const first = subGit("rev-parse", "HEAD~1");
    git("update-index", "--add", "--cacheinfo", `160000,${first},sub`);
    write("a.ts", "x\n");
    git("add", "a.ts");
    expect(commit().status).toBe(0);
    expect(git("ls-tree", "HEAD", "sub").split(/\s/)[2]).toBe(first);
  });

  it("refuses a staged native source clang-format rejects, touching nothing", () => {
    const h = "packages/fast-fs-hash/src/native/x.h";
    write(h, "LONGLINE\n");
    git("add", h);
    const before = state(h);
    const r = commit();
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toContain("clang-format rejects");
    expect(state(h)).toEqual(before);
  });

  it("refuses a staged NOTICES.md failing the check, its copies untouched", () => {
    write("NOTICES.md", "fixme\n");
    git("add", "NOTICES.md");
    const before = state("NOTICES.md", ...COPIES);
    expect(commit().status).not.toBe(0);
    expect(state("NOTICES.md", ...COPIES)).toEqual(before);
  });

  it("refuses a staged NOTICES.md whose package copies are stale, naming build-readme, touching nothing", () => {
    write("NOTICES.md", "new\n");
    git("add", "NOTICES.md");
    const before = state("NOTICES.md", ...COPIES);
    const r = commit();
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toContain("node scripts/build-readme.js");
    expect(r.stderr + r.stdout).toContain(COPIES[1]);
    expect(state("NOTICES.md", ...COPIES)).toEqual(before);
  });

  it("refuses a staged copy that differs from the staged NOTICES.md", () => {
    write(COPIES[0], "edited\n");
    git("add", COPIES[0]);
    expect(commit().status).not.toBe(0);
  });

  it("commits a staged NOTICES.md with its fresh copies", () => {
    for (const f of ["NOTICES.md", ...COPIES]) {
      write(f, "new\n");
    }
    git("add", "NOTICES.md", ...COPIES);
    expect(commit().status).toBe(0);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("refuses -o NOTICES.md without its copies, and commits -o with them, leaving a clean status", () => {
    for (const f of ["NOTICES.md", ...COPIES]) {
      write(f, "new\n");
    }
    expect(commit("-o", "NOTICES.md").status).not.toBe(0);
    expect(commit("-o", "NOTICES.md", ...COPIES).status).toBe(0);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("leaves the working copy and the index untouched when killed mid-run", async () => {
    commitAll({ "a.ts": "keep\n", "other.txt": "one\n" });
    write("a.ts", "HANG\nkeep\n");
    git("add", "a.ts");
    write("a.ts", "HANG\nkeep\nunstaged\n");
    write("other.txt", "two\n");
    const before = state("a.ts", "other.txt");
    const child = spawn(process.execPath, ["scripts/pre-commit.js"], { cwd: repo, env: hookEnv(), stdio: "ignore" });
    const mark = path.join(bin, "hang");
    while (!fs.existsSync(mark)) {
      // real wait: the stub, another process, shows it is running only by this file
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const exited = new Promise((resolve) => child.on("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    spawnSync("pkill", ["-KILL", "-f", path.join(repo, "node_modules/vite-plus/bin/vp")]);
    expect(state("a.ts", "other.txt")).toEqual(before);
  });
});

describe.skipIf(process.platform === "win32")("prepare", () => {
  it("sets core.hooksPath to the relative .githooks, so each worktree runs its own hook", () => {
    expect(git("config", "core.hooksPath")).toBe(".githooks\n");
    const wt = `${repo}-wt`;
    git("worktree", "add", "-q", wt);
    try {
      fs.writeFileSync(path.join(wt, ".githooks/pre-commit"), "#!/bin/sh\nexit 1\n");
      fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
      expect(spawnSync("git", ["-C", wt, "add", "b.txt"], { env: hookEnv() }).status).toBe(0);
      expect(spawnSync("git", ["-C", wt, "commit", "-qm", "wt"], { env: hookEnv() }).status).not.toBe(0);
      write("b.txt", "b\n");
      git("add", "b.txt");
      expect(commit().status).toBe(0);
    } finally {
      fs.rmSync(wt, { recursive: true, force: true });
    }
  });

  it("leaves the repository's config alone in a folder below its top", () => {
    git("config", "--unset", "core.hooksPath");
    write("sub/scripts/prepare.js", read("scripts/prepare.js"));
    expect(prepare(path.join(repo, "sub")).status).toBe(0);
    expect(run(["config", "core.hooksPath"]).stdout).toBe("");
  });

  it("does nothing and succeeds outside a git repository", () => {
    const dir = path.join(bin, "pkg");
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.copyFileSync(path.join(repo, "scripts/prepare.js"), path.join(dir, "scripts/prepare.js"));
    const r = spawnSync(process.execPath, [path.join(dir, "scripts/prepare.js")], {
      cwd: dir,
      encoding: "utf8",
      env: { ...hookEnv(), GIT_CEILING_DIRECTORIES: bin },
    });
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(dir, ".git"))).toBe(false);
  });
});
