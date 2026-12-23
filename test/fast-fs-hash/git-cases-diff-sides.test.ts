import { chmodSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { GitDiffOptions } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases, INDEX } from "./_git-cases";

const cases = new GitCases("git-cases-diff-sides");

afterAll(() => cases.clean());

const FORMS: readonly GitDiffOptions[] = [
  { format: "raw" },
  { format: "name-status" },
  { format: "numstat" },
  { format: "raw-numstat" },
  { format: "hunks" },
  { format: "patch" },
];

/** Every file of `dir` but git's own as old as `seconds`: git then trusts the stat its index takes of it. */
function age(dir: string, seconds = 1_600_000_000): void {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (entry.isFile() && !`${file.replaceAll("\\", "/")}/`.includes("/.git/")) {
      utimesSync(file, seconds, seconds);
    }
  }
}

/** Expects git's answer in each of FORMS for `options`, and gives it, one per form. */
const every = (dir: string, options: GitDiffOptions = {}, root = dir) =>
  cases.expectForms(dir, options, FORMS, { root });

/** git diff --cached of no revision, in raw, numstat or name-status, as GitRepository.diff to the index writes it. */
const cached = async (dir: string, flags: readonly string[]) =>
  (await cases.ask(dir, ["diff", "--cached", ...flags, "--no-abbrev", "-z", "--no-renames"]))?.toString() ?? null;

describe("GitRepository.diff against the index without a revision", () => {
  it("compares the index with nothing where HEAD names a commit git finds nowhere, as git diff --cached does", async () => {
    const dir = cases.keptRepo({ a: "1\n", "s/b": "2\n" }, (dir) => {
      writeFileSync(join(dir, ".git/refs/heads/main"), `${"1234567890".repeat(4)}\n`);
      cases.puts(dir, { c: "3\n" });
      cases.git(dir, "add", "c");
    });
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
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, { a: "1\n" });
      cases.git(dir, "add", "a");
      return dir;
    });
    const repository = cases.repository(dir);
    const git = await cached(dir, ["--raw"]);
    expect(git).toMatch(/^:000000 100644 0{40} \w{40} A\0a\0$/);
    expect(repository.diffSync({ to: INDEX })?.toString()).toBe(git);
    expect(await cached(dir, ["--raw", "--merge-base"])).toBeNull(); // no HEAD to take a merge base of
    expect(repository.diffSync({ to: INDEX, mergeBase: true })).toBeNull();
  });
});

describe("GitRepository.diff against the work tree: what git lists", () => {
  it("lists a file whose stat alone changed where diff.autoRefreshIndex is false, of no id, counted as no change", async () => {
    const dir = cases.repo({ a: "a\n", b: "b\n", c: "c\n" });
    cases.puts(dir, { b: "x\n" });
    age(dir);
    cases.git(dir, "add", "b");
    cases.git(dir, "update-index", "--refresh");
    utimesSync(join(dir, "a"), 1_600_000_100, 1_600_000_100); // its content HEAD's, its stat another
    utimesSync(join(dir, "b"), 1_600_000_100, 1_600_000_100); // its content the index's
    expect((await every(dir))[1]).toBe("M\0b\0");
    cases.git(dir, "config", "diff.autoRefreshIndex", "false");
    const [raw, names, numstat, , hunks] = await every(dir);
    expect(raw).toMatch(/^:100644 100644 \w+ 0{40} M\0a\0:100644 100644 \w+ 0{40} M\0b\0$/);
    expect(names).toBe("M\0a\0M\0b\0");
    expect(numstat).toBe("1\t1\tb\0");
    expect(hunks).toBe("M\0a\0M\0b\0@@ -1 +1 @@\n");
    await every(dir, { renames: true, untracked: true });
    expect((await every(dir, { to: INDEX }))[1]).toBe("M\0b\0"); // the index alone: no stat

    // Before a file whose name git quotes in its patch: the hunks are that file's
    const quoted = cases.repo({ a: "a\n", é: "e\n" });
    cases.puts(quoted, { é: "x\n" });
    age(quoted);
    cases.git(quoted, "update-index", "-q", "--refresh");
    utimesSync(join(quoted, "a"), 1_600_000_100, 1_600_000_100);
    cases.git(quoted, "config", "diff.autoRefreshIndex", "false");
    const named = Buffer.from("é").toString("latin1");
    expect((await every(quoted))[4]).toBe(`M\0a\0M\0${named}\0@@ -1 +1 @@\n`);
  });

  it("reads no file to compare where diff.autoRefreshIndex is false, its conversion one only git can tell", async () => {
    const dir = cases.keptRepo({ f: "f\n", g: "g\n" }, (dir) => {
      age(dir);
      cases.git(dir, "update-index", "-q", "--refresh");
      utimesSync(join(dir, "f"), 1_600_000_100, 1_600_000_100);
      rmSync(join(dir, "g"));
      cases.puts(dir, { ".git/info/attributes": "f working-tree-encoding\n" }); // set with no name: git stops at it
      cases.git(dir, "config", "diff.autoRefreshIndex", "false");
    });
    expect(await cases.expectDiff(dir, { format: "numstat", filter: "D" })).toBe("0\t1\tg\0");
  });

  it("takes a file past core.bigFileThreshold for binary unread where diff.autoRefreshIndex is false", async () => {
    const lines = (line: string, count: number) => line.repeat(count);
    const dir = cases.repo({ f: lines("a\n", 20), g: lines("a\n", 20) });
    cases.git(dir, "config", "core.bigFileThreshold", "16");
    cases.puts(dir, { f: lines("b\n", 20), g: lines("b\n", 21) }); // f of the same size
    age(dir);
    utimesSync(join(dir, "f"), 1_600_000_100, 1_600_000_100);
    utimesSync(join(dir, "g"), 1_600_000_100, 1_600_000_100);
    // both sides of one size: git compares them, and counts what it read
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBe("20\t20\tf\0-\t-\tg\0");
    cases.git(dir, "config", "diff.autoRefreshIndex", "false");
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBe("-\t-\tf\0-\t-\tg\0");
  });

  it("lists a file added with --intent-to-add then marked unchanged as the index has it, whatever is on disk", async () => {
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      const dir = cases.repo({ a: "1\n", gone: "g\n" });
      cases.puts(dir, { empty: "", full: "x\n" });
      cases.git(dir, "add", "-N", "empty", "full");
      cases.git(dir, "rm", "-q", "--cached", "gone");
      cases.git(dir, "add", "-N", "gone"); // over HEAD's file
      cases.git(dir, "update-index", flag, "empty", "full", "gone");
      const [raw, , numstat] = await every(dir);
      expect(raw, flag).toMatch(
        / e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 A\0empty\0.* e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 A\0full\0.* M\0gone\0$/,
      );
      expect(numstat, flag).toBe("0\t0\tempty\x000\t0\tfull\x000\t1\tgone\0");
      await every(dir, { renames: true });
    }
  });
});

describe("GitRepository.diff against the work tree: a submodule's text", () => {
  /** A repository holding the submodule s at the second of two commits of its own; gives it and the commits. */
  function holding(): { dir: string; first: string; second: string } {
    const inner = cases.repo({ x: "1\n" });
    const first = cases.git(inner, "rev-parse", "HEAD");
    cases.puts(inner, { x: "2\n" });
    cases.git(inner, "commit", "-qam", "2");
    const second = cases.git(inner, "rev-parse", "HEAD");
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "s");
    cases.git(dir, "commit", "-qm", "s");
    return { dir, first, second };
  }

  it("counts no line of one checked out at HEAD's commit while the index has another, and shows its changes inside", async () => {
    const { dir, first } = holding();
    cases.git(dir, "update-index", "--cacheinfo", `160000,${first},s`);
    const raw = (await every(dir))[0];
    expect(raw).toMatch(/^:160000 160000 \w+ 0{40} M\0s\0$/);
    expect(await every(dir)).toEqual([raw, "M\0s\0", "", raw, "M\0s\0", ""]);
    cases.puts(dir, { "s/x": "dirty\n" });
    // each form asked of git alone: beside -p, git --numstat counts the patch's -dirty line
    const alone = await Promise.all(FORMS.map((form) => cases.expectDiff(dir, form)));
    expect(alone).toEqual([raw, "M\0s\0", "", raw, "M\0s\0@@ -1 +1 @@\n", expect.stringMatching(/-dirty\n$/)]);
  });

  it("ends the text of one with changes of its own in -dirty, against which git counts a file of that text", async () => {
    const inner = cases.repo({ x: "1\n" });
    const commit = cases.git(inner, "rev-parse", "HEAD");
    const dir = cases.repo({ a: "1\n", s: `Subproject commit ${commit}-dirty\n` });
    cases.git(dir, "rm", "-q", "--cached", "s");
    rmSync(join(dir, "s"));
    cases.git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "s");
    cases.puts(dir, { "s/x": "dirty\n" });
    expect((await every(dir))[2]).toMatch(/\x000\t0\ts\0$/);
    expect((await every(dir, { to: INDEX }))[2]).toMatch(/\x001\t1\ts\0$/);
    cases.puts(dir, { "s/x": "1\n" });
    expect((await every(dir))[2]).toMatch(/\x001\t1\ts\0$/);
  });
});

describe("GitRepository.diff: what it reads to judge content", () => {
  it("reads attributes of no folder where there is no work tree: a bare repository, or one asked from inside its .git", async () => {
    const dir = cases.repo({ "a.c": "1\n2\n", "t.txt": "1\n" });
    cases.puts(dir, { "a.c": "1\n3\n", "t.txt": "2\n", ".gitattributes": "*.c -diff\n" });
    cases.git(dir, "add", "-A");
    cases.git(dir, "commit", "-qm", "2");
    const bare = `${dir}-bare`;
    cases.git(cases.dir, "clone", "-q", "--bare", dir, bare);
    for (const root of [bare, `${dir}/.git`]) {
      expect((await every(root, { from: "HEAD~1", to: "HEAD" }))[2], root).toBe(
        "1\t0\t.gitattributes\x001\t1\ta.c\x001\t1\tt.txt\0",
      );
      mkdirSync(`${root}/info`, { recursive: true });
      writeFileSync(`${root}/info/attributes`, "*.txt -diff\n");
      expect((await every(root, { from: "HEAD~1", to: "HEAD" }))[2], root).toBe(
        "1\t0\t.gitattributes\x001\t1\ta.c\0-\t-\tt.txt\0",
      );
      await every(root, { from: "HEAD~1", to: "HEAD", renames: true });
    }
  });

  it("has no answer where a driver an attribute names may be set in a system config it cannot tell", async () => {
    const dir = cases.repo({
      "a.x": "1\r\n2\r\n3\r\n4\r\n5\r\n",
      "a.y": "1\r\n2\r\n3\r\n4\r\n5\r\n",
      ".gitattributes": "*.x diff=foo\n*.y diff\n",
    });
    for (const name of ["a.x", "a.y"]) {
      rmSync(join(dir, name));
    }
    cases.puts(dir, { "b.x": "1\r\n2\r\n3\r\n4\r\n6\r\n" });
    cases.git(dir, "add", "-A");
    cases.puts(dir, { ".git/tools/git": "#!/bin/sh\nexit 1\n" });
    chmodSync(`${dir}/.git/tools/git`, 0o755);
    const unknown = { ...cases.env, PATH: `${dir}/.git/tools`, GIT_CONFIG_NOSYSTEM: undefined }; // a script tells none
    const told = (await every(dir, { renames: true }))[0];
    expect(told).toMatch(/ R\d+\0a\.x\0b\.x\0/);
    expect(cases.repository(dir, unknown).diffSync({ renames: true })).toBeNull();
    cases.git(dir, "config", "diff.foo.binary", "false"); // a later file than the system's says
    await every(dir, { renames: true });
    expect(cases.repository(dir, unknown).diffSync({ renames: true })?.toString()).toBe(told);
  });
});

describe("GitRepository.diff: where git reads a side's content", () => {
  it("reads the file on disk for the index's blob where its stat stands and nothing converts it now", async () => {
    const dir = cases.init();
    cases.git(dir, "config", "core.autocrlf", "true");
    cases.puts(dir, { "b.c": "1\r\n2\r\n3\r\n", "d.c": "1\r\n2\r\n3\r\n4\r\n" });
    cases.git(dir, "add", "-A");
    cases.git(dir, "commit", "-qm", "1");
    cases.git(dir, "mv", "d.c", "e.c");
    cases.puts(dir, { "b.c": "1\r\n2\r\nX\r\n", "e.c": "1\r\n2\r\n3\r\nY\r\n" });
    cases.git(dir, "commit", "-qam", "2");
    age(dir);
    cases.git(dir, "update-index", "--refresh");
    for (const to of [undefined, INDEX]) {
      expect((await every(dir, { from: "HEAD~1", to }))[2]).toMatch(/^1\t1\tb\.c\0/); // converted: the blob
    }
    cases.puts(dir, { ".gitattributes": "*.c -text\n" }); // checked out as CRLF, stored as LF
    for (const to of [undefined, INDEX]) {
      const [, , numstat, , hunks] = await every(dir, { from: "HEAD~1", to });
      expect(numstat).toMatch(/^3\t3\tb\.c\0/);
      expect(hunks).toMatch(/^M\0b\.c\0@@ -1,3 \+1,3 @@\n/);
      await every(dir, { from: "HEAD~1", to, renames: true });
    }
    expect((await every(dir, { from: "HEAD~1", to: "HEAD" }))[2]).toMatch(/^1\t1\tb\.c\0/); // no index there
  });

  it("counts in a sparse checkout what git reads alike from the file or the blob", async () => {
    const dir = cases.keptRepo({ a: "1\n", b: "1\n" }, (dir) => {
      cases.puts(dir, { a: "2\n" });
      cases.git(dir, "commit", "-qam", "2");
      age(dir);
      cases.git(dir, "update-index", "--refresh");
      cases.puts(dir, { b: "3\n" });
      cases.git(dir, "config", "core.sparseCheckout", "true");
      cases.puts(dir, { ".git/info/sparse-checkout": "/*\n" });
    });
    expect((await every(dir, { from: "HEAD~1" }))[2]).toBe("1\t1\ta\x001\t1\tb\0");
    await every(dir, { from: "HEAD~1", to: INDEX, renames: true });
  });
});

describe("GitRepository.diff: what each git diff reads", () => {
  it("answers where git diff refuses a value that decides no answer, or only another reads the index", async () => {
    const dir = cases.repo({ a: "1\n" });
    cases.puts(dir, { a: "2\n" });
    cases.git(dir, "commit", "-qam", "2");
    cases.puts(dir, { a: "3\n" });
    cases.git(dir, "add", "a");
    cases.puts(dir, { a: "4\n" });
    const revisions = { from: "HEAD~1", to: "HEAD" };
    const changed = /^:100644 100644 \w+ \w+ M\0a\0$/;
    const sound = [await cases.expectDiff(dir, {}), await cases.expectDiff(dir, { to: INDEX })];
    const answers = () => [{}, { to: INDEX }].map((asked) => cases.repository(dir).diffSync(asked)?.toString());
    cases.git(dir, "config", "core.preloadIndex", "nonsense"); // git diff of the work tree alone reads it
    expect(await cases.expectDiff(dir, revisions)).toMatch(changed);
    expect(await cases.expectDiff(dir, { to: INDEX })).toMatch(changed);
    expect(() => cases.git(dir, "diff", "HEAD")).toThrow(/preloadindex/i);
    expect(answers()).toEqual(sound);
    cases.git(dir, "config", "--unset", "core.preloadIndex");
    cases.git(dir, "config", "index.threads", "nonsense"); // what reads the index reads it
    expect(await cases.expectDiff(dir, revisions)).toMatch(changed);
    expect(() => cases.git(dir, "diff", "--cached")).toThrow(/index\.threads/);
    expect(answers()).toEqual(sound);
    cases.git(dir, "config", "--unset", "index.threads");
    cases.git(dir, "config", "status.renameLimit", "nonsense"); // git status alone reads it
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBe("1\t1\ta\0");
    cases.git(dir, "config", "--unset", "status.renameLimit");
    writeFileSync(join(dir, ".git/index"), "no index"); // git diff of two revisions reads none
    expect(await cases.expectDiff(dir, revisions)).toMatch(changed);
  });

  it("counts a file past what it holds at once, the blob's and the file git reads for the index's", async () => {
    const big = Array.from({ length: 2_700_000 }, (_, i) => `line ${String(i).padStart(7, "0")}\n`).join(""); // 35 MB
    const dir = cases.keptRepo({ big }, (dir) => {
      cases.puts(dir, { big: `${big}more\n` });
      cases.git(dir, "add", "big");
      age(dir);
      cases.git(dir, "update-index", "-q", "--refresh");
    });
    expect(await cases.expectDiff(dir, { to: INDEX, format: "numstat" })).toBe("1\t0\tbig\0");
  });
});
