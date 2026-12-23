import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import type { GitDiffOptions } from "fast-fs-hash";
import { GitRepository } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { FORMATS, GitCases, INDEX } from "./_git-cases";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-diff-work-tree");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

const FORMS: readonly GitDiffOptions[] = [
  {},
  { renames: true },
  { format: "name-status" },
  { format: "name-only", untracked: true },
  { untracked: true },
  { untracked: true, renames: true },
  { format: "numstat" },
  { format: "raw-numstat", untracked: true, renames: true },
];

/** Twelve lines that name the file, for two to be no rename of each other. */
const text = (name: string, lines = 12) => Array.from({ length: lines }, (_, i) => `${name} line ${i}\n`).join("");

const texts = (...names: readonly string[]) => Object.fromEntries(names.map((name) => [name, text(name)]));

/** Every file of `dir` but git's own as old as `seconds` since 1970: git then trusts the stat its index has of it. */
function age(dir: string, seconds = 1_700_000_000): void {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (entry.isFile() && !`${file.replaceAll("\\", "/")}/`.includes("/.git/")) {
      utimesSync(file, seconds, seconds);
    }
  }
}

/** A repository whose one commit holds `files`, all of them trusted by their stat; `packed`: in one pack. */
function made(files: Readonly<Record<string, string | Buffer>>, init: readonly string[], packed = false): string {
  const dir = cases.init(...init);
  cases.puts(dir, files);
  age(dir);
  if (packed) {
    cases.trees(dir, [files]); // git add then writes none of them
  }
  cases.git(dir, "add", "-A");
  cases.git(dir, "commit", "-q", "--allow-empty", "-m", "c");
  return dir;
}

/** Expects git's answer in each form of the options, and gives the statuses and names of those with the untracked. */
async function every(dir: string, options: GitDiffOptions = {}): Promise<string[]> {
  const last = { untracked: true, ...options, format: "name-status" } as const;
  return entries((await cases.expectForms(dir, options, [...FORMS, last])).at(-1)!);
}

/** The statuses and names of the index against the work tree, each form and patch expected too. */
async function unstaged(dir: string, options: GitDiffOptions = {}): Promise<string[]> {
  const from = { ...options, from: INDEX };
  const forms: GitDiffOptions[] = [{ format: "hunks" }, { format: "patch" }, { format: "patch", renames: true }];
  await cases.expectForms(dir, from, [...forms, ...FORMS.filter((form) => !form.untracked)]);
  await cases.expectDiff(dir, { ...from, format: "raw-numstat", renames: true });
  return statuses(dir, from);
}

/** The answer's statuses and names, checked against git's. */
async function statuses(dir: string, options: GitDiffOptions): Promise<string[]> {
  return entries((await cases.expectDiff(dir, { ...options, format: "name-status" }))!);
}

/** The status and the names of each file of a name-status answer, in one line each. */
function entries(text: string): string[] {
  const fields = text.split("\0").slice(0, -1);
  const lines: string[] = [];
  for (let i = 0; i < fields.length;) {
    const size = fields[i]!.startsWith("R") ? 3 : 2;
    lines.push(fields.slice(i, i + size).join(" "));
    i += size;
  }
  return lines;
}

/** Of a raw answer, the statuses of the files whose new id is all zeros though they are there. */
async function unnamed(dir: string, options: GitDiffOptions = {}): Promise<string[]> {
  const fields = (await cases.expectDiff(dir, options))!.split("\0");
  return fields.flatMap((field, i) =>
    /^:\d+ (?!0{6})\d+ \w+ 0+ \w/.test(field) ? [`${field.at(-1)} ${fields[i + 1]}`] : [],
  );
}

const fifo = (path: string) => execFileSync("mkfifo", [path]);

describe.each(FORMATS)("GitRepository.diff against the work tree, %s", (_name, init) => {
  it("lists what the index and the disk change of HEAD, each name once", async () => {
    let dir = cases.kept(() =>
      made(
        {
          ...texts("stay", "mod", "staged", "back", "gone", "tofolder", "itahead", "uncached", "uncached-mod", "both"),
          ...texts("dir/x", "dir/y", "deep/1/2/same", "deep/1/2/mod", "a-b", "a.c", "a/b"),
          ".gitignore": "*.log\n",
        },
        init,
      ),
    );
    expect(await every(dir)).toEqual([]);

    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { mod: "x", staged: "s", back: "r", both: "1", added: "a", "added-gone": "b", "added-mod": "c" });
      cases.puts(dir, { "deep/1/2/mod": "m" });
      cases.git(dir, "add", "staged", "back", "both", "added", "added-gone", "added-mod");
      cases.puts(dir, {
        back: text("back"),
        both: "22",
        "added-mod": "cc",
        intended: "i",
        "intended-gone": "g",
        new: "n",
      });
      cases.git(dir, "rm", "-q", "--cached", "itahead", "uncached", "uncached-mod");
      cases.git(dir, "add", "-N", "itahead", "intended", "intended-gone");
      appendFileSync(join(dir, "uncached-mod"), "more\n");
      for (const name of ["added-gone", "intended-gone", "gone", "tofolder", "dir", "a"]) {
        rmSync(join(dir, name), { recursive: true });
      }
      cases.puts(dir, { "tofolder/inner": "i\n", dir: "now a file\n", a: "a\n", "x.log": "ignored\n" });
    });

    expect(await every(dir)).toEqual([
      "A a",
      "D a/b",
      "A added",
      "A added-mod",
      "M both",
      "M deep/1/2/mod",
      "A dir",
      "D dir/x",
      "D dir/y",
      "D gone",
      "A intended",
      "M mod",
      "A new",
      "M staged",
      "D tofolder",
      "A tofolder/inner",
      "M uncached-mod",
    ]);
    const changes = [
      "D a/b",
      "D added-gone",
      "M added-mod",
      "M back",
      "M both",
      "M deep/1/2/mod",
      "D dir/x",
      "D dir/y",
      "D gone",
      "A intended",
      "D intended-gone",
      "A itahead",
      "M mod",
      "D tofolder",
    ];
    expect(await unstaged(dir)).toEqual(changes);
    expect(await unstaged(dir, { folders: ["dir", "both"] })).toEqual(["M both", "D dir/x", "D dir/y"]);
    expect(await unstaged(dir, { pathspecs: ["*mod", ":!deep"] })).toEqual(["M added-mod", "M mod"]);
    expect(await unstaged(dir, { filter: "D" })).toEqual(changes.filter((change) => change.startsWith("D")));
    expect(await statuses(dir, { filter: "D" })).toEqual([
      "D a/b",
      "D dir/x",
      "D dir/y",
      "D gone",
      "D tofolder",
      "D uncached",
      "D uncached-mod",
    ]);
    await Promise.all(
      ["A*", "a", "M", "U*"].map((filter) => cases.expectDiff(dir, { untracked: true, renames: true, filter })),
    );
    for (const folders of [["a"], ["dir/"], ["dir"], ["deep/1", "new"], ["uncached", "none"], ["tofolder"]]) {
      await every(dir, { folders });
    }
    expect(cases.repository(dir).diffSync({ untracked: true, folders: [] })?.toString()).toBe("");
    await Promise.all(
      [join(dir, "deep/1"), dir].map(async (root) => {
        const answer = cases.repository(root).diffSync({ untracked: true })?.toString("latin1");
        expect(answer).toBe(await cases.diff(dir, { untracked: true }));
      }),
    );
  });

  it("gives the index's id where the stat is the index's, and zeros where it is not", async () => {
    let dir = cases.kept(() => {
      const dir = made(texts("same", "touched", "modified", "second", "only-touched"), init);
      cases.puts(dir, { same: "1\n", touched: "2\n", modified: "3\n", second: "4\n" });
      age(dir);
      cases.git(dir, "config", "core.trustctime", "false");
      cases.git(dir, "add", "-A");
      utimesSync(join(dir, "touched"), 1_700_000_100, 1_700_000_100);
      utimesSync(join(dir, "only-touched"), 1_700_000_100, 1_700_000_100);
      utimesSync(join(dir, "second"), 1_700_000_000.25, 1_700_000_000.25); // the same second, to git
      cases.puts(dir, { modified: "33\n" });
      return dir;
    });
    expect(await unnamed(dir)).toEqual(["M modified", "M touched"]);
    expect(await unstaged(dir)).toEqual(["M modified"]);
    const listed = ["M modified", "M same", "M second", "M touched"];
    expect(await every(dir)).toEqual(listed);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "diff.autoRefreshIndex", "false"); // git then lists what only another stat tells apart
    });
    expect(await every(dir)).toEqual(["M modified", "M only-touched", "M same", "M second", "M touched"]);
    expect(await unstaged(dir)).toEqual(["M modified", "M only-touched", "M touched"]);
  });

  it("gives added files their id once git has looked for renames, which takes a deleted one", async () => {
    let dir = cases.kept(() => {
      const dir = made({ ...texts("a/one", "a/two", "a/three", "a/four"), "a/s1": "same\n", "a/s2": "same\n" }, init);
      mkdirSync(join(dir, "b"));
      cases.puts(dir, { staged: "s\n", "b/un": "unlike\n" });
      cases.git(dir, "add", "staged");
      utimesSync(join(dir, "staged"), 1, 1);
      return dir;
    });
    expect(await unnamed(dir, { untracked: true, renames: true })).toEqual(["A b/un", "A staged"]);

    dir = cases.next(dir, (dir) => {
      cases.git(dir, "mv", "a/one", "b/one");
      cases.git(dir, "mv", "a/two", "b/two");
      for (const name of ["three", "four"]) {
        renameSync(join(dir, "a", name), join(dir, "b", name));
      }
      appendFileSync(join(dir, "b/two"), "tail\n");
      appendFileSync(join(dir, "b/four"), "tail\n");
      writeFileSync(join(dir, "a/s2"), "modified\n");
      renameSync(join(dir, "a/s1"), join(dir, "b/s1"));
    });
    expect(await unnamed(dir, { untracked: true, renames: true })).toEqual(["M a/s2"]);
    expect(await every(dir, { renames: true })).toEqual([
      "M a/s2",
      "R097 a/four b/four",
      "R100 a/one b/one",
      "R100 a/s1 b/s1",
      "R100 a/three b/three",
      "R096 a/two b/two",
      "A b/un",
      "A staged",
    ]);
    expect(await statuses(dir, { renames: true, filter: "R" })).toEqual(["R100 a/one b/one", "R096 a/two b/two"]);
  });

  it("compares the file on disk where the index is unmerged", async () => {
    const names = ["both", "ours-gone", "theirs-gone", "as-ours", "folder", "lost"];
    let dir = cases.kept(() => {
      const dir = made(texts(...names), init);
      cases.git(dir, "checkout", "-q", "-b", "other");
      for (const name of names) {
        appendFileSync(join(dir, name), "theirs\n");
      }
      cases.puts(dir, { "added-twice": "theirs\n" });
      cases.git(dir, "rm", "-qf", "theirs-gone");
      cases.git(dir, "add", "-A");
      cases.git(dir, "commit", "-qm", "theirs");
      cases.git(dir, "checkout", "-q", "main");
      for (const name of names) {
        appendFileSync(join(dir, name), "ours\n");
      }
      cases.puts(dir, { "added-twice": "ours\n" });
      cases.git(dir, "rm", "-qf", "ours-gone");
      cases.git(dir, "add", "-A");
      cases.git(dir, "commit", "-qm", "ours");
      expect(() => cases.git(dir, "merge", "other")).toThrow("exit 1:");
      cases.puts(dir, { "as-ours": `${text("as-ours")}ours\n` });
      rmSync(join(dir, "folder"));
      rmSync(join(dir, "lost"));
      cases.puts(dir, { "folder/in": "i\n" });
      return dir;
    });

    const expected = ["M added-twice", "M both", "D folder", "A folder/in", "D lost", "A ours-gone"];
    expect(await every(dir)).toEqual(expected);
    expect(await every(dir, { from: "other" })).toContain("A theirs-gone");
    const conflicts = [
      "U added-twice",
      "M added-twice",
      "U as-ours",
      "U both",
      "M both",
      "U folder",
      "D folder",
      "U lost",
      "D lost",
      "U ours-gone",
      "U theirs-gone",
    ];
    expect(await unstaged(dir)).toEqual(conflicts);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "checkout", "-q", "--ours", "theirs-gone"); // our side is then of the file's stat
    });
    expect(await unstaged(dir)).toEqual(conflicts);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "checkout", "-q", "--ours", "added-twice"); // with no base, the entry git compares with a tree
    });
    expect(await every(dir, { from: "other" })).toContain("M added-twice");
    expect(await unnamed(dir, { from: "other" })).not.toContain("M added-twice");
    expect(await every(dir)).toEqual(expected.slice(1));
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { twin: text("added-twice"), "added-twice": text("added-twice") });
      cases.git(dir, "update-index", "--add", "twin");
      rmSync(join(dir, "twin"));
    });
    expect(await statuses(dir, { from: INDEX })).toEqual([...conflicts, "D twin"]);
    // git tells added-twice as "U100 twin" then
    expect(cases.repository(dir).diffSync({ from: INDEX, renames: true })).toBeNull();
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "update-index", "--force-remove", "twin");
    });
    expect(await unstaged(dir, { filter: "U" })).toEqual(conflicts.filter((change) => change.startsWith("U")));
    expect(await unstaged(dir, { filter: "u", folders: ["both", "folder"] })).toEqual(["M both", "D folder"]);
    expect(await statuses(dir, { to: INDEX })).toContain("U both");
    if (!isWindows) {
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "config", "core.fileMode", "false");
        chmodSync(join(dir, "both"), 0o755);
      });
      expect(await every(dir)).toEqual(expected);
      const id = cases.git(dir, "rev-parse", "HEAD:both");
      for (const modes of [
        ["100644", "100755", "100644"],
        ["100755", "100644", "100644"],
        ["120000", "100755", "100644"],
      ]) {
        const stages = modes.map((mode, i) => `${mode} ${id} ${i + 1}\tboth\n`).join("");
        dir = cases.next(dir, (dir) => {
          cases.git(dir, "rm", "-q", "--cached", "both");
          cases.gitIn(dir, stages, "update-index", "--index-info");
        });
        await every(dir);
        expect(await unstaged(dir)).toEqual(conflicts);
      }
    }
  });

  it("has what is marked unchanged or left out of a sparse checkout as the index has it", async () => {
    const names = ["assumed", "assumed-gone", "skipped", "skipped-there", "plain"];
    let dir = cases.kept(() => {
      const dir = made(texts(...names), init);
      cases.puts(dir, { "new-assumed": "1\n", "new-skipped": "2\n" });
      cases.git(dir, "add", "-A");
      cases.git(dir, "update-index", "--assume-unchanged", "assumed", "assumed-gone", "new-assumed");
      cases.git(dir, "update-index", "--skip-worktree", "skipped", "skipped-there", "new-skipped");
      cases.puts(dir, { assumed: "x", "skipped-there": "x", "new-assumed": "11\n" });
      for (const name of ["assumed-gone", "skipped", "new-skipped"]) {
        rmSync(join(dir, name));
      }
      return dir;
    });
    expect(await every(dir)).toEqual(["A new-assumed", "A new-skipped"]);
    expect(await unnamed(dir)).toEqual([]);
    expect(await unstaged(dir)).toEqual([]);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "core.sparseCheckout", "true");
    });
    expect(await every(dir)).toEqual(["A new-assumed", "A new-skipped", "M skipped-there"]);
    expect(await unstaged(dir)).toEqual(["M skipped-there"]);
  });

  it.skipIf(isWindows)("gives the modes git would add, and no change of one it does not trust", async () => {
    let dir = cases.kept(() => {
      const dir = cases.init(...init);
      cases.puts(dir, texts("plain", "run", "typed", "link-to-file", "linked"));
      chmodSync(join(dir, "run"), 0o755);
      symlinkSync("plain", join(dir, "link"));
      age(dir);
      cases.git(dir, "add", "-A");
      cases.git(dir, "commit", "-qm", "c");
      chmodSync(join(dir, "plain"), 0o755);
      chmodSync(join(dir, "run"), 0o644);
      rmSync(join(dir, "typed"));
      symlinkSync("run", join(dir, "typed"));
      cases.puts(dir, { new: "n\n" });
      chmodSync(join(dir, "new"), 0o755);
      symlinkSync("nowhere", join(dir, "new-link"));
      return dir;
    });
    expect(await every(dir)).toEqual(["A new", "A new-link", "M plain", "M run", "T typed"]);
    expect(await unstaged(dir)).toEqual(["M plain", "M run", "T typed"]);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "add", "plain");
      chmodSync(join(dir, "plain"), 0o644); // HEAD's again, under another stat
    });
    expect(await every(dir)).toEqual(["A new", "A new-link", "M run", "T typed"]);

    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "core.fileMode", "false");
    });
    expect(await every(dir)).toEqual(["A new", "A new-link", "M plain", "T typed"]);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "core.symlinks", "false");
      rmSync(join(dir, "link"));
      cases.puts(dir, { link: "plain" });
    });
    expect(await statuses(dir, {})).not.toContain("T link");
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { link: "other" });
    });
    expect(await every(dir)).toContain("M link");
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "core.symlinks", "true");
    });
    expect(await every(dir)).toContain("T link");
  });

  it("lists a submodule for its commit and the changes in it, not for its untracked files", async () => {
    const names = [
      "clean",
      "dirty",
      "untracked",
      "moved",
      "gone",
      "empty",
      "ignoring",
      "file",
      "staged",
      "staged-dirty",
    ];
    const first = cases.kept(() => {
      const inner = made({ f: "1\n" }, init);
      cases.puts(inner, { f: "2\n" });
      cases.git(inner, "commit", "-qam", "2");
      const dir = made({ ".gitattributes": "", g: "g\n" }, init);
      const from = cases.git(dir, "rev-parse", "HEAD");
      for (const name of names) {
        cases.git(dir, "submodule", "--quiet", "add", `../${basename(inner)}`, `s/${name}`); // as it is in each copy
      }
      cases.git(dir, "commit", "-qm", "submodules");
      const [old, now] = ["HEAD~1", "HEAD"].map((revision) => cases.git(inner, "rev-parse", revision));
      return { dir, from, old: old!, now: now! };
    });
    const { from, old, now } = first;
    let dir = first.dir;
    expect(await every(dir)).toEqual([]);

    const within = (dir: string, name: string) => join(dir, "s", name);
    dir = cases.next(dir, (dir) => {
      for (const name of ["dirty", "ignoring", "staged-dirty"]) {
        cases.puts(within(dir, name), { f: "changed\n" });
      }
      cases.puts(within(dir, "untracked"), { u: "u\n" });
      cases.git(within(dir, "moved"), "checkout", "-q", "HEAD~1");
      for (const name of ["staged", "staged-dirty"]) {
        cases.git(within(dir, name), "checkout", "-q", "-m", "HEAD~1");
        cases.git(dir, "add", `s/${name}`);
      }
      for (const name of ["gone", "empty", "file"]) {
        rmSync(within(dir, name), { recursive: true });
      }
      mkdirSync(within(dir, "empty"));
      writeFileSync(within(dir, "file"), "file\n");
      cases.git(dir, "config", "-f", ".gitmodules", "submodule.s/ignoring.ignore", "all");
      cases.git(dir, "config", "diff.ignoreSubmodules", "all");
    });

    expect(await every(dir)).toEqual([
      "M .gitmodules",
      "M s/dirty",
      "T s/file",
      "D s/gone",
      "M s/ignoring",
      "M s/moved",
      "M s/staged",
      "M s/staged-dirty",
    ]);
    expect(await unnamed(dir)).toEqual(["M .gitmodules", "T s/file", "M s/moved"]);
    const changes = [
      "M .gitmodules",
      "M s/dirty",
      "T s/file",
      "D s/gone",
      "M s/ignoring",
      "M s/moved",
      "M s/staged-dirty",
    ];
    expect(await unstaged(dir)).toEqual(changes);
    dir = cases.next(dir, (dir) => {
      rmSync(join(dir, "g")); // so that git hashes what is added, the text of a submodule too
    });
    expect(await unnamed(dir, { from })).toEqual(["A .gitmodules", "A s/file", "A s/moved"]);
    expect(await unnamed(dir, { from, renames: true })).toEqual([]);
    expect(await every(dir, { from })).toContain("A s/moved");

    const stages = (name: string, ...ids: readonly [stage: number, id: string][]) =>
      ids.map(([stage, id]) => `160000 ${id} ${stage}\ts/${name}\n`).join("");
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "update-index", "--force-remove", "s/clean", "s/moved", "s/untracked", "s/gone", "s/empty");
      const file = cases.blob(dir, "x\n");
      for (const name of ["kind-file", "kind-link"]) {
        cases.puts(within(dir, name), { in: "a plain folder\n" });
      }
      cases.gitIn(
        dir,
        stages("clean", [1, old], [2, now], [3, old]) +
          stages("moved", [1, old], [2, now], [3, old]) +
          stages("untracked", [1, old], [3, now]) +
          stages("gone", [1, old], [3, now]) +
          stages("empty", [1, old], [3, now]) +
          stages("kind-file", [1, old], [3, now]) +
          `100644 ${file} 2\ts/kind-file\n100644 ${file} 1\ts/kind-link\n` +
          stages("kind-link", [2, now]),
        "update-index",
        "--index-info",
      );
    });
    expect(await unstaged(dir)).toEqual([
      "M .gitmodules",
      "D g",
      "U s/clean",
      "M s/dirty",
      "U s/empty",
      "T s/file",
      "U s/gone",
      "M s/ignoring",
      "U s/kind-file",
      "D s/kind-file",
      "U s/kind-link",
      "U s/moved",
      "M s/moved",
      "M s/staged-dirty",
      "U s/untracked",
    ]);
  });

  it("lists an untracked repository as a submodule, whatever is in it", async () => {
    let dir = cases.kept(() => {
      const dir = made({ g: "g\n", "n.x": "n.x\n", "n-x": "n-x\n" }, init);
      for (const name of ["n", "deep/n", "none-yet"]) {
        mkdirSync(join(dir, name), { recursive: true });
        cases.git(join(dir, name), "init", "-q", ...init);
        cases.puts(join(dir, name), { i: "i\n" });
      }
      cases.git(join(dir, "n"), "add", "i");
      cases.git(join(dir, "n"), "commit", "-qm", "c");
      cases.puts(dir, { "n.x": "1", "n-x": "1" });
      return dir;
    });
    expect(await every(dir)).toEqual(["A deep/n", "A n", "M n-x", "M n.x", "A none-yet"]);
    dir = cases.next(dir, (dir) => {
      rmSync(join(dir, "g"));
    });
    expect(await unnamed(dir, { untracked: true, renames: true })).toEqual(["M n-x", "M n.x"]);
  });

  it("takes the paths it is given for new files, as git add --intent-to-add of them", async () => {
    const names = ["moved", "mod", "gone", "uncached", "place", "tracked/in"];
    let dir = cases.kept(() => {
      const dir = made({ ...texts(...names), ".gitattributes": "*.txt text\n", "out/kept": "k\n" }, init);
      cases.puts(dir, { ".gitignore": "*.log\ndist/\nout/\n" });
      cases.git(dir, "add", ".gitignore");
      const commit = cases.git(dir, "rev-parse", "HEAD");
      cases.git(dir, "update-index", "--add", "--cacheinfo", `160000,${commit},was`);
      cases.git(dir, "commit", "-qm", "a submodule");
      for (const name of ["n", "sub", "place"]) {
        rmSync(join(dir, name), { force: true });
        mkdirSync(join(dir, name));
        cases.git(join(dir, name), "init", "-q", ...init);
        cases.puts(join(dir, name), { i: "i\n" });
        cases.git(join(dir, name), "add", "i");
        cases.git(join(dir, name), "commit", "-qm", "c");
      }
      cases.git(dir, "-c", "advice.addEmbeddedRepo=false", "add", "sub");
      cases.git(dir, "rm", "-q", "--cached", "uncached", "place", "was");
      mkdirSync(join(dir, "src"));
      mkdirSync(join(dir, "empty"));
      renameSync(join(dir, "moved"), join(dir, "src/moved"));
      rmSync(join(dir, "gone"));
      cases.puts(dir, {
        mod: "m\n",
        uncached: "u\n",
        was: "w\n",
        new: "new\n",
        run: "#!/bin/sh\n",
        "eol.txt": "1\r\n2\r\n",
        bin: Buffer.from("b\0"),
      });
      cases.puts(dir, {
        "a.log": "l\n",
        "dist/y": "y\n",
        "src/a.log": "l\n",
        "src/x.txt": "x\n",
        "tracked/new": "t\n",
      });
      if (!isWindows) {
        chmodSync(join(dir, "run"), 0o755);
        symlinkSync("tracked", join(dir, "link"));
      }
      return dir;
    });
    const link = isWindows ? [] : ["link"];
    const unasked = ["D gone", "M mod", "D moved", "D place", "A sub", "D uncached", "D was"];
    const forms: GitDiffOptions[] = [
      { format: "raw-numstat", renames: true },
      { format: "hunks" },
      { format: "patch", renames: true },
      { format: "name-status", renames: true },
    ];
    const every = [...link, "new", "src", "run", "eol.txt", "bin", "n/", "mod", "gone", "tracked", "sub/"];
    expect(entries((await cases.expectForms(dir, { untracked: every }, forms)).at(-1)!)).toEqual([
      "A bin",
      "A eol.txt",
      "D gone",
      ...link.map((name) => `A ${name}`),
      "M mod",
      "A n",
      "A new",
      "D place",
      "A run",
      "R100 moved src/moved",
      "A src/x.txt",
      "A sub",
      "A tracked/new",
      "D uncached",
      "D was",
    ]);

    const rows: [asked: GitDiffOptions, says: string[]][] = [
      [{ untracked: [] }, unasked],
      [
        { untracked: [`${dir}/src/../new`] },
        ["D gone", "M mod", "D moved", "A new", "D place", "A sub", "D uncached", "D was"],
      ],
      [{ untracked: ["uncached", "place"] }, ["D gone", "M mod", "D moved", "T place", "A sub", "M uncached", "D was"]],
      [{ untracked: ["src", "new"], folders: ["src/x.txt", "tracked"] }, ["A src/x.txt"]],
      [{ untracked: ["src", "new"], pathspecs: ["*.txt", "new", ":!src/moved"] }, ["A new", "A src/x.txt"]],
      [{ untracked: ["src"], folders: ["src"], renames: true }, ["A src/moved", "A src/x.txt"]],
      [{ untracked: ["src/moved"], pathspecs: ["*moved"], renames: true }, ["R100 moved src/moved"]],
      // the two in one place are one change, asked for by what is there now: a `/` asks for no file
      [{ untracked: ["place"], pathspecs: ["plac[e]"] }, ["T place"]],
      [{ untracked: ["place"], folders: ["place/"] }, ["A place"]],
      [{ untracked: ["was"], folders: ["was"] }, ["T was"]],
      [{ untracked: ["was"], folders: ["was/"] }, []],
    ];
    for (const [asked, says] of rows) {
      expect(await statuses(dir, asked), JSON.stringify(asked)).toEqual(says);
    }
    const all = await cases.diff(dir, { untracked: true, format: "patch" });
    expect(await cases.expectDiff(dir, { untracked: ["."], format: "patch" })).toBe(all);
    // The files alone, whatever HEAD has of them
    const from = cases.gitIn(dir, "", "hash-object", "-t", "tree", "--stdin");
    const alone = { from, untracked: ["new", "uncached"], folders: ["new", "uncached"] };
    expect(await statuses(dir, alone)).toEqual(["A new", "A uncached"]);
    await cases.expectDiff(dir, { ...alone, format: "patch" });

    // git add refuses a tracked name too where a rule ignores its folder: known all the same to change nothing
    for (const name of ["out/kept", "out"]) {
      const options = { untracked: ["new", name] };
      expect(await cases.diff(dir, options), name).toBeNull();
      const ours = cases.repository(dir).diffSync(options)?.toString("latin1");
      expect(ours, name).toBe(await cases.diff(dir, { untracked: ["new"] }));
    }
    const refused = ["a.log", "dist", "dist/y", "nope", "new/", "sub/i", "../new", "", ...link.map(() => "link/in")];
    for (const name of refused) {
      expect(await cases.expectDiff(dir, { untracked: ["new", name] }), name).toBeNull();
    }
    for (const name of ["empty", "n/i"]) {
      // git add adds nothing and says so to nobody
      expect(cases.repository(dir).diffSync({ untracked: ["new", name] }), name).toBeNull();
    }
  });

  it("gives a new file's folders the letters the index has them in, where case is ignored", async (context) => {
    let dir = cases.kept(() => {
      const dir = made(texts("src/a", "src/deep/b"), init);
      cases.puts(dir, { "src/new": "n\n", "src/deep/New": "n\n", "src/Sub/x": "x\n", "Own/f": "f\n", Znew: "z\n" });
      return dir;
    });
    context.skip(cases.git(dir, "config", "--default=false", "core.ignoreCase") !== "true", "case tells names apart");
    const renames = true;
    const rows: [asked: GitDiffOptions, says: string[]][] = [
      [{ untracked: ["Src/new"] }, ["A src/new"]],
      [{ untracked: ["Src/new"], folders: ["src"] }, ["A src/new"]],
      [{ untracked: ["Src/new"], pathspecs: ["Src"] }, []],
      [{ untracked: true, folders: ["Src/new"] }, []],
      [{ untracked: true, folders: ["Src", "own/f"] }, []],
      [{ untracked: true, folders: ["src/deep", "Own/f"] }, ["A Own/f", "A src/deep/New"]],
      [{ untracked: ["SRC/Deep/New"], renames }, ["A src/deep/New"]],
    ];
    const check = async () => {
      for (const [asked, says] of rows) {
        expect(await statuses(dir, asked), JSON.stringify(asked)).toEqual(says);
      }
    };
    await check();
    dir = cases.next(dir, (dir) => {
      renameSync(join(dir, "src"), join(dir, "s"));
      renameSync(join(dir, "s"), join(dir, "Src"));
    });
    const src = ["A src/Sub/x", "A src/deep/New", "A src/new"];
    const all = ["A Own/f", "A Znew", ...src];
    rows.splice(
      6,
      1,
      [{ untracked: true, renames }, all],
      [{ untracked: ["."] }, all],
      [{ untracked: ["Src"] }, src],
      [{ untracked: true, folders: ["src"] }, src],
      [{ untracked: true, folders: ["src/Sub", "Znew"] }, ["A Znew", "A src/Sub/x"]],
      [{ untracked: true, pathspecs: ["src/*"] }, src],
      [{ untracked: true, pathspecs: [":!src"] }, ["A Own/f", "A Znew"]],
    );
    await check();
    await cases.expectDiff(dir, { untracked: true, format: "patch" });

    // A file in a submodule's place is one change with it, which a `/` after its name does not ask for
    const taken = cases.kept(() => {
      const dir = made(texts("src/a"), init);
      const commit = cases.git(dir, "rev-parse", "HEAD");
      for (const name of ["src/deep/was", "src/was", "was"]) {
        cases.git(dir, "update-index", "--add", "--cacheinfo", `160000,${commit},${name}`);
      }
      cases.git(dir, "commit", "-qm", "submodules");
      cases.git(dir, "rm", "-q", "--cached", "src/deep/was", "src/was", "was");
      renameSync(join(dir, "src"), join(dir, "s"));
      renameSync(join(dir, "s"), join(dir, "Src"));
      cases.puts(dir, { "Src/deep/was": "w\n", "Src/was": "w\n", was: "w\n" });
      return dir;
    });
    for (const folders of [["src/deep/was/"], ["src/was/", "was/"]]) {
      expect(await statuses(taken, { untracked: true, folders }), folders.join()).toEqual([]);
    }
  });

  it("compares any revision, a merge base, the index and two revisions", async () => {
    let dir = cases.kept(() => {
      const dir = made(texts("f", "sub/g"), init);
      cases.git(dir, "tag", "-am", "t", "base");
      cases.git(dir, "checkout", "-q", "-b", "other");
      cases.puts(dir, { theirs: "o\n" });
      cases.git(dir, "add", "-A");
      cases.git(dir, "commit", "-qm", "theirs");
      cases.git(dir, "checkout", "-q", "main");
      cases.git(dir, "branch", "index", "other"); // a name a ref may have
      cases.puts(dir, { ours: "m\n" });
      cases.git(dir, "add", "-A");
      cases.git(dir, "commit", "-qm", "ours");
      cases.puts(dir, { f: "w\n", staged: "s\n" });
      cases.git(dir, "add", "staged");
      return dir;
    });

    const short = cases.git(dir, "rev-parse", "--short", "other");
    await Promise.all(
      ["HEAD", "@", "HEAD~1", "base", "other", short, "main^{tree}", "refs/heads/other", "index"].map(async (from) => {
        await Promise.all(
          [undefined, INDEX, "main", "other~1"].map(async (to) => {
            await cases.expectDiff(dir, { from, to });
          }),
        );
      }),
    );
    expect(await statuses(dir, { from: "HEAD:sub", to: "base:sub" })).toEqual([]);
    expect(await statuses(dir, {})).toEqual(["M f", "A staged"]);
    expect(await statuses(dir, { from: "other" })).toEqual(["M f", "A ours", "A staged", "D theirs"]);
    const mergeBase = { from: "other", mergeBase: true };
    expect(await statuses(dir, mergeBase)).toEqual(["M f", "A ours", "A staged"]);
    expect(await statuses(dir, { ...mergeBase, to: INDEX })).toEqual(["A ours", "A staged"]);
    expect(await statuses(dir, { ...mergeBase, to: "main" })).toEqual(["A ours"]);
    expect(await statuses(dir, { ...mergeBase, from: "main", to: "other" })).toEqual(["A theirs"]);
    expect(await statuses(dir, { mergeBase: true, to: "other" })).toEqual(["A theirs"]);

    // Nothing git compares: no such name, no commit to start at, no merge base, several
    const none = async (options: GitDiffOptions) => expect(await cases.expectDiff(dir, options)).toBeNull();
    await none({ from: "nowhere" });
    await none({ to: "nowhere" });
    await none({ from: "" });
    await none({ from: cases.git(dir, "rev-parse", "HEAD").replace(/./g, "0") });
    await none({ from: "other^{tree}", mergeBase: true });
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "reset", "-q", "--hard"); // git stash push here ends by SIGSEGV on musl in git 3's formats
      cases.git(dir, "checkout", "-q", "-b", "cross", "main");
      cases.git(dir, "merge", "-q", "-m", "x", "other");
      cases.git(dir, "checkout", "-q", "other");
      cases.git(dir, "merge", "-q", "-m", "y", "main");
    });
    await none({ from: "cross", mergeBase: true });
    await none({ from: "cross", to: "other", mergeBase: true });
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "checkout", "-q", "--orphan", "apart");
      cases.git(dir, "commit", "-qm", "apart");
    });
    await none({ from: "main", mergeBase: true });
  });

  it("fails as git status and git diff do on a diff.orderFile they cannot read: once a list of changes holds one", async () => {
    let dir = cases.kept(() => made({ "a.c": "1\n", "b.h": "1\n" }, init));
    const paths = () => ["a.c", "b.h", "new"].map((name) => join(dir, name));
    const diffs = async (name: string) => (await cases.ask(dir, ["diff", "--name-only", "-z", "--", name])) !== null;
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "diff.orderFile", ".git/none");
    });
    const failed = async () => {
      await cases.expectChanges(dir);
      return cases.repository(dir).changesSync() === null;
    };
    expect(await failed(), "clean").toBe(false);
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { new: "" });
    });
    expect(await failed(), "untracked alone").toBe(false);
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { "a.c": "2\n" });
    });
    expect(await failed(), "changed in the work tree").toBe(true);
    expect([await diffs("a.c"), await diffs("b.h")], "git diff of each").toEqual([false, true]);
    expect(cases.repository(dir).statusSync(paths()), "status").toEqual(["unknown", "clean", "untracked"]);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "add", "a.c");
    });
    expect(await failed(), "staged").toBe(true);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--unset", "diff.orderFile"); // git commit reads it too
      cases.git(dir, "commit", "-qm", "2");
    });
    if (gitIs(52)) {
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "config", "diff.orderFile", ":(optional)a.c/x"); // :(optional) came with git 2.52
      });
      expect(await failed(), "an entry git fails at, clean").toBe(true);
      expect([await diffs("a.c"), await diffs("new")], "git diff of each, at an entry it fails at").toEqual([
        false,
        false,
      ]);
      expect(cases.repository(dir).statusSync(paths()), "status at an entry git fails at").toEqual([
        "unknown",
        "unknown",
        "untracked",
      ]);
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "config", "--unset", "diff.orderFile");
      });
    }

    const unborn = cases.kept(() => {
      const dir = cases.init(...init);
      cases.puts(dir, { "a.c": "1\n" });
      cases.git(dir, "add", "a.c");
      cases.git(dir, "config", "diff.orderFile", ".git/none");
      return dir;
    });
    expect(await cases.expectChanges(unborn), "staged before the first commit").toEqual(["A  a.c"]);

    // A submodule's own: the git status git runs in it fails, and so the one above
    dir = cases.next(dir, (dir) => {
      const source = made({ s: "1\n" }, init);
      cases.git(dir, "submodule", "add", "-q", `../${basename(source)}`, "sub"); // as it is in each copy
      cases.git(dir, "commit", "-qm", "sub");
      cases.git(join(dir, "sub"), "config", "diff.orderFile", ".git/none");
    });
    expect(await failed(), "a submodule's, clean").toBe(false);
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { "sub/s": "2\n" });
    });
    expect(await failed(), "a submodule's, changed in it").toBe(true);
    expect(await diffs("sub"), "git diff of the submodule").toBe(false);
    expect(cases.repository(dir).statusSync([join(dir, "sub")]), "status of the submodule").toEqual(["unknown"]);
  });

  it("orders the changes as diff.orderFile does, in every format, and has no answer where git reads no such file", async () => {
    let dir = cases.kept(() => made({ ...texts("a.c", "b.h", "sub/z.h", "sub/y.c", "m.txt"), old: text("old") }, init));
    const first = cases.git(dir, "rev-parse", "HEAD");
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { "a.c": "2\n", "b.h": "2\n", "sub/z.h": "2\n", "sub/y.c": "2\n", "m.txt": "2\n" });
      renameSync(join(dir, "old"), join(dir, "zz-new"));
      // a comment and an empty line, then patterns whose `*` crosses `/`, and a folder's name for what is in it
      cases.puts(dir, { ".git/ord": "# headers first\n\n*.h\nsub\n", ".git/new-first": "z*\n" });
      cases.git(dir, "config", "diff.orderFile", ".git/ord");
    });
    const every = [...FORMS, { format: "hunks" } as const];
    await cases.expectForms(dir, {}, every);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "add", "-A");
    });
    await cases.expectForms(dir, { to: INDEX }, every);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "commit", "-qm", "2");
    });
    await cases.expectForms(dir, { from: first, to: "HEAD" }, every);
    const two = { from: first, to: "HEAD" } as const;
    expect(await cases.expectDiff(dir, { ...two, format: "name-only" })).toBe(
      "b.h\0sub/z.h\0sub/y.c\0a.c\0m.txt\0old\0zz-new\0",
    );
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "diff.orderFile", ".git/new-first"); // a renamed one by its new name
    });
    expect(await cases.expectDiff(dir, { ...two, format: "name-status", renames: true })).toBe(
      "R100\0old\0zz-new\0M\0a.c\0M\0b.h\0M\0m.txt\0M\0sub/y.c\0M\0sub/z.h\0",
    );
    const named = async (value: string | ((dir: string) => string)) => {
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "config", "diff.orderFile", typeof value === "string" ? value : value(dir));
      });
      return await cases.expectDiff(dir, { ...two, format: "name-only" });
    };
    const ordered = "b.h\0sub/z.h\0sub/y.c\0a.c\0m.txt\0old\0zz-new\0";
    const byName = "a.c\0b.h\0m.txt\0old\0sub/y.c\0sub/z.h\0zz-new\0";
    expect(await named((dir) => join(dir, ".git/ord")), "an absolute path").toBe(ordered);
    expect(await named(":(optional).git/ord"), "optional, there").toBe(ordered);
    expect(await named(":(optional).git/none"), "optional, missing").toBe(byName);
    expect(await named(":(optional)"), "optional, empty").toBe(byName);
    expect(await named(":(optional)a.c/x"), "optional, through a file").toBeNull();
    if (!isWindows) {
      expect(await named("/dev/null"), "the null device: an empty file").toBe(byName);
      expect(await named(":(optional)/dev/null"), "optional, the null device").toBe(byName);
    }
    dir = cases.next(dir, (dir) => {
      symlinkSync("../a.c/x", join(dir, ".git/through"));
      symlinkSync("loop", join(dir, ".git/loop"));
    });
    expect(await named(":(optional).git/through"), "optional, a link through a file").toBeNull();
    expect(await named(":(optional).git/loop"), "optional, a link to itself").toBeNull();
    dir = cases.next(dir, (dir) => {
      symlinkSync("nowhere", join(dir, ".git/dangle"));
    });
    expect(await named(":(optional).git/dangle"), "optional, a link to nothing: missing").toBe(byName);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "diff.orderFile", ".git/ord");
      cases.git(dir, "config", "--add", "diff.orderFile", ":(optional).git/miss");
    });
    expect(await cases.expectDiff(dir, { ...two, format: "name-only" }), "a later optional one missing unsets").toBe(
      byName,
    );
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--unset-all", "diff.orderFile");
    });
    expect(await named(""), "empty").toBeNull();
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "diff.orderFile", ".git/none");
      cases.git(dir, "config", "--add", "diff.orderFile", ".git/ord");
    });
    expect(await cases.expectDiff(dir, { ...two, format: "name-only" }), "an earlier one missing, the last read").toBe(
      ordered,
    );
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--unset-all", "diff.orderFile");
      cases.puts(dir, { ".git/comments": "# none\n\n", ".git/range": "[c-b]*\nsub[/]y*\nsub[/-0]z*\n" });
    });
    expect(await named(".git/comments"), "comments alone").toBe(byName);
    // git's wildmatch: a reversed range is its first character, and a bracket takes a `/` here
    expect(await named(".git/range")).toBe("sub/y.c\0sub/z.h\0a.c\0b.h\0m.txt\0old\0zz-new\0");
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { "~/ord": "*.h\n" }); // read from the top were `~` not the home
    });
    expect(await named("~/ord"), "the home's").toBeNull();
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "diff.orderFile", ".git/none");
    });
    expect(await cases.expectDiff(dir, two), "no such file").toBeNull();
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--unset", "diff.orderFile");
      appendFileSync(join(dir, ".git", "config"), "[diff]\n\torderFile\n");
    });
    expect(await cases.expectDiff(dir, two), "a bare key").toBeNull();
  });

  it("has no answer where git diff refuses a value of its config the answer rests on, and reads past text no key of its own", async () => {
    let dir = cases.kept(() => made(texts("a"), init));
    const every = [...FORMS, { format: "hunks" } as const];
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "diff.orderFile", ".git/none");
    });
    const unchanged = await cases.expectForms(dir, {}, every);
    expect(unchanged, "no change: git reads no order file").toEqual(every.map(() => ""));
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { a: "b\n" });
    });
    const fails = () => cases.askSync(dir, ["diff", "--raw"]);
    const refused = async (why: string) => {
      await Promise.all(
        every.map(async (form) => {
          expect(await cases.expectDiff(dir, form), `${why}: ${JSON.stringify(form)}`).toBeNull();
        }),
      );
    };
    await refused("diff.orderFile=.git/none, a change found");
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--unset", "diff.orderFile");
    });
    const sound = await cases.expectForms(dir, {}, every);
    // The algorithm tells the lines alone
    const uncounted = sound.map((answer, i) => (/numstat|hunks/.test(every[i].format ?? "") ? null : answer));
    const answers = () => every.map((form) => cases.repository(dir).diffSync(form)?.toString() ?? null);
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { ".git/ord": "a\n" });
    });
    for (const earlier of [":(optional)a/x", "~nosuchuserxyz/ord"]) {
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "config", "diff.orderFile", earlier);
        cases.git(dir, "config", "--add", "diff.orderFile", ".git/ord");
      });
      await refused(`an earlier diff.orderFile=${earlier}`);
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "config", "--unset-all", "diff.orderFile");
      });
    }
    dir = cases.next(dir, (dir) => {
      appendFileSync(join(dir, ".git", "config"), "[diff]\n\torderFile\n");
      cases.git(dir, "config", "--add", "diff.orderFile", ".git/ord");
    });
    await refused("an earlier bare diff.orderFile");
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--unset-all", "diff.orderFile");
      cases.git(dir, "config", "diff.algorithm", "foo");
    });
    expect(fails()).toMatchObject({ code: 128, said: expect.stringMatching(/diff\.algorithm/) });
    expect(answers(), "diff.algorithm=foo").toEqual(uncounted);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--add", "diff.algorithm", "myers"); // git dies on the first, wherever it stands
    });
    expect(fails()).toMatchObject({ code: 128, said: expect.stringMatching(/diff\.algorithm/) });
    expect(answers(), "set right later").toEqual(sound);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--unset-all", "diff.algorithm");
      cases.git(dir, "config", "diff.algorithm", "Patience"); // git reads its name in any case
    });
    expect(await cases.expectDiff(dir, {})).toContain("a");
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--unset", "diff.algorithm");
      appendFileSync(join(dir, ".git", "config"), "[diff]\n\talgorithm\n");
    });
    expect(answers(), "a bare diff.algorithm").toEqual(uncounted);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--unset-all", "diff.algorithm");
      cases.puts(dir, { ".git/info/attributes": "a diff=x\n" });
      appendFileSync(join(dir, ".git", "config"), '[diff "x"]\n\tbinary = maybe\n[diff "y"]\n\tbinary = true\n');
    });
    expect(answers(), "a diff.*.binary that is no boolean").toEqual(uncounted);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "--unset", "diff.x.binary");
      rmSync(join(dir, ".git", "info", "attributes"));
    });
    for (const key of ["submodule", "orderFile"]) {
      dir = cases.next(dir, (dir) => {
        appendFileSync(join(dir, ".git", "config"), `[diff]\n\t${key}\n`);
      });
      await refused(`a bare diff.${key}`);
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "config", "--unset-all", `diff.${key}`);
      });
    }
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { "q[": "1\n", ".git/brackets": "q[\n" });
      cases.git(dir, "add", "q[");
      cases.git(dir, "config", "diff.orderFile", ".git/brackets");
    });
    expect(await cases.expectDiff(dir, { format: "name-only" }), "an unclosed bracket matches nothing").toBe("a\0q[\0");
    const { now, own } = cases.nextOf(dir, (dir) => {
      cases.git(dir, "config", "--unset", "diff.orderFile");
      const own = readFileSync(join(dir, ".git", "config"), "latin1");
      appendFileSync(join(dir, ".git", "config"), "[broken\n");
      return { now: dir, own };
    });
    dir = now;
    expect(fails(), "a config git cannot parse").toMatchObject({
      code: 128,
      said: expect.stringMatching(/bad config line/),
    });
    for (const form of every) {
      expect(cases.repository(dir).diffSync(form), `a config git cannot parse: ${JSON.stringify(form)}`).toBeNull();
    }
    dir = cases.next(dir, (dir) => {
      writeFileSync(join(dir, ".git", "config"), own, "latin1");
      appendFileSync(join(dir, ".git", "config"), Buffer.from([...Buffer.from("[user]\n\tname = "), 0xe9, 0x0a]));
    });
    expect(await cases.expectForms(dir, {}, every), "Latin-1 in user.name").not.toContain(null);
  });

  it("has no answer for the formats that count where the git on PATH does not tell where the system's config is", async () => {
    let dir = cases.kept(() => {
      const dir = made(texts("a"), init);
      cases.puts(dir, { a: "b\n", ".git/tools/git": "#!/bin/sh\nexit 1\n" });
      chmodSync(`${dir}/.git/tools/git`, 0o755);
      return dir;
    });
    const forms: GitDiffOptions[] = [...FORMS, { format: "hunks" }, { format: "patch" }];
    const every = [...forms, ...forms.map((form) => ({ ...form, algorithm: "myers" as const }))];
    // only the formats that count read that file: the others answer as git with no system file
    const tools = () => `${dir}/.git/tools`; // a script, which may run any git
    const unknown = new GitRepository({
      root: dir,
      env: { ...cases.env, PATH: tools(), GIT_CONFIG_NOSYSTEM: undefined },
    });
    for (const form of every) {
      const known = cases.repository(dir).diffSync(form);
      expect(unknown.diffSync(form), `system config unknown: ${JSON.stringify(form)}`).toEqual(
        /numstat|hunks|patch/.test(form.format ?? "") ? null : known,
      );
    }
    // The user's diff.algorithm is read after the system's file, but a core.bigFileThreshold there still counts
    const long = "123456789012\n";
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, {
        a: long,
        ".git/user": "[diff]\n\talgorithm = myers\n",
        ".git/system": "[core]\n\tbigFileThreshold = 10\n",
        ".git/tools/git": `#!/bin/sh\nexport GIT_CONFIG_SYSTEM="${dir}/.git/system"\nexec git "$@"\n`,
      });
    });
    const user = { ...cases.env, GIT_CONFIG_NOSYSTEM: undefined, GIT_CONFIG_GLOBAL: `${dir}/.git/user` };
    const said = await cases.ask(dir, ["diff", "--numstat"], { ...user, GIT_CONFIG_SYSTEM: `${dir}/.git/system` });
    expect(said?.toString()).toBe("-\t-\ta\n");
    const set = new GitRepository({ root: dir, env: { ...user, PATH: tools() } });
    for (const format of ["numstat", "raw-numstat", "hunks", "patch"] as const) {
      expect(set.diffSync({ format }), `a system config unknown that sets more: ${format}`).toBeNull();
      expect(set.diffSync({ format, algorithm: "myers" }), `beside algorithm: ${format}`).toBeNull();
    }
  });

  it("has all the index holds as added before the first commit, and no answer for the work tree", async () => {
    let dir = cases.kept(() => {
      const dir = cases.init(...init);
      cases.puts(dir, { x: "x\n", y: "y\n" });
      cases.git(dir, "add", "x");
      return dir;
    });
    const said = await cases.ask(dir, ["diff", "--cached", "--raw", "--no-abbrev", "-z"]);
    expect(said!.toString()).toMatch(/ A\0x\0$/);
    expect(cases.repository(dir).diffSync({ to: INDEX })).toEqual(said);
    expect(await cases.expectDiff(dir, { from: "HEAD", to: INDEX })).toBeNull();
    expect(await cases.expectDiff(dir, {})).toBeNull();
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { x: "xx\n" });
    });
    expect(await unstaged(dir)).toEqual(["M x"]);
    expect(cases.repository(dir).diffSync({ to: INDEX, mergeBase: true })).toBeNull();

    // a full id names no ref: git diff answers it whatever HEAD is
    const { now, id } = cases.nextOf(dir, (dir) => {
      const id = cases.git(dir, "commit-tree", cases.git(dir, "write-tree").trim(), "-m", "apart").trim();
      return { now: dir, id };
    });
    dir = now;
    expect(await cases.expectDiff(dir, { from: id, untracked: true })).toMatch(/ A\0y\0$/);
  });

  it("answers as git diff, which reads no status.showUntrackedFiles, where git status refuses it", async () => {
    let dir = cases.kept(() => {
      const dir = made(texts("a"), init);
      cases.puts(dir, { a: "changed\n" });
      return dir;
    });
    for (const value of ["bogus", "true"]) {
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "config", "status.showUntrackedFiles", value);
      });
      expect(await cases.expectDiff(dir, {}), value).toMatch(/ M\0a\0$/);
    }
  });

  it("answers for a file a required filter fails to convert as long as its content is not needed", async () => {
    const attributes = "*.up filter=up\n*.t text\n*.bin -text\n";
    // A copy, for one GitRepository to answer in through the changes
    const dir = cases.copied(
      cases.kept(() => {
        const dir = made({ ".gitattributes": attributes, "a.up": "a\n", "a.t": "1\n2\n", "a.bin": "1\r\n" }, init);
        cases.git(dir, "config", "filter.up.clean", "tr a-z A-Z");
        cases.puts(dir, { "b.up": "b\n", "b.t": "1\r\n", "b.bin": "2\r\n" });
        return dir;
      }),
    );
    const listed = () => cases.keepAnswers(() => statuses(dir, { untracked: true }));
    const compared = () => cases.keepAnswers(() => cases.expectDiff(dir, { untracked: true, renames: true }));
    expect(await listed()).toEqual(["A b.bin", "A b.t", "A b.up"]);
    await compared();

    const repository = cases.repository(dir);
    rmSync(join(dir, "a.bin"));
    expect(await listed()).toEqual(["D a.bin", "A b.bin", "A b.t", "A b.up"]);
    appendFileSync(join(dir, ".git/config"), '[filter "up"]\n\tclean = false\n\trequired = true\n');
    expect(repository.diffSync({ untracked: true, renames: true })).toBeNull();
    rmSync(join(dir, "b.up"));
    await compared();
    cases.puts(dir, { "a.up": "aa\n" });
    expect(repository.diffSync()).toBeNull();
  });

  it("reads the attributes from the tree GIT_ATTR_SOURCE names, and fails as git where it names nothing", async () => {
    const dir = cases.kept(() => {
      const dir = made({ a: "1\n2\n", b: "1\n", ".gitattributes": "a -diff\n" }, init);
      cases.git(dir, "tag", "c1");
      cases.git(dir, "rm", "-q", ".gitattributes");
      cases.git(dir, "commit", "-q", "-m", "c2");
      cases.puts(dir, { a: "1\n3\n", b: "2\n" }); // of the same size: git reads them
      cases.git(dir, "add", "b");
      return dir;
    });
    const rows: readonly (readonly [source: string, numstat: string | null])[] = [
      ["c1", "-\t-\ta\x001\t1\tb\0"], // a binary by c1's .gitattributes, on disk no more
      ["c1^{tree}", "-\t-\ta\x001\t1\tb\0"],
      ["HEAD", "1\t1\ta\x001\t1\tb\0"],
      ["nosuch", null],
      ["", null],
    ];
    for (const [source, numstat] of rows) {
      const asked = { env: { ...cases.env, GIT_ATTR_SOURCE: source } };
      expect(await cases.expectDiff(dir, { format: "numstat" }, asked), source).toBe(numstat);
      await cases.expectDiff(dir, { to: INDEX, format: "numstat" }, asked);
      await cases.expectDiff(dir, { from: "c1", to: "HEAD", format: "hunks" }, asked);
      await cases.expectChanges(dir, undefined, asked);
      if (numstat === null) {
        // git reads a, whose stat is not its entry's, and so fails; b only where its stat is racy
        expect(cases.repository(dir, asked.env).statusSync([`${dir}/a`])).toEqual(["unknown"]);
      } else {
        await cases.expectSame(dir, ["a", "b"], asked.env);
      }
    }
  });

  it("reads the attributes from the tree attr.tree names, in a bare repository too", async () => {
    let dir = cases.kept(() => cases.repo({ "t.txt": "1\n" }));
    const { now, bare } = cases.nextOf(dir, (dir) => {
      cases.puts(dir, { ".gitattributes": "*.c binary\n", "a.c": "x\n", "t.txt": "2\n" });
      cases.commit(dir);
      const bare = `${dir}.git`;
      cases.git(cases.dir, "clone", "-q", "--bare", dir, bare);
      cases.git(bare, "config", "attr.tree", "HEAD");
      return { now: dir, bare };
    });
    dir = now;
    const two = { from: "HEAD~1", to: "HEAD", format: "numstat" } as const;
    expect(await cases.expectDiff(bare, two)).toBe("1\t0\t.gitattributes\0-\t-\ta.c\x001\t1\tt.txt\0");
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "attr.tree", "HEAD~1"); // no .gitattributes there: a.c is text
      cases.puts(dir, { "a.c": "y\n" });
    });
    expect(await cases.expectDiff(dir, two)).toBe("1\t0\t.gitattributes\x001\t0\ta.c\x001\t1\tt.txt\0");
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBe("1\t1\ta.c\0");
  });

  it.skipIf(isWindows)("gives null where only git can tell", async () => {
    let dir = cases.kept(() => made({ ...texts("a", "b"), "s/c": "c\n" }, init));
    const ask = (env: Record<string, string> = {}, options?: GitDiffOptions) =>
      cases
        .repository(dir, { ...cases.env, ...env })
        .diffSync(options)
        ?.toString() ?? null;
    expect(ask()).toBe("");
    for (const name of ["GIT_REFERENCE_BACKEND", "GIT_REPLACE_REF_BASE"]) {
      expect(ask({ [name]: "x" }), name).toBeNull();
    }
    const id = cases.git(dir, "rev-parse", "HEAD");
    expect(ask({ GIT_GRAFT_FILE: "x" })).toBe("");
    expect(ask({ GIT_REFERENCE_BACKEND: "x" }, { from: id })).toBeNull();
    expect(ask({ GIT_REFERENCE_BACKEND: "x" }, { from: id, to: INDEX })).toBeNull(); // git knows no such format
    expect(ask({ GIT_REFERENCE_BACKEND: "files" }, { from: id, to: id })).toBe("");
    expect(cases.repository(join(dir, ".git")).diffSync()).toBeNull();

    const whole = dir; // no state is made of the next, as a copy of a FIFO waits for its writer
    dir = cases.next(dir, (dir) => {
      rmSync(join(dir, "a"));
      fifo(join(dir, "a"));
    });
    expect(await cases.expectDiff(dir, {})).toMatch(/ M\0a\0$/);
    expect(ask({}, { format: "numstat" })).toBeNull(); // git cannot read it
    dir = whole;
    dir = cases.next(dir, (dir) => {
      rmSync(join(dir, "a"));
      cases.git(dir, "checkout", "-q", "--", "a");
    });
    expect(ask()).toBe("");
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "update-index", "--split-index");
    });
    expect(await cases.expectDiff(dir, {})).toBe(""); // a split index is read as a whole one
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "update-index", "--no-split-index");
    });
    expect(ask()).toBe("");
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "replace", "HEAD", cases.git(dir, "commit-tree", "-m", "r", "HEAD^{tree}"));
    });
    expect(ask()).toBe("");
    expect(ask({ GIT_NO_REPLACE_OBJECTS: "1" })).toBe("");
    // in a SHA-256 repository, 40 digits: the length of a SHA-1 id
    const short = id.slice(0, id.length === 64 ? 40 : 20);
    expect(await cases.expectDiff(dir, { from: short, to: INDEX })).toBe("");
    expect(ask({ GIT_GRAFT_FILE: "x" }, { from: short, to: INDEX })).toBe("");
  });

  it.skipIf(isWindows)("takes a FIFO over an empty file for one, unless diff.autoRefreshIndex is false", async () => {
    const withFifo = (refresh?: string) =>
      cases.kept(() => {
        const dir = made({ ...texts("a"), e: "" }, init);
        if (refresh !== undefined) {
          cases.git(dir, "config", "diff.autoRefreshIndex", refresh);
        }
        rmSync(join(dir, "e"));
        fifo(join(dir, "e"));
        return dir;
      });
    expect(await cases.expectDiff(withFifo(), {})).toBe(""); // of no size, empty to git, which compares them
    // its stat alone tells
    expect(await cases.expectDiff(withFifo("false"), {})).toMatch(/^:100644 100644 \w+ 0+ M\0e\0$/);
  });

  it("answers the same for many files, several calls at once, and writes nothing", async () => {
    const numbers = Array.from({ length: 400 }, (_, i) => i);
    const files = Object.fromEntries(numbers.map((i) => [`d${i % 20}/f${i}`, text(`file ${i}`)]));
    let dir = cases.kept(() => {
      const dir = made(files, init, true);
      for (const i of numbers) {
        const name = join(dir, `d${i % 20}/f${i}`);
        if (i % 4 === 0) {
          const moved = join(dir, `moved${i % 3}/g${i}`);
          mkdirSync(dirname(moved), { recursive: true });
          renameSync(name, moved);
          appendFileSync(moved, i % 8 === 0 ? "" : "more\n");
        } else if (i % 4 === 1) {
          appendFileSync(name, "more\n");
        }
      }
      return dir;
    });
    const index = join(dir, ".git/index");
    const before = [readFileSync(index), lstatSync(index, { bigint: true }).mtimeNs];
    const options = { untracked: true, renames: true };
    const kinds = new Map<string, number>();
    for (const line of await statuses(dir, options)) {
      const kind = line.slice(0, 2);
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    expect(kinds).toEqual(new Map(Object.entries({ R1: 50, R0: 50, "M ": 100 })));
    const expected = await cases.diff(dir, options);
    const repository = cases.repository(dir);
    const answers = await Promise.all(numbers.slice(0, 8).map(() => repository.diff(options)));
    expect(answers.map((answer) => answer?.toString("latin1"))).toEqual(answers.map(() => expected));
    expect([readFileSync(index), lstatSync(index, { bigint: true }).mtimeNs]).toEqual(before);
  });
});

describe("GitRepository.diff, its arguments", () => {
  it("throws a TypeError for a from or a to of another kind", async () => {
    const repository = new GitRepository({ root: cases.dir });
    for (const to of [1, true, [], {}, { index: false }, { index: "x" }]) {
      // @ts-expect-error deliberate wrong type
      expect(() => repository.diffSync({ to }), JSON.stringify(to)).toThrow(TypeError);
    }
    for (const from of [1, true, [], {}, { index: false }]) {
      // @ts-expect-error deliberate wrong type
      expect(() => repository.diffSync({ from }), JSON.stringify(from)).toThrow(TypeError);
    }
    for (const beside of [{ to: "HEAD" }, { to: INDEX }, { mergeBase: true }, { untracked: true }]) {
      expect(() => repository.diffSync({ from: INDEX, ...beside }), JSON.stringify(beside)).toThrow(TypeError);
    }
    for (const untracked of ["new", 1, {}, [1]]) {
      // @ts-expect-error deliberate wrong type
      expect(() => repository.diffSync({ untracked }), JSON.stringify(untracked)).toThrow(TypeError);
    }
    // @ts-expect-error deliberate wrong type
    await expect(repository.diff({ from: 1 })).rejects.toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.diffSync("HEAD")).toThrow(TypeError);
  });
});
