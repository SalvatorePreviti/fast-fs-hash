import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { chooseGit } from "./_chosen-git";
import type { GitRun } from "./_run-git";
import { askGit, askGitSync, GIT, GitKilled, readGit, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const DIR = import.meta.dirname;
const isWindows = process.platform === "win32";

describe.each([
  ["askGitSync", async (args: readonly string[], run?: GitRun) => askGitSync(DIR, args, run)],
  ["askGit", (args: readonly string[], run?: GitRun) => askGit(DIR, args, run)],
])("%s", (_, ask) => {
  it("stops a git that waits at its limit, and names it and its folder", async () => {
    const waits = ["-c", "alias.wait=!sleep 5", "wait"];
    const started = performance.now();

    await expect(ask(waits, { limit: 200 })).rejects.toThrow(
      `git -c alias.wait=!sleep 5 wait in ${DIR}: no end in 200 ms`,
    );
    expect(performance.now() - started).toBeLessThan(4000); // what git started may outlive it
  });

  it.skipIf(isWindows)("leaves no git it stopped at its limit", async () => {
    const mark = `test.mark=${randomUUID()}`;
    const marked = () => spawnSync("pgrep", ["-f", mark]).status;

    await expect(ask(["-c", mark, "-c", "alias.wait=!sleep 5", "wait"], { limit: 200 })).rejects.toThrow("no end");
    await expect.poll(marked, { timeout: 2000 }).toBe(1); // none found
  });

  it.skipIf(isWindows)("throws for a git a signal ended, and names the signal", async () => {
    const dies = ask(["-c", "alias.die=!kill -9 $PPID", "die"]);

    await expect(dies).rejects.toThrow(`git -c alias.die=!kill -9 $PPID die in ${DIR}: ended by SIGKILL`);
    await expect(dies).rejects.toThrow(GitKilled);
  });

  it.skipIf(isWindows)("gives git its input as a file, never a pipe", async () => {
    const kind = await ask(["-c", "alias.filed=!test -f /dev/stdin", "filed"], { input: "x" });

    expect(kind.code).toBe(0);
  });

  it("gives git all of its input and its end, and an end alone where it has none", async () => {
    const input = Buffer.alloc(3 << 20, "line\n");
    const idOf = (text: Buffer) => createHash("sha1").update(`blob ${text.length}\0`).update(text).digest("hex");
    const hash = ["hash-object", "--no-filters", "--stdin"];
    const env = { ...process.env, GIT_DEFAULT_HASH: "sha1" };

    expect((await ask(hash, { env, input })).out.toString()).toBe(`${idOf(input)}\n`);
    expect((await ask(hash, { env })).out.toString()).toBe(`${idOf(Buffer.alloc(0))}\n`);
  });

  it("tells the exit code, what git printed and what it said", async () => {
    const env = { ...process.env, GIT_DIR: "/gone", LC_ALL: "de_DE.UTF-8" };
    const { code, out, said } = await ask(["rev-parse", "--no-such"], { env });

    expect([code, out.toString(), said]).toEqual([128, "", "fatal: not a git repository: '/gone'"]);
  });
});

it("gives git an author and a committer where neither the machine nor the caller names one", () => {
  const nobody = { PATH: process.env["PATH"], GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const names = (env: GitRun["env"]) =>
    ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"].map((name) =>
      askGitSync(DIR, ["-c", "user.useConfigOnly=true", "var", name], { env })
        .out.toString()
        .replace(/ \d+ .*\n/, ""),
    );
  expect(names(nobody)).toEqual(["a <a@b.c>", "a <a@b.c>"]);
  expect(names({ ...nobody, GIT_AUTHOR_NAME: "b" })).toEqual(["b <a@b.c>", "a <a@b.c>"]);
});

it("throws for no folder, which would be the checkout", async () => {
  expect(() => askGitSync("", ["--version"])).toThrow("no folder");
  await expect(askGit("", ["--version"])).rejects.toThrow("no folder");
});

describe.each([
  ["readGit", readGit],
  ["runGit", runGit],
])("%s", (_, run) => {
  it("throws where git fails, naming it, its folder, its exit code and what it said", () => {
    const env = { ...process.env, GIT_DIR: "/gone" };
    expect(() => run(DIR, ["rev-parse", "HEAD"], { env })).toThrow(
      `rev-parse HEAD in ${DIR}: exit 128: fatal: not a git repository: '/gone'`,
    );
  });
});

describe.skipIf(isWindows)("chooseGit", () => {
  const root = tmpRoot("chosen-git");
  const program = (name: string) => {
    const [folder, path] = [join(root, name), join(root, name, "git")];
    mkdirSync(folder, { recursive: true });
    writeFileSync(path, `#!/bin/sh\necho "${name} $GIT_EXEC_PATH"\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const says = (env: NodeJS.ProcessEnv) => askGitSync(DIR, ["version"], { env }).out.toString();
  let env: NodeJS.ProcessEnv;

  beforeAll(() => {
    program("one");
    env = { PATH: `${join(root, "one")}:/usr/bin:/bin`, GIT_EXEC_PATH: "/helpers" };
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("puts the git FFH_GIT names before PATH's, without the helpers of another, and else changes nothing", () => {
    const envs: NodeJS.ProcessEnv[] = [{ ...env }, { ...env, FFH_GIT: "" }, { ...env, FFH_GIT: program("two") }];
    envs.forEach(chooseGit);

    expect(envs.map(says)).toEqual(["one /helpers\n", "one /helpers\n", "two \n"]);
    const path = env["PATH"];
    expect(envs.map((each) => each["PATH"])).toEqual([path, path, `${join(root, "two")}:${path}`]);
  });

  it("throws where FFH_GIT names no program called git", () => {
    mkdirSync(join(root, "folder/git"), { recursive: true });
    mkdirSync(join(root, "plain"));
    writeFileSync(join(root, "plain/git"), "");
    for (const name of ["gone/git", "folder/git", "plain/git"]) {
      const path = join(root, name);
      expect(() => chooseGit({ ...env, FFH_GIT: path }), name).toThrow(`FFH_GIT names no program called git: ${path}`);
    }
    expect(() => chooseGit({ ...env, FFH_GIT: "/bin/sh" })).toThrow("no program called git: /bin/sh");
  });

  it.runIf(process.env["FFH_GIT"])("is what this run's git was chosen by", () => {
    expect(GIT).toBe(resolve(process.env["FFH_GIT"]!));
  });
});
