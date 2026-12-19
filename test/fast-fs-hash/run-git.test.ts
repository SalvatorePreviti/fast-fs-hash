import { createHash } from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import type { GitRun } from "./_run-git";
import { askGit, askGitSync, runGit } from "./_run-git";

const DIR = import.meta.dirname;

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

  it("gives git all of its input and its end, and an end alone where it has none", async () => {
    const input = Buffer.alloc(3 << 20, "line\n");
    const idOf = (text: Buffer) => createHash("sha1").update(`blob ${text.length}\0`).update(text).digest("hex");
    const hash = ["hash-object", "--no-filters", "--stdin"];
    const env = { ...process.env, GIT_DEFAULT_HASH: "sha1" };

    expect((await ask(hash, { env, input })).out.toString()).toBe(`${idOf(input)}\n`);
    expect((await ask(hash, { env })).out.toString()).toBe(`${idOf(Buffer.alloc(0))}\n`);
  });

  it("tells the exit code, what git printed and what it said", async () => {
    const { code, out, said } = await ask(["rev-parse", "--no-such"], { env: { ...process.env, GIT_DIR: "/gone" } });

    expect([code, out.toString(), said]).toEqual([128, "", "fatal: not a git repository: '/gone'"]);
  });
});

describe("runGit", () => {
  it("throws where git fails, naming it, its folder, its exit code and what it said", () => {
    const env = { ...process.env, GIT_DIR: "/gone" };
    expect(() => runGit(DIR, ["rev-parse", "HEAD"], { env })).toThrow(
      `git rev-parse HEAD in ${DIR}: exit 128: fatal: not a git repository: '/gone'`,
    );
  });
});
