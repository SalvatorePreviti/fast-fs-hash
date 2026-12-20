import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

// scripts/pre-commit.js run in a scratch repository, with a stub vp and clang-format.
const ROOT = path.resolve(import.meta.dirname, "../..");
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };

/** A stub vp: fails on "ERROR" or when the checked tree's dep.ts holds "BROKEN"; hangs on "HANG"; "fixme": 2 lines. */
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
  ok = ok && !text.includes("ERROR");
  fs.writeFileSync(f, text.replaceAll("fixme", "fixed\\nfixed"));
}
process.exit(ok ? 0 : 1);
`;
const STUB_CLANG = `#!/usr/bin/env node
const fs = require("node:fs");
for (const f of process.argv.slice(2).filter((a) => a !== "-i")) {
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replaceAll("LONGLINE", "short"));
}
`;

let repo: string;
let bin: string;

function git(...args: string[]): string {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: ENV });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
  return r.stdout;
}

const hookEnv = () => ({
  ...ENV,
  PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  STUB_HANG_MARK: path.join(bin, "hang"),
});
const preCommit = (...args: string[]) =>
  spawnSync(process.execPath, ["scripts/pre-commit.js", ...args], { cwd: repo, encoding: "utf8", env: hookEnv() });
const write = (file: string, text: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
};
const read = (file: string) => fs.readFileSync(path.join(repo, file), "utf8");
const staged = (file: string) => git("show", `:${file}`);
const commitAll = (files: Record<string, string>) => {
  for (const [f, t] of Object.entries(files)) {
    write(f, t);
  }
  git("add", "--", ...Object.keys(files));
  git("commit", "-qm", "base");
};
/** The commit the hook guards, then its post-commit pass. */
const commit = () => {
  git("commit", "-qm", "row", "--no-verify");
  return preCommit("--post-commit");
};

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "ffh-pre-commit-"));
  bin = fs.mkdtempSync(path.join(os.tmpdir(), "ffh-pre-commit-bin-"));
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  for (const f of ["scripts/pre-commit.js", "scripts/lib/utils.js"]) {
    write(f, fs.readFileSync(path.join(ROOT, f)));
  }
  write(".gitignore", "node_modules\n");
  write("node_modules/vite-plus/package.json", '{ "type": "commonjs" }\n');
  write("node_modules/vite-plus/bin/vp", STUB_VP);
  fs.symlinkSync(path.join(ROOT, "node_modules/ansis"), path.join(repo, "node_modules/ansis"), "junction");
  fs.writeFileSync(path.join(bin, "clang-format"), STUB_CLANG, { mode: 0o755 });
  git("add", ".");
  git("commit", "-qm", "scripts");
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(bin, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("pre-commit", () => {
  it("fixes a partly staged file in the index only, its working copy byte for byte", () => {
    commitAll({ "a.ts": "keep\n" });
    write("a.ts", "fixme\nkeep\n");
    git("add", "a.ts");
    write("a.ts", "fixme\nkeep\nunstaged\n");
    expect(preCommit().status).toBe(0);
    expect(staged("a.ts")).toBe("fixed\nfixed\nkeep\n");
    expect(read("a.ts")).toBe("fixme\nkeep\nunstaged\n");
    expect(commit().status).toBe(0);
    expect(read("a.ts")).toBe("fixme\nkeep\nunstaged\n");
  });

  it("gives a fully staged file its fixes in the working copy after the commit, never before", () => {
    write("a.ts", "fixme\n");
    git("add", "a.ts");
    expect(preCommit().status).toBe(0);
    expect(read("a.ts")).toBe("fixme\n");
    expect(commit().status).toBe(0);
    expect(read("a.ts")).toBe("fixed\nfixed\n");
    expect(git("status", "--porcelain")).toBe("");
  });

  it("checks the staged tree: an unstaged edit of another file is not read", () => {
    commitAll({ "dep.ts": "ok\n" });
    write("dep.ts", "BROKEN\n");
    write("a.ts", "x\n");
    git("add", "a.ts");
    expect(preCommit().status).toBe(0);
    expect(read("dep.ts")).toBe("BROKEN\n");
  });

  it("stages nothing and writes nothing when the check fails", () => {
    commitAll({ "a.ts": "keep\n" });
    write("a.ts", "ERROR fixme\n");
    git("add", "a.ts");
    write("a.ts", "ERROR fixme\nunstaged\n");
    expect(preCommit().status).toBe(1);
    expect(staged("a.ts")).toBe("ERROR fixme\n");
    expect(read("a.ts")).toBe("ERROR fixme\nunstaged\n");
    expect(commit().status).toBe(0);
    expect(read("a.ts")).toBe("ERROR fixme\nunstaged\n");
  });

  it("leaves an intent-to-add file alone and still commits", () => {
    write("ita.ts", "fixme\n");
    git("add", "-N", "ita.ts");
    write("a.ts", "fixme\n");
    git("add", "a.ts");
    expect(preCommit().status).toBe(0);
    expect(staged("a.ts")).toBe("fixed\nfixed\n");
    expect(read("ita.ts")).toBe("fixme\n");
    expect(git("diff", "--cached", "--name-only")).toBe("a.ts\n");
    expect(git("diff", "--name-only", "--", "ita.ts")).toBe("ita.ts\n");
  });

  it("keeps a staged submodule commit when the submodule has moved on", () => {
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
    write("a.ts", "fixme\n");
    git("add", "a.ts");
    expect(preCommit().status).toBe(0);
    expect(git("ls-files", "-s", "sub").split(" ")[1]).toBe(first);
  });

  it("fixes a renamed file under its new name", () => {
    commitAll({ "old.ts": "keep\n" });
    git("mv", "old.ts", "new.ts");
    write("new.ts", "fixme\nkeep\n");
    git("add", "new.ts");
    expect(preCommit().status).toBe(0);
    expect(staged("new.ts")).toBe("fixed\nfixed\nkeep\n");
    expect(git("ls-files", "old.ts")).toBe("");
  });

  it("leaves staged and unstaged binary files byte for byte", () => {
    const bytes = Buffer.from([0, 1, 2, 255, 0, 10, 13, 10]);
    commitAll({ "b.bin": "base" });
    write("img.bin", bytes);
    write("a.ts", "fixme\n");
    git("add", "img.bin", "a.ts");
    write("b.bin", Buffer.concat([bytes, bytes]));
    expect(preCommit().status).toBe(0);
    const blob = spawnSync("git", ["-C", repo, "cat-file", "blob", ":img.bin"], { env: ENV }).stdout;
    expect(blob.equals(bytes)).toBe(true);
    expect(fs.readFileSync(path.join(repo, "img.bin")).equals(bytes)).toBe(true);
    expect(fs.readFileSync(path.join(repo, "b.bin")).equals(Buffer.concat([bytes, bytes]))).toBe(true);
  });

  it("formats staged native sources with clang-format into the index", () => {
    const h = "packages/fast-fs-hash/src/native/x.h";
    write(h, "LONGLINE\n");
    git("add", h);
    expect(preCommit().status).toBe(0);
    expect(staged(h)).toBe("short\n");
  });

  it("leaves the working copy and the index untouched when killed mid-run", async () => {
    commitAll({ "a.ts": "keep\n", "other.txt": "one\n" });
    write("a.ts", "HANG\nkeep\n");
    git("add", "a.ts");
    write("a.ts", "HANG\nkeep\nunstaged\n");
    write("other.txt", "two\n");
    const index = git("ls-files", "-s");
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
    expect(read("a.ts")).toBe("HANG\nkeep\nunstaged\n");
    expect(read("other.txt")).toBe("two\n");
    expect(git("ls-files", "-s")).toBe(index);
  });
});
