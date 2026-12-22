import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import type { GitRun } from "./_run-git";
import { askGit, askGitSync, GitKilled, readGit, runGit } from "./_run-git";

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
