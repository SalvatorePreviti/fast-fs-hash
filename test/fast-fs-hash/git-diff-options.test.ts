/** The options of diff() and diffRecords() that name git's own words, against git's command with each. */

import { rmSync } from "node:fs";

import type { GitDiffOptions } from "fast-fs-hash";
import { afterAll, expect, it } from "vite-plus/test";

import { diffArgs, GitCases, INDEX } from "./_git-cases";

const cases = new GitCases("git-diff-options");

afterAll(() => cases.clean());

/** diff()'s answer, once git's with `flag` in place of the one it always has, or before the sides, is the same. */
async function expectFlag(dir: string, options: GitDiffOptions, flag: string): Promise<string> {
  const name = flag.slice(0, flag.indexOf("="));
  const args = diffArgs(options).filter((arg) => !arg.startsWith(`${name}=`));
  args.splice(args.indexOf("diff") + 1, 0, flag);
  const says = await cases.ask(dir, args);
  expect(says, args.join(" ")).not.toBeNull();
  const told = await cases.repository(dir).diff(options);
  expect(told?.toString(), args.join(" ")).toBe(says!.toString());
  return told!.toString();
}

it("ignoreSubmodules: what git passes over of a submodule by each word, whatever is configured", async () => {
  const dir = cases.kept(() => {
    const dir = cases.repo({ a: "1\n", became: "1\n" });
    for (const name of ["clean", "dirty", "file", "gone", "moved", "removed", "untracked"]) {
      const inner = `${dir}/${name}`;
      cases.git(dir, "init", "-q", inner);
      cases.puts(inner, { f: "1\n" });
      cases.commit(inner);
      cases.puts(inner, { f: "2\n" });
      cases.commit(inner);
    }
    cases.commit(dir);
    cases.puts(dir, { a: "2\n", "dirty/f": "3\n", "moved/f": "3\n", "untracked/u": "1\n" });
    cases.git(`${dir}/moved`, "checkout", "-q", "-f", "HEAD~1");
    cases.git(dir, "rm", "-q", "--cached", "removed", "became");
    for (const name of ["gone", "file", "became"]) {
      rmSync(`${dir}/${name}`, { recursive: true });
    }
    cases.puts(dir, { file: "1\n" });
    cases.git(dir, "init", "-q", `${dir}/became`);
    cases.commit(`${dir}/became`);
    cases.git(dir, "add", "became");
    cases.git(dir, "config", "diff.ignoreSubmodules", "dirty");
    return dir;
  });
  const listed: Record<string, string> = {};
  for (const ignoreSubmodules of ["none", "untracked", "dirty", "all"] as const) {
    const flag = `--ignore-submodules=${ignoreSubmodules}`;
    for (const side of [{}, { from: INDEX }, { to: INDEX }, { from: "HEAD", to: "HEAD~1" }]) {
      for (const form of [{}, { renames: true }, { format: "numstat" }, { format: "patch" }] as const) {
        await expectFlag(dir, { ...side, ...form, ignoreSubmodules }, flag);
      }
    }
    const names = await expectFlag(dir, { format: "name-status", ignoreSubmodules }, flag);
    listed[ignoreSubmodules] = names.split("\0").join("");
    const records = cases.repository(dir).diffRecordsSync({ ignoreSubmodules })!;
    expect(records.files.map((file) => file.status + file.path).join("")).toBe(listed[ignoreSubmodules]);
  }
  expect(listed).toEqual({
    none: "MaTbecameMdirtyTfileDgoneMmovedDremovedMuntracked",
    untracked: "MaTbecameMdirtyTfileDgoneMmovedDremoved",
    dirty: "MaTbecameTfileDgoneMmovedDremoved",
    all: "MaTbecame",
  });
  const from = "HEAD~1";
  const without = await expectFlag(dir, { from, renames: true, ignoreSubmodules: "all" }, "--ignore-submodules=all");
  expect(without).not.toContain("clean");
});

it("ignoreSubmodules: all keeps an unmerged submodule, as git", async () => {
  const dir = cases.kept(() => {
    const dir = cases.repo({ a: "1\n" });
    const id = cases.git(dir, "rev-parse", "HEAD");
    cases.gitIn(dir, `160000 ${id} 1\ts\n160000 ${id} 2\ts\n`, "update-index", "--index-info");
    return dir;
  });
  const options = { to: INDEX, format: "name-status", ignoreSubmodules: "all" } as const;
  expect(await expectFlag(dir, options, "--ignore-submodules=all")).toBe("U\0s\0");
});

it("refuses a word git does not have, under the method's name", async () => {
  const repository = cases.repository(cases.dir);
  for (const options of [{ ignoreSubmodules: "None" }, { ignoreSubmodules: "" }] as const) {
    const [[name, word]] = Object.entries(options) as [[string, string]];
    // @ts-expect-error deliberate wrong types
    expect(() => repository.diffSync(options)).toThrow(new TypeError(`diff: no such ${name}: ${word}`));
    // @ts-expect-error deliberate wrong types
    await expect(repository.diffRecords(options)).rejects.toThrow(
      new TypeError(`diffRecords: no such ${name}: ${word}`),
    );
  }
});
