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
    const dir = cases.repo({ a: "1\n", became: "1\n", vanished: "1\n" });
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
    cases.git(dir, "rm", "-q", "--cached", "removed", "became", "vanished");
    for (const name of ["gone", "file", "became", "vanished"]) {
      rmSync(`${dir}/${name}`, { recursive: true });
    }
    cases.puts(dir, { file: "1\n" });
    for (const name of ["became", "vanished"]) {
      cases.git(dir, "init", "-q", `${dir}/${name}`);
      cases.commit(`${dir}/${name}`);
      cases.git(dir, "add", name);
    }
    rmSync(`${dir}/vanished`, { recursive: true });
    cases.git(dir, "config", "diff.ignoreSubmodules", "dirty");
    return dir;
  });
  const listed = new Map<string, string>();
  for (const ignoreSubmodules of ["none", "untracked", "dirty", "all"] as const) {
    const flag = `--ignore-submodules=${ignoreSubmodules}`;
    const forms = [{}, { renames: true }, { format: "numstat" }, { format: "patch" }] as const;
    const sides = [{}, { from: INDEX }, { to: INDEX }, { from: "HEAD", to: "HEAD~1" }];
    const asked = sides.flatMap((side) => forms.map((form) => ({ ...side, ...form, ignoreSubmodules })));
    await Promise.all(asked.map(async (options) => expectFlag(dir, options, flag)));
    const names = await expectFlag(dir, { format: "name-status", ignoreSubmodules }, flag);
    listed.set(ignoreSubmodules, names.split("\0").join(""));
    const records = cases.repository(dir).diffRecordsSync({ ignoreSubmodules })!;
    expect(records.files.map((file) => file.status + file.path).join("")).toBe(listed.get(ignoreSubmodules));
  }
  expect(Object.fromEntries(listed)).toEqual({
    none: "MaTbecameMdirtyTfileDgoneMmovedDremovedMuntrackedDvanished",
    untracked: "MaTbecameMdirtyTfileDgoneMmovedDremovedDvanished",
    dirty: "MaTbecameTfileDgoneMmovedDremovedDvanished",
    all: "MaTbecameDvanished",
  });
  const from = "HEAD~1";
  const without = await expectFlag(dir, { from, renames: true, ignoreSubmodules: "all" }, "--ignore-submodules=all");
  expect(without).not.toContain("clean");
});

it("ignoreSubmodules: all keeps an unmerged submodule, as git", async () => {
  let dir = cases.kept(() => {
    const dir = cases.repo({ a: "1\n" });
    const id = cases.git(dir, "rev-parse", "HEAD");
    cases.git(dir, "update-index", "--add", "--cacheinfo", `160000,${id},s`);
    cases.git(dir, "commit", "-qm", "s");
    cases.gitIn(dir, `0 ${id}\ts\n160000 ${id} 1\ts\n160000 ${id} 2\ts\n`, "update-index", "--index-info");
    return dir;
  });
  const options = { format: "name-status", ignoreSubmodules: "all" } as const;
  expect(await expectFlag(dir, { ...options, to: INDEX }, "--ignore-submodules=all")).toBe("U\0s\0");
  expect(await expectFlag(dir, { ...options, from: INDEX }, "--ignore-submodules=all")).toBe("U\0s\0");
  await expectFlag(dir, options, "--ignore-submodules=all");
  dir = cases.next(dir, (dir) => {
    cases.git(dir, "init", "-q", `${dir}/s`);
    cases.commit(`${dir}/s`);
  });
  expect(await expectFlag(dir, { ...options, from: INDEX }, "--ignore-submodules=all")).toBe("U\0s\0");
  await expectFlag(dir, options, "--ignore-submodules=all");
});

it("ignoreSubmodules: all has a removed submodule be no rename's source: git hashes no added file for it", async () => {
  let dir = cases.kept(() => {
    const dir = cases.repo({ a: "1\n" });
    const id = cases.git(dir, "rev-parse", "HEAD");
    cases.git(dir, "update-index", "--add", "--cacheinfo", `160000,${id},s`);
    cases.git(dir, "commit", "-qm", "s");
    cases.git(dir, "rm", "-q", "--cached", "s");
    cases.puts(dir, { n: "new\n" });
    return dir;
  });
  const options = { renames: true, ignoreSubmodules: "all" } as const;
  const told = cases.repository(dir).diffSync({ ...options, untracked: true });
  dir = cases.next(dir, (dir) => {
    cases.git(dir, "add", "--intent-to-add", "n");
  });
  expect(told?.toString()).toBe(await expectFlag(dir, options, "--ignore-submodules=all"));
});

it("algorithm: over the config's and over a driver's own", async () => {
  const lines = (text: string) => text.replaceAll(/./g, "$&\n");
  let dir = cases.kept(() => {
    const old = lines("abcabbaxyzzyxabc" + "{}{}{}q{}{}");
    const dir = cases.repo({ ".gitattributes": "*.d diff=d\n", "f.d": old, g: old });
    const now = lines("cbabacyxzxyzcab" + "{}q{}{}{}{}");
    cases.puts(dir, { "f.d": now, g: now });
    cases.git(dir, "config", "diff.algorithm", "histogram");
    cases.git(dir, "config", "diff.d.algorithm", "patience");
    return dir;
  });
  const told = new Set<string>();
  for (const algorithm of ["myers", "minimal", "patience", "histogram"] as const) {
    const flag = `--diff-algorithm=${algorithm}`;
    const patch = await expectFlag(dir, { format: "patch", algorithm }, flag);
    await expectFlag(dir, { format: "numstat", algorithm }, flag);
    const records = await cases.repository(dir).diffRecords({ text: true, algorithm });
    expect(records?.text?.toString()).toBe(patch);
    told.add(patch);
  }
  expect(told.size, "algorithms that tell other lines").toBeGreaterThan(2);
  dir = cases.next(dir, (dir) => {
    cases.git(dir, "config", "diff.algorithm", "foo");
  });
  expect(cases.askSync(dir, ["diff", "--diff-algorithm=myers"])).toMatchObject({ code: 128 });
  expect(cases.repository(dir).diffSync({ format: "patch", algorithm: "myers" })).toBeNull();
});

it("refuses a word git does not have, under the method's name", async () => {
  const repository = cases.repository(cases.dir);
  for (const [options, says] of [
    [{ algorithm: "Myers" }, "no such algorithm: Myers"],
    [{ algorithm: "default" }, "no such algorithm: default"],
    [{ ignoreSubmodules: "None" }, "no such ignoreSubmodules: None"],
    [{ ignoreSubmodules: "" }, "no such ignoreSubmodules: "],
  ] as const) {
    // @ts-expect-error deliberate wrong types
    expect(() => repository.diffSync(options)).toThrow(new TypeError(`diff: ${says}`));
    // @ts-expect-error deliberate wrong types
    await expect(repository.diffRecords(options)).rejects.toThrow(new TypeError(`diffRecords: ${says}`));
  }
});
