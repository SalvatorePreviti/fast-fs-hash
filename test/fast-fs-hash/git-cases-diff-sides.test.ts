import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases, INDEX } from "./_git-cases";

const cases = new GitCases("git-cases-diff-sides");

afterAll(() => cases.clean());

/** git diff --cached of no revision, in raw, numstat or name-status, as GitRepository.diff to the index writes it. */
const cached = async (dir: string, flags: readonly string[]) =>
  (await cases.ask(dir, ["diff", "--cached", ...flags, "--no-abbrev", "-z", "--no-renames"]))?.toString() ?? null;

describe("GitRepository.diff against the index without a revision", () => {
  it("compares the index with nothing where HEAD names a commit git finds nowhere, as git diff --cached does", async () => {
    const dir = cases.repo({ a: "1\n", "s/b": "2\n" });
    writeFileSync(join(dir, ".git/refs/heads/main"), `${"1234567890".repeat(4)}\n`);
    cases.puts(dir, { c: "3\n" });
    cases.git(dir, "add", "c");
    const repository = cases.repository(dir);
    expect(await cached(dir, ["--name-status"])).toBe("A\0a\0A\0c\0A\0s/b\0");
    for (const format of ["raw", "name-status", "numstat"] as const) {
      expect(repository.diffSync({ to: INDEX, format })?.toString(), format).toBe(await cached(dir, [`--${format}`]));
    }
    expect(repository.diffSync({ to: INDEX, mergeBase: true })).toBeNull(); // git 2.56 --merge-base crashes here
    expect(await cases.diff(dir, {})).toBeNull(); // git diff HEAD: a bad revision
    expect(repository.diffSync()).toBeNull();
  });

  it("compares the index with nothing before the first commit, and fails at a merge base", async () => {
    const dir = cases.init();
    cases.puts(dir, { a: "1\n" });
    cases.git(dir, "add", "a");
    const repository = cases.repository(dir);
    const git = await cached(dir, ["--raw"]);
    expect(git).toMatch(/^:000000 100644 0{40} \w{40} A\0a\0$/);
    expect(repository.diffSync({ to: INDEX })?.toString()).toBe(git);
    expect(await cached(dir, ["--raw", "--merge-base"])).toBeNull(); // no HEAD to take a merge base of
    expect(repository.diffSync({ to: INDEX, mergeBase: true })).toBeNull();
  });
});
