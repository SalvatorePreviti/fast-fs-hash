/** diffRecords() against what git prints for the same sides. */

import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync, utimesSync } from "node:fs";

import type { GitDiffFile, GitDiffRecords, GitDiffRecordsOptions } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, GitCases, INDEX } from "./_git-cases";
import { gitRecords, markUntracked, withoutText } from "./_git-diff-records";
import type { Tree } from "./_git-trees";
import { changed, indented, link, program, submodule, text, treesIn } from "./_git-trees";

const cases = new GitCases("git-diff-records");

afterAll(() => cases.clean());

/** What git lists as untracked, a repository's name ending in `/`. */
const othersOf = (dir: string): string[] =>
  cases.git(dir, "ls-files", "-z", "--others", "--exclude-standard").split("\0").slice(0, -1);

/** What git prints for the options, as records. */
async function git(dir: string, options: GitDiffRecordsOptions): Promise<GitDiffRecords> {
  const forms = ["raw", "numstat", "patch"] as const;
  const [raw, numstat, patch] = await Promise.all(forms.map((format) => cases.diff(dir, { ...options, format })));
  expect(patch, cases.failure).not.toBeNull();
  const records = gitRecords(raw!, numstat!, patch!);
  return options.untracked ? markUntracked(records, othersOf(dir).join("\0")) : records;
}

/** Expects what git says of the untracked files apart: its diff without them, and each it lists as a file added whole;
 *  the repositories named. */
async function expectApart(dir: string): Promise<GitDiffRecords> {
  const tracked = withoutText(await git(dir, { renames: true }));
  const others = othersOf(dir);
  const whole = (path: string): GitDiffFile => {
    const content = readFileSync(`${dir}/${path}`, "utf8");
    const binary = content.includes("\0");
    const newCount = binary ? 0 : content.split("\n").length - 1;
    const run = { oldStart: 0, oldCount: 0, newStart: 1, newCount };
    const text = { textStart: 0, textEnd: 0 };
    const hunks = newCount === 0 ? [] : [{ ...run, heading: "", runs: [run], moved: null, ...text }];
    const modes = { oldMode: 0, newMode: 0o100644 };
    return { status: "A", path, oldPath: null, ...modes, binary, untracked: true, unread: false, hunks, ...text };
  };
  const files = [...tracked.files, ...others.filter((name) => !name.endsWith("/")).map((name) => whole(name))];
  const says = {
    files: files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))),
    nested: others.filter((name) => name.endsWith("/")),
    text: null,
  };
  const options = { renames: true, untracked: true, untrackedApart: true };
  expect(cases.repository(dir).diffRecordsSync(options)).toEqual(says);
  expect(await cases.repository(dir).diffRecords(options)).toEqual(says);
  return says;
}

/** `files` as git status has them, a letter and the name. */
const statusOf = (files: readonly GitDiffFile[]): string[] =>
  files.map((file) => (file.untracked ? "?" : file.status) + file.path);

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
  function between(dir: string, from: Tree, to: Tree): { from: string; to: string } {
    const [old, now] = treesIn(cases, dir, from, to);
    return { from: old!, to: now! };
  }

  /** The one repository every row reads or goes on from; `sides`: two trees that hold every file of KINDS. */
  const made = () =>
    cases.shared(`kinds ${format.join(" ")}`, () => {
      const dir = cases.init(...format);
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
      return { dir, sides: between(dir, side(0), side(1)) };
    });
  /** What `change` gives of the next state of {@link made}, for the row that runs. */
  const after = <T>(change: (dir: string) => T): T => cases.nextOf(made(), (now) => change(now.dir));

  it.each(Object.entries(KINDS))("a file %s", async (kind, held) => {
    const { dir, sides } = made();
    const folders = Object.keys(held);
    const renames = kind.startsWith("renamed");
    for (const context of [0, 1, 3, Infinity]) {
      const files = await expectRecords(dir, { ...sides, folders, renames, context });
      expect(files).toHaveLength(renames ? 3 : folders.length);
    }
  });

  it("every file, in the order of the names or of diff.orderFile, and those a filter lists", async () => {
    const { dir, sides } = made();
    expect((await expectRecords(dir, sides)).length).toBeGreaterThan(30);
    await expectRecords(dir, { ...sides, renames: true, filter: "RT" });
    await expectRecords(dir, { ...sides, renames: true, srcPrefix: "a b/", dstPrefix: 'b"/' });
    const withOrder = after((dir) => {
      cases.puts(dir, { ".git/order": "to-*\nm*\n" });
      cases.git(dir, "config", "diff.orderFile", ".git/order");
      return dir;
    });
    const ordered = await expectRecords(withOrder, sides);
    expect(ordered[0]!.path).toBe("to-link");
  });

  it("no file, and an empty text, where nothing changed", async () => {
    const { dir, sides } = made();
    const repository = cases.repository(dir);
    const same = { from: sides.from, to: sides.from };
    expect(await repository.diffRecords({ ...same, text: true })).toEqual({
      files: [],
      nested: [],
      text: Buffer.alloc(0),
    });
    expect(repository.diffRecordsSync(same)).toEqual({ files: [], nested: [], text: null });
    // of a kind no file is
    expect(repository.diffRecordsSync({ ...sides, filter: "U*", text: true })).toEqual({
      files: [],
      nested: [],
      text: Buffer.alloc(0),
    });
  });

  it("more renames than diff.renameLimit asks for", async () => {
    const names = ["a", "b", "c", "d"];
    const files = (prefix: string, edited: number): Tree =>
      Object.fromEntries(
        names.map((name) => [prefix + name, text(indented(20).map((line, i) => name + (i === edited) + line))]),
      );
    const { dir, two } = after((dir) => {
      cases.git(dir, "config", "diff.renameLimit", "2");
      return { dir, two: between(dir, files("old-", -1), files("new-", 5)) };
    });
    expect(cases.git(dir, "diff", "--raw", "-M", two.from, two.to), "git's own limit").not.toMatch(/ R\d/);
    const renamed = await expectRecords(dir, { ...two, renames: true });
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
    const { dir, two } = after((dir) => ({ dir, two: between(dir, { f: old! }, { f: now! }) }));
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
    const { dir, from, to } = after((dir) => {
      const entry = Buffer.from(`100644 blob ${cases.blob(dir, "1\n")}\tcaf\xe9\0`, "latin1");
      const [from, to] = ["", entry].map((entries) => cases.gitIn(dir, entries, "mktree", "-z"));
      return { dir, from, to };
    });
    const files = await expectRecords(dir, { from: from!, to: to! });
    expect(files.map((file) => file.path)).toEqual(["caf\u{fffd}"]);
  });

  it("lines found by histogram and by patience", async () => {
    const block = Array.from({ length: 12 }, (_, i) => `a line long enough to be told moved, ${i}`);
    const old = text(["a", ...block, ..."a a a b a a a".split(" ")]);
    const now = text([..."a a a a b a".split(" "), ...block, "a"]);
    for (const algorithm of ["histogram", "patience"]) {
      const { dir, options } = cases.kept(() => {
        const dir = cases.init(...format);
        const [from, to] = treesIn(cases, dir, { f: old }, { f: now });
        cases.git(dir, "config", "diff.algorithm", algorithm);
        return { dir, options: { from: from!, to: to! } };
      });
      await expectRecords(dir, options);
      const [file] = await expectRecords(dir, { ...options, context: 0 });
      expect(file!.hunks!.length).toBeGreaterThan(1);
    }
  });

  it("a file unmerged in the index", async () => {
    const { dir, from } = after((dir) => {
      const from = between(dir, { a: "1\n", "un merged": "1\n" }, {}).from;
      const id = cases.blob(dir, "2\n");
      const stages = [1, 2, 3].map((stage) => `100644 ${id} ${stage}\tun merged\n`).join("");
      cases.gitIn(dir, `100644 ${id} 0\ta\n${stages}`, "update-index", "--index-info");
      return { dir, from };
    });
    const files = await expectRecords(dir, { from, to: INDEX });
    expect(files.map((file) => [file.status, file.path, file.hunks.length])).toEqual([
      ["M", "a", 1],
      ["U", "un merged", 0],
    ]);
  });

  it("a heading only git finds is null, and the text with it; all else is told", async () => {
    const late = (last: string) => "name\n" + changed(20) + last;
    const both = (last: string): Tree => ({ "f.x": late(last), "g.cpp": late(last) });
    // A copy, for one GitRepository to answer in before and after its config changes
    const { dir, from } = cases.copied(
      after((dir) => {
        const { from, to } = between(dir, both("a\n"), { ...both("b\n"), "new.cpp": "1\n" });
        cases.puts(dir, { ".git/info/attributes": "*.cpp diff=tex\n" });
        cases.git(dir, "read-tree", to);
        return { dir, from };
      }),
    );
    const options = { from, to: INDEX };
    const repository = cases.repository(dir);
    const [plain, driven, added] = withoutText(await cases.keepAnswers(() => git(dir, options))).files;
    const untold = { ...driven!, hunks: driven!.hunks.map((hunk) => ({ ...hunk, heading: null })) };
    expect(plain!.hunks[0]!.heading).toBe("name");
    for (const asked of [{ ...options, text: true }, options]) {
      expect(await repository.diffRecords(asked)).toEqual({ files: [plain, untold, added], nested: [], text: null });
    }
    expect(repository.diffSync({ ...options, format: "patch" })).toBeNull();
    appendFileSync(`${dir}/.git/config`, '[diff "default"]\n\txfuncname = ^x\n');
    expect(repository.diffRecordsSync(options), "lines counted under diff.default").toBeNull();
  });

  it("the work tree's: untracked, gone, converted, and none whose stat alone changed", async () => {
    const rules = ".gitattributes";
    let dir = cases.kept(() => {
      const dir = cases.repo(
        { [rules]: "*.txt text eol=crlf\n", edited: changed(20), gone: "1\n", stat: "1\n", "to.txt": changed(20) },
        ...format,
      );
      rmSync(`${dir}/gone`);
      const crlf = changed(20, 3).replaceAll("\n", "\r\n");
      cases.puts(dir, { edited: changed(20, 3), "to.txt": crlf, untracked: changed(20, 5), other: "o\n" });
      const later = new Date(Date.now() + 5000);
      utimesSync(`${dir}/stat`, later, later);
      return dir;
    });
    for (const refresh of ["true", "false"]) {
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "config", "diff.autoRefreshIndex", refresh);
      });
      for (const [untracked, renames, says] of [
        [true, false, ["edited", "gone", "other", "to.txt", "untracked"]],
        [["untracked"], true, ["edited", "gone", "to.txt", "untracked"]],
      ] as const) {
        const files = await expectRecords(dir, { untracked, renames });
        expect(files.map((file) => file.path)).toEqual(says);
      }
    }
    dir = cases.next(dir, (dir) => {
      const id = cases.git(dir, "rev-parse", "HEAD:edited");
      cases.git(dir, "rm", "-q", "--cached", "edited");
      cases.gitIn(dir, [1, 2, 3].map((n) => `100644 ${id} ${n}\tedited\n`).join(""), "update-index", "--index-info");
    });
    const files = await expectRecords(dir, { from: INDEX });
    expect(files.map((file) => `${file.status} ${file.path} ${file.hunks.length}`)).toEqual([
      "U edited 0",
      "M edited 1",
      "D gone 1",
      "M to.txt 1",
    ]);
  });

  it("the untracked files apart, as git status has them: beside what had the name, no rename's, repositories named", async () => {
    const dir = cases.kept(() => {
      const before = { dropped: changed(9), edited: changed(9), gone: changed(20), module: "1\n", moved: changed(30) };
      const dir = cases.repo({ ...before, "mixed/a": "1\n", "old.log": "log\n" }, ...format);
      cases.git(dir, "update-index", "--cacheinfo", `160000,${cases.git(dir, "rev-parse", "HEAD")},module`);
      cases.git(dir, "commit", "-qm", "module");
      cases.git(dir, "rm", "-q", "--cached", "dropped", "edited", "module", "old.log");
      cases.git(dir, "mv", "moved", "to");
      rmSync(`${dir}/gone`);
      cases.puts(dir, {
        ".git/info/exclude": "*.log\n",
        edited: changed(9, 3),
        empty: "",
        held: "1\n",
        intended: "1\n",
      });
      cases.puts(dir, {
        moved: changed(8),
        now: changed(20),
        "out.log": "1\n",
        "nested/in": "1\n",
        "unborn/in": "1\n",
      });
      cases.puts(dir, { "mixed/b": "1\n", "mixed/repo/in": "1\n", nul: "\0\n" });
      cases.git(dir, "add", "held");
      cases.git(dir, "add", "--intent-to-add", "intended");
      for (const name of ["nested", "unborn", "mixed/repo"]) {
        cases.git(`${dir}/${name}`, "init", "-q", ...format);
      }
      cases.commit(`${dir}/nested`);
      return dir;
    });
    const { files, nested } = await expectApart(dir);
    expect(statusOf(files)).toEqual(
      "Ddropped ?dropped Dedited ?edited ?empty Dgone Aheld Aintended ?mixed/b Dmodule ?module ?moved ?now ?nul Dold.log Rto".split(
        " ",
      ),
    );
    expect(nested).toEqual(["mixed/repo/", "nested/", "unborn/"]);
    const says = cases.git(dir, "--no-optional-locks", "status", "--porcelain=v2", "-uall").split("\n");
    expect(says.filter((line) => line.startsWith("? ")).map((line) => line.slice(2))).toEqual(
      [...files.filter((file) => file.untracked).map((file) => file.path), ...nested].sort(),
    );
    const repository = cases.repository(dir);
    for (const [options, listed] of [
      [{ untracked: ["dropped", "now"], folders: ["dropped", "gone"] }, "Ddropped ?dropped Dgone"],
      [{ pathspecs: ["mo*"] }, "Dmodule ?module Dmoved ?moved"],
      // What git diff lists, and ls-files --others does not
      [{ pathspecs: ["module/"] }, "Dmodule"],
      [{ untracked: ["module"], pathspecs: ["module/"] }, "Dmodule"],
      [{ untracked: ["module"], folders: ["module/"] }, "Dmodule"],
      [{ filter: "D" }, "Ddropped Dedited Dgone Dmodule Dmoved Dold.log"],
    ] as const) {
      const told = repository.diffRecordsSync({ untracked: true, untrackedApart: true, ...options });
      expect(statusOf(told!.files), JSON.stringify(options)).toEqual(listed.split(" "));
    }
    // As after git add --intent-to-add, the mark on a rename's new side too
    const added = repository.diffRecordsSync({ untracked: ["now", "nested"], renames: true })!;
    expect(added.nested).toEqual([]);
    expect(
      added.files.filter((file) => file.untracked).map((file) => [file.status, file.oldPath, file.path, file.newMode]),
    ).toEqual([
      ["A", null, "nested", 0o160000],
      ["R", "gone", "now", 0o100644],
    ]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an untracked file the user may not read, apart: named as unread, the rest told",
    () => {
      const dir = cases.kept(() => {
        const dir = cases.repo({ a: "1\n" }, ...format);
        cases.puts(dir, { a: "2\n", empty: "", unread: "1\n", z: "1\n" });
        chmodSync(`${dir}/unread`, 0);
        return dir;
      });
      expect(cases.git(dir, "--no-optional-locks", "status", "--porcelain")).toBe(" M a\n?? empty\n?? unread\n?? z");
      const repository = cases.repository(dir);
      for (const text of [false, true]) {
        const told = repository.diffRecordsSync({ untracked: true, untrackedApart: true, text })!;
        expect(told.files.map((file) => [file.path, file.untracked, file.unread, file.hunks.length])).toEqual([
          ["a", false, false, 1],
          ["empty", true, false, 0],
          ["unread", true, true, 0],
          ["z", true, false, 1],
        ]);
        const [, , unread, last] = told.files;
        expect([unread!.textEnd, text]).toEqual([unread!.textStart, text]);
        const part = told.text?.subarray(last!.textStart, last!.textEnd).toString();
        expect(part?.startsWith("diff --git a/z b/z\n") ?? !text).toBe(true);
      }
      expect(repository.diffRecordsSync({ untracked: true }), "as git diff fails").toBeNull();
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an untracked file in a folder the user may list and not enter, apart: named as unread, a plain file by its mode",
    () => {
      const dir = cases.repo({ a: "1\n" }, ...format);
      cases.puts(dir, { "d/f": "1\n", z: "1\n" });
      chmodSync(`${dir}/d`, 0o444);
      try {
        expect(cases.git(dir, "status", "--porcelain", "-uall")).toBe("?? d/f\n?? z");
        const told = cases.repository(dir).diffRecordsSync({ untracked: true, untrackedApart: true });
        expect(told?.files.map((file) => [file.path, file.untracked, file.unread, file.newMode])).toEqual([
          ["d/f", true, true, 0o100644],
          ["z", true, false, 0o100644],
        ]);
      } finally {
        chmodSync(`${dir}/d`, 0o755);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "the work tree's, of a file a filter converts and one changed meanwhile",
    async () => {
      const dir = cases.copied(
        cases.kept(() => {
          const dir = cases.repo({ ".gitattributes": "*.x filter=x\n", a: "1\n" }, ...format);
          const changes = "if [ -e .git/go ]; then rm .git/go; rm a; ln -s none a; fi; tr a-z A-Z";
          cases.git(dir, "config", "filter.x.clean", changes);
          cases.puts(dir, { "z.x": "z\n" });
          cases.git(dir, "add", "--intent-to-add", "z.x");
          cases.puts(dir, { a: "2\n", ".git/go": "" });
          return dir;
        }),
      );
      const during = cases.repository(dir).diffRecordsSync({ text: true });
      expect(existsSync(`${dir}/.git/go`), "the change is still to come").toBe(false);
      expect(during).toEqual(await cases.keepAnswers(() => git(dir, {})));
      const files = await cases.keepAnswers(() => expectRecords(dir, {}));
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
    [{ untrackedApart: true }, "diffRecords: untrackedApart takes untracked too"],
    [{ untrackedApart: true, untracked: false }, "diffRecords: untrackedApart takes untracked too"],
    [{ context: "1" }, "diffRecords: context must be a number"],
    [{ srcPrefix: 1 }, "diffRecords: srcPrefix must be a string with no NUL and no slash in front"],
    [{ srcPrefix: "/a/" }, "diffRecords: srcPrefix must be a string with no NUL and no slash in front"],
    [{ dstPrefix: "b\0" }, "diffRecords: dstPrefix must be a string with no NUL and no slash in front"],
    [{ folders: [], pathspecs: [] }, "expected folders or pathspecs, not both"],
  ] as const) {
    // @ts-expect-error deliberate wrong types
    expect(() => repository.diffRecordsSync(options)).toThrow(new TypeError(says));
    // @ts-expect-error deliberate wrong types
    await expect(repository.diffRecords(options)).rejects.toThrow(new TypeError(says));
  }
});
