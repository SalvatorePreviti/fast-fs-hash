/** diffRecords() against what git prints for the same sides. */

import { existsSync, rmSync, utimesSync } from "node:fs";

import type { GitDiffFile, GitDiffRecords, GitDiffRecordsOptions } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, GitCases, INDEX } from "./_git-cases";
import { gitRecords, withoutText } from "./_git-diff-records";
import type { Tree } from "./_git-trees";
import { changed, indented, link, program, submodule, text, treesIn } from "./_git-trees";

const cases = new GitCases("git-diff-records");

afterAll(() => cases.clean());

/** What git prints for the options, as records. */
async function git(dir: string, options: GitDiffRecordsOptions): Promise<GitDiffRecords> {
  const forms = ["raw", "numstat", "patch"] as const;
  const [raw, numstat, patch] = await Promise.all(forms.map((format) => cases.diff(dir, { ...options, format })));
  expect(patch, cases.failure).not.toBeNull();
  return gitRecords(raw!, numstat!, patch!);
}

/** Expects git's records, by both methods, with the text and without, and gives its files. */
async function expectRecords(dir: string, options: GitDiffRecordsOptions): Promise<readonly GitDiffFile[]> {
  const says = await git(dir, options);
  const repository = cases.repository(dir);
  const why = JSON.stringify(options);
  expect(repository.diffRecordsSync({ ...options, text: true }), why).toEqual(says);
  expect(await repository.diffRecords({ ...options, text: true }), why).toEqual(says);
  expect(repository.diffRecordsSync(options), why).toEqual(withoutText(says));
  expect(await repository.diffRecords(options), why).toEqual(withoutText(says));
  return says.files;
}

type Side = Tree[string] | undefined;

const nul = Buffer.from("a\0\n");
/** Past the bytes git looks at for a NUL. */
const far = "  far\n".repeat(1500);

/** Files by what is claimed of them, each with its text on both sides, undefined for none; a submodule's commit by its
 *  one digit. */
const KINDS: Readonly<Record<string, Readonly<Record<string, readonly [Side, Side]>>>> = {
  "of another kind, its two parts in one": {
    "binary-to-link": [nul, link("t")],
    "link-to-binary": [link("t"), nul],
    "to-link": ["1\n2\n", link("1")],
    "to-program": [link("t"), program("1\n")],
    "to-submodule": ["1\n", submodule("1")],
  },
  "with no line end": {
    both: ["a\nb\nc", "a\nB\nc"],
    "both-last": ["a\nb", "a\nc"],
    "new-end": ["a\nb\n", "a\nb"],
    "old-end": ["a\nb", "a\nb\n"],
    one: ["", "a"],
  },
  "of a name git quotes, or marks for its space": {
    "a b": ["1\n", "2\n"],
    "new\nline": [undefined, "1\n"],
    'quote" b': ["1\n", undefined],
    "tab\t": ["1\n", "2\n"],
    "é 中": ["1\n", "2\n"],
  },
  "with hunks near and far, and their headings": {
    edited: [text(["é()", ...indented(80)]), text(["é()", ...indented(80).filter((_, i) => i % 9 !== 0)])],
    named: ["name\n" + changed(40), "name\n" + changed(40, 9, 10, 17, 30)],
    nul: [far + "na\0me\n" + changed(20), far + "na\0me\n" + changed(20, 9)],
  },
  "with no lines: a mode, empty, binary; and a submodule": {
    added: [undefined, ""],
    "added-binary": [undefined, nul],
    binary: [nul, "b\0"],
    deleted: [program(""), undefined],
    mode: ["1\n", program("1\n")],
    "mode-text": ["1\n", program("2\n")],
    module: [submodule("1"), submodule("2")],
  },
  "renamed: as it is, edited, of another mode, binary": {
    "a-was": [changed(20), undefined],
    "b-was": [changed(30), undefined],
    "c-was": [Buffer.from("\0" + changed(40)), undefined],
    "x-now": [undefined, Buffer.from("\0" + changed(40, 12))],
    "y-now": [undefined, program(changed(30, 12))],
    "z-now": [undefined, changed(20)],
  },
};

describe.each(BOTH_FORMATS)("the records of a diff are git's, in %s:", (_, format) => {
  let dir = "";
  /** Two trees that hold every file of KINDS. */
  let sides = { from: "", to: "" };

  function between(from: Tree, to: Tree): { from: string; to: string } {
    const [old, now] = treesIn(cases, dir, from, to);
    return { from: old!, to: now! };
  }

  beforeAll(() => {
    dir = cases.init(...format);
    const size = cases.blob(dir, "").length;
    const files = Object.values(KINDS).flatMap((kind) => Object.entries(kind));
    const side = (at: 0 | 1): Tree =>
      Object.fromEntries(
        files.flatMap(([name, { [at]: file }]) => {
          if (file === undefined) {
            return [];
          }
          const moved = typeof file === "object" && "mode" in file && file.mode === "160000";
          return [[name, moved ? submodule(file.text.toString().repeat(size)) : file]];
        }),
      );
    sides = between(side(0), side(1));
  });

  it.each(Object.entries(KINDS))("a file %s", async (kind, held) => {
    const folders = Object.keys(held);
    const renames = kind.startsWith("renamed");
    for (const context of [0, 1, 3, Infinity]) {
      const files = await expectRecords(dir, { ...sides, folders, renames, context });
      expect(files).toHaveLength(renames ? 3 : folders.length);
    }
  });

  it("every file, in the order of the names or of diff.orderFile, and those a filter lists", async () => {
    expect((await expectRecords(dir, sides)).length).toBeGreaterThan(30);
    await expectRecords(dir, { ...sides, renames: true, filter: "RT" });
    cases.puts(dir, { ".git/order": "to-*\nm*\n" });
    cases.git(dir, "config", "diff.orderFile", ".git/order");
    const ordered = await expectRecords(dir, sides);
    cases.git(dir, "config", "--unset", "diff.orderFile");
    expect(ordered[0]!.path).toBe("to-link");
  });

  it("no file, and an empty text, where nothing changed", async () => {
    const repository = cases.repository(dir);
    const same = { from: sides.from, to: sides.from };
    expect(await repository.diffRecords({ ...same, text: true })).toEqual({ files: [], text: Buffer.alloc(0) });
    expect(repository.diffRecordsSync(same)).toEqual({ files: [], text: null });
    // of a kind no file is
    expect(repository.diffRecordsSync({ ...sides, filter: "U*", text: true })).toEqual({
      files: [],
      text: Buffer.alloc(0),
    });
  });

  it("more renames than diff.renameLimit asks for", async () => {
    const names = ["a", "b", "c", "d"];
    const files = (prefix: string, edited: number): Tree =>
      Object.fromEntries(
        names.map((name) => [prefix + name, text(indented(20).map((line, i) => name + (i === edited) + line))]),
      );
    const two = between(files("old-", -1), files("new-", 5));
    cases.git(dir, "config", "diff.renameLimit", "2");
    expect(cases.git(dir, "diff", "--raw", "-M", two.from, two.to), "git's own limit").not.toMatch(/ R\d/);
    const renamed = await expectRecords(dir, { ...two, renames: true });
    cases.git(dir, "config", "--unset", "diff.renameLimit");
    expect(renamed.map((file) => [file.status, file.oldPath, file.path])).toEqual(
      names.map((name) => ["R", `old-${name}`, `new-${name}`]),
    );
  });

  it("lines found as -U0 finds them for no context, else as --numstat counts them", async () => {
    const same = Array.from({ length: 50 }, () => "}");
    const ten = (prefix: string) => indented(10).map((line) => prefix + line);
    const [old, now] = ["op", "nm"].map(([first, last]) =>
      text([...same, ...ten(first!), "}", ...ten(last!), ...indented(4000)]),
    );
    const two = between({ f: old! }, { f: now! });
    const added = async (context: number) => {
      const files = await expectRecords(dir, { ...two, context });
      return files
        .flatMap((file) => file.hunks.flatMap((hunk) => hunk.runs))
        .reduce((sum, run) => sum + run.newCount, 0);
    };
    const counted = Number.parseInt((await cases.diff(dir, { ...two, format: "numstat" }))!, 10);
    expect(await added(1)).toBe(counted);
    expect(await added(0)).not.toBe(counted);
  });

  it("a name that is no UTF-8 has U+FFFD for each bad byte", async () => {
    const entry = Buffer.from(`100644 blob ${cases.blob(dir, "1\n")}\tcaf\xe9\0`, "latin1");
    const [from, to] = ["", entry].map((entries) => cases.gitIn(dir, entries, "mktree", "-z"));
    const files = await expectRecords(dir, { from: from!, to: to! });
    expect(files.map((file) => file.path)).toEqual(["caf\u{fffd}"]);
  });

  it("a file unmerged in the index", async () => {
    const from = between({ a: "1\n", "un merged": "1\n" }, {}).from;
    const id = cases.blob(dir, "2\n");
    const stages = [1, 2, 3].map((stage) => `100644 ${id} ${stage}\tun merged\n`).join("");
    cases.gitIn(dir, `100644 ${id} 0\ta\n${stages}`, "update-index", "--index-info");
    const files = await expectRecords(dir, { from, to: INDEX });
    expect(files.map((file) => [file.status, file.path, file.hunks.length])).toEqual([
      ["M", "a", 1],
      ["U", "un merged", 0],
    ]);
  });

  it("a heading only git finds is null, and the text with it; all else is told", async () => {
    const late = (last: string) => "name\n" + changed(20) + last;
    const both = (last: string): Tree => ({ "f.x": late(last), "g.cpp": late(last) });
    const { from, to } = between(both("a\n"), { ...both("b\n"), "new.cpp": "1\n" });
    cases.puts(dir, { ".git/info/attributes": "*.cpp diff=tex\n" });
    cases.git(dir, "read-tree", to);
    const options = { from, to: INDEX };
    const repository = cases.repository(dir);
    const [plain, driven, added] = withoutText(await git(dir, options)).files;
    const untold = { ...driven!, hunks: driven!.hunks.map((hunk) => ({ ...hunk, heading: null })) };
    expect(plain!.hunks[0]!.heading).toBe("name");
    for (const asked of [{ ...options, text: true }, options]) {
      expect(await repository.diffRecords(asked)).toEqual({ files: [plain, untold, added], text: null });
    }
    expect(repository.diffSync({ ...options, format: "patch" })).toBeNull();
    cases.git(dir, "config", "diff.default.xfuncname", "^x");
    expect(repository.diffRecordsSync(options), "lines counted under diff.default").toBeNull();
    cases.git(dir, "config", "--unset", "diff.default.xfuncname");
    cases.puts(dir, { ".git/info/attributes": "" });
  });

  it("the work tree's: untracked, gone, converted, and none whose stat alone changed", async () => {
    const rules = ".gitattributes";
    const made = cases.repo(
      { [rules]: "*.txt text eol=crlf\n", edited: changed(20), gone: "1\n", stat: "1\n", "to.txt": changed(20) },
      ...format,
    );
    rmSync(`${made}/gone`);
    const crlf = changed(20, 3).replaceAll("\n", "\r\n");
    cases.puts(made, { edited: changed(20, 3), "to.txt": crlf, untracked: changed(20, 5), other: "o\n" });
    const later = new Date(Date.now() + 5000);
    utimesSync(`${made}/stat`, later, later);
    for (const refresh of ["true", "false"]) {
      cases.git(made, "config", "diff.autoRefreshIndex", refresh);
      for (const [untracked, renames, says] of [
        [true, false, ["edited", "gone", "other", "to.txt", "untracked"]],
        [["untracked"], true, ["edited", "gone", "to.txt", "untracked"]],
      ] as const) {
        const files = await expectRecords(made, { untracked, renames });
        expect(files.map((file) => file.path)).toEqual(says);
      }
    }
    const id = cases.git(made, "rev-parse", "HEAD:edited");
    cases.git(made, "rm", "-q", "--cached", "edited");
    cases.gitIn(made, [1, 2, 3].map((n) => `100644 ${id} ${n}\tedited\n`).join(""), "update-index", "--index-info");
    const files = await expectRecords(made, { from: INDEX });
    expect(files.map((file) => `${file.status} ${file.path} ${file.hunks.length}`)).toEqual([
      "U edited 0",
      "M edited 1",
      "D gone 1",
      "M to.txt 1",
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "the work tree's, of a file a filter converts and one changed meanwhile",
    async () => {
      const made = cases.repo({ ".gitattributes": "*.x filter=x\n", a: "1\n" }, ...format);
      const changes = "if [ -e .git/go ]; then rm .git/go; rm a; ln -s none a; fi; tr a-z A-Z";
      cases.git(made, "config", "filter.x.clean", changes);
      cases.puts(made, { "z.x": "z\n" });
      cases.git(made, "add", "--intent-to-add", "z.x");
      cases.puts(made, { a: "2\n", ".git/go": "" });
      const during = cases.repository(made).diffRecordsSync({ text: true });
      expect(existsSync(`${made}/.git/go`), "the change is still to come").toBe(false);
      expect(during).toEqual(await git(made, {}));
      const files = await expectRecords(made, {});
      expect(files.map((file) => [file.status, file.path])).toEqual([
        ["T", "a"],
        ["A", "z.x"],
      ]);
    },
  );
});

it("refuses a wrong option under its own name", async () => {
  const repository = cases.repository(cases.dir);
  for (const [options, says] of [
    [{ from: 1 }, "diffRecords: from must be a revision or { index: true }"],
    [{ from: INDEX, untracked: true }, "diffRecords: from { index: true } takes no to, no mergeBase and no untracked"],
    [{ to: {} }, "diffRecords: to must be a revision or { index: true }"],
    [{ filter: "Q" }, "diffRecords: no such filter: Q"],
    [{ context: "1" }, "diffRecords: context must be a number"],
    [{ folders: [], pathspecs: [] }, "expected folders or pathspecs, not both"],
  ] as const) {
    // @ts-expect-error deliberate wrong types
    expect(() => repository.diffRecordsSync(options)).toThrow(new TypeError(says));
    // @ts-expect-error deliberate wrong types
    await expect(repository.diffRecords(options)).rejects.toThrow(new TypeError(says));
  }
});
