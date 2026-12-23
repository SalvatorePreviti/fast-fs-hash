/** diff()'s "patch" format against the command its documentation names, byte for byte. */

import {
  appendFileSync,
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";

import type { GitDiffOptions } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, FORMATS, GitCases, INDEX } from "./_git-cases";
import type { Tree } from "./_git-trees";
import { changed, indented, link, program, submodule, text, treesIn } from "./_git-trees";

const cases = new GitCases("git-diff-patch");

afterAll(() => cases.clean());

/** A repository of the commits of `states`, and their ids, for one row to read. */
const made = (format: readonly string[], ...states: Tree[]) =>
  cases.kept(() => {
    const dir = cases.init(...format);
    return { dir, ids: treesIn(cases, dir, ...states) };
  });

/** The text of a config that has `value` for `key`. */
function configText(key: string, value: string): string {
  const [section, ...names] = key.split(".");
  const name = names.pop();
  return `[${section}${names.length > 0 ? ` "${names.join(".")}"` : ""}]\n\t${name} = ${value}\n`;
}

/** Expects git's patch, and gives it. */
async function patchOf(dir: string, options: GitDiffOptions = {}): Promise<string> {
  const said = await cases.expectDiff(dir, { ...options, format: "patch" });
  expect(said, cases.failure).not.toBeNull();
  return said!;
}

/** Expects git's patch from one tree to another, and gives it. */
function between(format: readonly string[], from: Tree, to: Tree, options: GitDiffOptions = {}): Promise<string> {
  const { dir, ids } = made(format, from, to);
  return patchOf(dir, { ...options, from: ids[0]!, to: ids[1]! });
}

const linesOf = (patch: string): string[] => patch.split("\n");
const headsOf = (patch: string): string[] => linesOf(patch).filter((line) => line.startsWith("@@"));

describe.each(BOTH_FORMATS)("a patch between two trees is git's, in %s:", (_, format) => {
  /** A commit's id in this format, of one digit. */
  const commit = (digit: string): string => digit.repeat(format.includes("--object-format=sha256") ? 64 : 40);

  it("names quoted where git quotes them, with a tab after one that has a space", async () => {
    const names = ["a b", "tab\t", 'quote" b', "back\\slash", "\x01\x07\x1f\x7f", "é 中"];
    const every = (content: string) => Object.fromEntries(names.map((name) => [name, content]));
    const patch = await between(
      format,
      { ...every("1\n"), "old é\t": changed(20) },
      { ...every("2\n"), 'new "\n': changed(20, 3) },
      { renames: true },
    );
    expect(linesOf(patch)).toEqual(
      expect.arrayContaining([
        "--- a/a b\t",
        '+++ "b/tab\\t"',
        '+++ "b/quote\\" b"\t',
        '--- "a/\\001\\a\\037\\177"',
        'rename to "new \\"\\n"',
        Buffer.from("+++ b/é 中\t").toString("latin1"),
      ]),
    );
  });

  it("files added, deleted and empty, modes, links, submodules and changes of kind", async () => {
    const nul = Buffer.from("a\0\n");
    const patch = await between(
      format,
      {
        deleted: "1\n",
        "deleted-binary": nul,
        "deleted-empty": "",
        emptied: "1\n",
        filled: "",
        link: link("t"),
        "link-to-binary": link("t"),
        mode: "1\n",
        "mode-binary": nul,
        "mode-text": "1\n",
        "mode-text-binary": nul,
        submodule: submodule(commit("1")),
        "submodule-deleted": submodule(commit("1")),
        "to-link": "1\n",
        "to-submodule": "1\n",
        "x-binary": nul,
      },
      {
        added: "1\n",
        "added-binary": nul,
        "added-empty": "",
        "added-link": link("t"),
        "added-program": program("1\n"),
        emptied: "",
        filled: "1\n",
        link: link("t2"),
        "link-to-binary": nul,
        mode: program("1\n"),
        "mode-binary": program(nul),
        "mode-text": program("2\n"),
        "mode-text-binary": program("b\0"),
        submodule: submodule(commit("2")),
        "submodule-added": submodule(commit("1")),
        "to-link": link("1\n"),
        "to-submodule": submodule(commit("1")),
        "x-binary": "b\0",
      },
    );
    const sections = patch.split(/^(?=diff --git )/m);
    expect(sections.filter((section) => section.startsWith("diff --git a/to-link "))).toHaveLength(2);
    expect(sections.find((section) => section.startsWith("diff --git a/mode "))).toBe(
      "diff --git a/mode b/mode\nold mode 100644\nnew mode 100755\n",
    );
    expect(patch).toContain("\nBinary files a/x-binary and b/x-binary differ\n");
  });

  it("files renamed: as they are, edited, binary, and of another mode", async () => {
    const half = (lines: string) => Buffer.from(lines + "\0" + changed(20));
    const patch = await between(
      format,
      { "as is": "as is\n", b: changed(20), c: half("c"), d: half("d"), e: "e\n" + changed(20) },
      {
        "z is": "as is\n",
        "b 2": changed(20, 7),
        c2: half("c"),
        d2: half("dd"),
        e2: program("e\n" + changed(20, 3)),
      },
      { renames: true },
    );
    expect(linesOf(patch).filter((line) => line.startsWith("rename to "))).toHaveLength(5);
    expect(patch).toMatch(
      /new mode 100755\nsimilarity index \d\d%\nrename from e\nrename to e2\nindex \w+\.\.\w+\n---/,
    );
  });

  it("a text with no line end: the old one, the new one, both, and that alone changed", async () => {
    const pairs: Record<string, [string, string]> = {
      both: ["a\nb\nc", "a\nB\nc"],
      "both-last": ["a\nb", "a\nc"],
      new: ["a\nb\n", "a\nb"],
      "new-more": ["a\n", "a\nb"],
      old: ["a\nb", "a\nb\n"],
      "old-more": ["a\nb", "a\n"],
      one: ["", "a"],
    };
    const side = (at: 0 | 1) => Object.fromEntries(Object.entries(pairs).map(([name, pair]) => [name, pair[at]]));
    const { dir, ids } = made(format, side(0), side(1));
    for (const context of [0, 1, 3]) {
      const patch = await patchOf(dir, { from: ids[0]!, to: ids[1]!, context });
      expect(linesOf(patch).filter((line) => line === "\\ No newline at end of file")).toHaveLength(
        context === 0 ? 7 : 8,
      );
    }
  });

  it("changes apart twice the lines of context in one hunk, one line more in two", async () => {
    const lines = indented(80);
    // unchanged lines between: 6, 7, 2, 3, 0 with a line added, then up to the last line
    const edited = [0, 7, 15, 18, 22, 40, 79];
    const to = lines.flatMap((line, i) => (edited.includes(i) ? ["  new" + i] : i === 60 ? [line, "  more"] : [line]));
    const { dir, ids } = made(format, { f: text(lines), g: "1\n" }, { f: text(to), g: "1\n2\n" });
    const [old, now] = ids;
    const hunks: number[] = [];
    for (const context of [0, 1, 3, 1000, Infinity]) {
      hunks.push(headsOf(await patchOf(dir, { from: old!, to: now!, context })).length);
    }
    expect(hunks).toEqual([9, 8, 6, 2, 2]);
    const repository = cases.repository(dir);
    const asked = (context?: number) => repository.diffSync({ from: old!, to: now!, format: "patch", context });
    expect(asked(1.9)).toEqual(asked(1));
    expect(asked(-1)).toEqual(asked(0));
    expect(asked()).toEqual(asked(3));
    expect(() => asked(NaN)).toThrow(TypeError);
  });

  it("lines found as -U0 finds them for no context, else as --numstat does, over the equal end too", async () => {
    const same = Array.from({ length: 50 }, () => "}");
    const ten = (prefix: string) => indented(10).map((line) => prefix + line);
    const sides = ["op", "nm"].map(([first, last]) =>
      text([...same, ...ten(first!), "}", ...ten(last!), ...indented(4000)]),
    );
    const removed = (patch: string) => linesOf(patch).filter((line) => /^-[^-]/.test(line)).length;
    const none = await between(format, { f: sides[0]! }, { f: sides[1]! }, { context: 0 });
    const one = await between(format, { f: sides[0]! }, { f: sides[1]! }, { context: 1 });
    expect(removed(none)).not.toBe(removed(one));
  });

  it("a hunk headed by the last old line above it that starts with a letter, _ or $", async () => {
    const files: Record<string, string> = {};
    for (const start of ["Az", "z", "_", "$", "9", "-", "{", "é", "@", "[", "`"]) {
      files["start " + start.charCodeAt(0)] = "base\n" + start + "x\n" + changed(20);
    }
    // The heading at each distance around the 64 bytes looked at together, below another line and at the text's start
    for (let blanks = 0; blanks < 130; ++blanks) {
      files["far" + blanks] = (blanks % 2 === 0 ? "" : "  \n") + "far\n" + " ".repeat(blanks) + "\n" + changed(20);
      files["below" + blanks] = "base\n" + changed(20) + "far\n" + " ".repeat(blanks) + "\n" + changed(20);
    }
    files["none"] = changed(40);
    files["empty-lines"] = "head\n" + "\n".repeat(200) + changed(20);
    const to = Object.fromEntries(Object.entries(files).map(([name, old]) => [name, old + "  end\n"]));
    const heads = headsOf(await between(format, files, to));
    expect(heads.filter((line) => line.endsWith("@@ far"))).toHaveLength(260);
    expect(heads.filter((line) => line.endsWith("@@ base"))).toHaveLength(7);
  });

  it("the heading of the hunk before where none is nearer, and never one from the new text", async () => {
    const old = text(["first()", ...indented(20), "old()", ...indented(40)]);
    const now = text(["first()", ...changed(20, 5, 15).split("\n").slice(0, -1), "new()", ...indented(40), "last"]);
    const heads = headsOf(await between(format, { f: old }, { f: now }));
    expect(heads.map((line) => line.split("@@ ")[1])).toEqual(["-4,7 +4,7 ", "-14,12 +14,12 ", "-60,3 +60,4 "]);
    expect(heads.map((line) => line.split(" @@ ")[1])).toEqual(["first()", "first()", "old()"]);
  });

  it("a heading of 80 bytes at most, with no blank at its end, up to the first byte that is no UTF-8", async () => {
    const ends: Record<string, Buffer> = Object.fromEntries(
      ["80", "c080", "c1bf", "c280", "c3", "e08080", "e0a080", "eda080", "ee8080", "efbfbd", "efbfbe", "efbfbf"]
        .concat("f0808080", "f0908080", "f48fbfbf", "f4908080", "f5808080", "e282", "c328")
        .map((hex) => [hex, Buffer.concat([Buffer.from("name "), Buffer.from(hex, "hex"), Buffer.from("z")])]),
    );
    const plain = {
      cr: "name\r",
      blanks: "name \t \r",
      feeds: "name\v\f",
      at79: "a".repeat(79) + "éé",
      at78: "a".repeat(78) + "éé",
      blank80: "a".repeat(77) + "   b",
      long: "a".repeat(200),
    };
    const files = Object.fromEntries(
      [...Object.entries(ends), ...Object.entries(plain)].map(([name, head]) => [
        name,
        Buffer.concat([Buffer.from(head), Buffer.from("\n" + changed(20))]),
      ]),
    );
    const to = Object.fromEntries(
      Object.entries(files).map(([name, old]) => [name, Buffer.concat([old, Buffer.from("  end\n")])]),
    );
    const heads = headsOf(await between(format, files, to)).map((line) => line.split(" @@ ")[1]);
    expect(heads).toHaveLength(26);
    expect(heads).toEqual(expect.arrayContaining(["name", "name\v\f", "name ", "a".repeat(80), "a".repeat(77)]));
  });
});

describe("a patch by the config and the attributes", () => {
  const late = [changed(20) + "a\n", changed(20) + "b\n"] as const;

  /** A repository with a commit of `files` and `to` in the index, under `config`, and the options for that change. */
  function staged(files: Tree, to: Tree, config: Readonly<Record<string, string>> = {}) {
    const { dir, from } = cases.kept(() => {
      const dir = cases.init();
      const [from, now] = treesIn(cases, dir, files, to);
      cases.git(dir, "read-tree", now!);
      const text = Object.entries(config).map(([key, value]) => configText(key, value));
      appendFileSync(`${dir}/.git/config`, text.join(""));
      return { dir, from: from! };
    });
    const options: GitDiffOptions = { from, to: INDEX };
    return { dir, options };
  }

  /** {@link staged} in a copy, whose config the call given writes: its own, and the key it is told. */
  function configurable(files: Tree, to: Tree) {
    const { dir, options } = cases.copied(staged(files, to));
    const path = `${dir}/.git/config`;
    const own = readFileSync(path, "utf8");
    return { dir, options, set: (key: string, value: string) => writeFileSync(path, own + configText(key, value)) };
  }

  it("is git's pinned one whatever the config says of how a patch is shown", async () => {
    const lines = ["é()", "", ...indented(9), "", ...indented(20)];
    const { dir, options, set } = configurable(
      { ".gitattributes": "*.x diff=x\n", "f é.x": text(lines), s: submodule("1".repeat(40)) },
      {
        ".gitattributes": "*.x diff=x\n",
        "f é.x": text(lines.map((line, i) => (i === 9 || i === 20 ? "  new" : line))),
        s: submodule("2".repeat(40)),
      },
    );
    const plain = await cases.keepAnswers(() => patchOf(dir, options));
    for (const [key, value] of [
      ["diff.noprefix", "true"],
      ["diff.mnemonicPrefix", "true"],
      ["diff.srcPrefix", "from/"],
      ["diff.dstPrefix", "to/"],
      ["diff.context", "7"],
      ["diff.interHunkContext", "9"],
      ["diff.suppressBlankEmpty", "true"],
      ["diff.submodule", "log"],
      ["diff.submodule", "diff"],
      ["core.quotePath", "true"],
      ["core.abbrev", "5"],
      ["color.ui", "always"],
      ["diff.colorMoved", "zebra"],
      ["diff.external", "false"],
      ["diff.x.command", "false"],
      ["diff.x.textconv", "false"],
    ] as const) {
      set(key, value);
      expect(await cases.keepAnswers(() => patchOf(dir, options)), `${key}=${value}`).toBe(plain);
      if (/prefix/i.test(key)) {
        const given = await cases.keepAnswers(() => patchOf(dir, { ...options, srcPrefix: "x/" }));
        expect(given, `${key}=${value} beside srcPrefix`).toBe(plain.replace(/(?<=^(?:diff --git|---) )a\//gm, "x/"));
      }
    }
    set("diff.context", "3");
    const env = { ...cases.env, GIT_DIFF_OPTS: "-u0" }; // of ours alone: git's own command reads it
    expect(
      cases
        .repository(dir, env)
        .diffSync({ ...options, format: "patch" })
        ?.toString("latin1"),
    ).toBe(plain);
  });

  it("names both sides by srcPrefix and dstPrefix, quoted with the name, a tab after a label with a space", async () => {
    const { dir, options } = staged(
      { f: "1\n", "g h": "1\n", 'q"q': "1\n", gone: "1\n", b: "\0a", l: "1\n", "old name": late[0], x: program("1\n") },
      { f: "2\n", "g h": "2\n", 'q"q': "2\n", new: "1\n2\n", b: "\0b", l: link("f"), 'n"n': late[1], x: "1\n" },
    );
    for (const [srcPrefix, dstPrefix] of [
      ["a/lib/", "b/lib/"],
      ["", ""],
      ["a b/", "b/"],
      ['a"/', "b\t/"],
      ["a/", "b\\\n\x7f\x01/"],
      ["é/", "ü/"],
    ] as const) {
      const patch = await patchOf(dir, { ...options, renames: true, srcPrefix, dstPrefix });
      expect(patch).toMatch(/^rename from old name\nrename to "n\\"n"$/m);
    }
    const label = async (srcPrefix?: string) =>
      linesOf(await cases.keepAnswers(() => patchOf(dir, { ...options, folders: ["f"], srcPrefix }))).slice(2, 4);
    expect(await label("a b/")).toEqual(["--- a b/f\t", "+++ b/f"]);
    expect(await label('"/')).toEqual(['--- "\\"/f"', "+++ b/f"]);
    expect(await label()).toEqual(["--- a/f", "+++ b/f"]);
  });

  it("applies in the repository around this one by its prefixes, but for a rename's names, which have none", async () => {
    const old = { f: "1\n", gone: "1\n", "old name": late[0] };
    const { dir, options } = staged(old, { f: "2\n", new: "1\n2\n", "new name": late[1] });
    const outer = cases.kept(() => {
      const top = cases.init();
      cases.git(top, "read-tree", "--prefix=lib/", treesIn(cases, top, old)[0]!);
      return top;
    });
    const applies = async (renames: boolean) => {
      const patch = await patchOf(dir, { ...options, renames, srcPrefix: "a/lib/", dstPrefix: "b/lib/" });
      return cases.askSync(outer, ["apply", "--check", "--cached", "-"], cases.env, patch).code;
    };
    expect(await applies(false), "with no renames").toBe(0);
    expect(await applies(true), "with renames").not.toBe(0);
  });

  it.each([
    ["diff.algorithm", "histogram"],
    ["diff.algorithm", "minimal"],
    ["diff.x.algorithm", "patience"],
    ["diff.x.algorithm", "histogram"],
  ])("finds the lines as git does under %s=%s, in the files after too", async (key, value) => {
    const [old, now] = ["a ".repeat(23) + "b" + " a".repeat(10), "a a a b" + " a".repeat(22)].map((words) =>
      text(words.split(" ")),
    );
    const { dir, options, set } = configurable(
      { ".gitattributes": "*.x diff=x\n", "f.x": old!, y: old! },
      { ".gitattributes": "*.x diff=x\n", "f.x": now!, y: now! },
    );
    const plain = await cases.keepAnswers(() => patchOf(dir, options));
    set(key, value);
    const says = await cases.keepAnswers(async () => {
      await patchOf(dir, { ...options, context: 0 });
      await patchOf(dir, { ...options, context: 1 });
      return patchOf(dir, options);
    });
    expect(says === plain).toBe(value === "minimal");
  });

  it("slides a hunk to its lowest place under diff.indentHeuristic=false, and is left to git at no boolean", async () => {
    const documented = (name: string) => ["  /**", `   * ${name}.`, "   */", `  ${name}();`, ""];
    const { dir, options, set } = configurable(
      { f: text(["{", ...documented("b"), "}"]) },
      { f: text(["{", ...documented("a"), ...documented("b"), "}"]) },
    );
    const plain = await cases.keepAnswers(() => patchOf(dir, options));
    set("diff.indentHeuristic", "false");
    const lowest = await cases.keepAnswers(() => patchOf(dir, options));
    const added = (patch: string) => linesOf(patch).filter((line) => /^\+[^+]/.test(line))[0];
    expect([added(plain), added(lowest)]).toEqual(["+  /**", "+   * a."]);
    set("diff.indentHeuristic", "maybe");
    expect(cases.repository(dir).diffSync({ ...options, format: "patch" })).toBeNull();
  });

  /** Expects git's patch where no heading is looked for, and none where one is. */
  async function driven(
    files: (text: string) => Tree,
    renamed = files,
    config: Readonly<Record<string, string>> = {},
  ): Promise<void> {
    const { dir, options } = staged(files(late[0]), renamed(late[1]), config);
    const renames = { ...options, renames: true };
    expect(cases.repository(dir).diffSync({ ...renames, format: "patch" })).toBeNull();
    await patchOf(dir, { ...renames, context: Infinity });
    for (const [from, to] of [
      [files("a\n" + late[0]), files("b\n" + late[0])],
      [{ other: "" }, files(late[1])],
      [files(late[1]), { other: "" }],
    ] as const) {
      const other = staged(from, to, config);
      await patchOf(other.dir, other.options);
    }
  }

  it("is left to git where a driver looks for a heading, by a config of its own", async () => {
    const files = (rule: string) => (content: string) => ({ ".gitattributes": rule, "f.x": content });
    for (const [rule, key] of [
      ["*.x diff=own\n", "diff.own.xfuncname"],
      ["*.x diff=own\n", "diff.own.funcname"],
    ] as const) {
      await driven(files(rule), files(rule), { [key]: "^  (1.*)$" });
    }
  });

  it("is left to git where the old name's driver alone looks for a heading, or the new one's", async () => {
    const rule = { ".gitattributes": "*.tex diff=tex\n" };
    const named = (name: string) => (content: string) => ({ ...rule, [name]: content });
    await driven(named("f.tex"), named("f.other"));
    await driven(named("f.other"), named("f.tex"));
  });

  /** Each language whose rule only git has, and a line that heads a hunk by it, not by the default one. */
  const LANGUAGES = {
    ada: "  procedure Run is",
    bibtex: "@article{run",
    fortran: "  subroutine run",
    fountain: ".RUN",
    matlab: "  function run",
    objc: "- (void)run",
    pascal: "  TRun = class",
    scheme: "(define (run)",
    tex: "\\section{Run}",
  };

  it("is left to git where a language looks for a heading by a rule only git has", async () => {
    const names = Object.keys(LANGUAGES);
    const files = (end: string): Tree => ({
      ".gitattributes": text(names.map((name) => `${name} diff=${name}`)),
      ...Object.fromEntries(Object.entries(LANGUAGES).map(([name, line]) => [name, text(["base", line]) + end])),
    });
    const made = staged(files(late[0]), files(late[1]));
    const dir = made.dir;
    const options = { ...made.options, format: "patch" } as const;
    const patch = await cases.diff(dir, options);
    const heads = headsOf(patch!).map((line) => line.split(" @@ ")[1]?.trim());
    expect(heads).toEqual(Object.values(LANGUAGES).map((line) => line.trim()));
    const repository = cases.repository(dir);
    const patches = names.map((name) => repository.diffSync({ ...options, folders: [name] }));
    expect(patches).toEqual(names.map(() => null));
  });

  it("has the default heading where the driver is set, unknown or has another setting alone", async () => {
    const attributes = "set diff\nunknown diff=lfs\nother diff=other\nbinary -diff\ncase diff=CPP\n";
    const files = (content: string) =>
      Object.fromEntries(["binary", "case", "other", "set", "unknown"].map((name) => [name, "head\n" + content]));
    const rules = { ".gitattributes": attributes };
    const { dir, options } = staged(
      { ...rules, ...files(late[0]) },
      { ...rules, ...files(late[1]) },
      { "diff.other.binary": "false" },
    );
    const patch = await patchOf(dir, options);
    const head = "@@ -19,4 +19,4 @@ head";
    expect(headsOf(patch)).toEqual([head, head, head, head]);
  });

  it("is left to git, as numstat, where the config describes the driver `default`, a link's too", () => {
    const { dir, options, set } = configurable({ l: link("a") }, { l: link("b") });
    const asks = () =>
      (["patch", "numstat"] as const).map((format) => cases.repository(dir).diffSync({ ...options, format }));
    expect(asks()).not.toContain(null);
    for (const key of ["binary", "funcname", "xfuncname"]) {
      set("diff.default." + key, "true");
      expect(asks(), key).toEqual([null, null]);
    }
  });

  it("is left to git for a binary file whose blob is replaced: git finds the two equal", async () => {
    const { dir, options } = cases.next(staged({ f: "\x001" }, { f: "\x002" }), (made) => {
      const [old, now] = ["\x001", "\x002"].map((content) => cases.blob(made.dir, content));
      cases.git(made.dir, "replace", old!, now!);
    });
    expect(await cases.diff(dir, { ...options, format: "patch" })).toBe("");
    expect(cases.repository(dir).diffSync({ ...options, format: "patch" })).toBeNull();
  });

  it("has the header alone of an empty file an attribute calls binary", async () => {
    const rules = { ".gitattributes": "e* -diff\n" };
    const [added, kinds] = [
      { ...rules, e: "", e2: "1" },
      { ...rules, e: link("t"), e2: link("t") },
    ];
    const patches: string[] = [];
    for (const [from, to] of [
      [rules, added],
      [added, rules],
      [added, kinds],
      [kinds, added],
    ] as const) {
      const { dir, options } = staged(from, to);
      patches.push(await patchOf(dir, options));
    }
    expect(patches[0]).toContain("Binary files /dev/null and b/e2 differ\n");
  });

  it("has the changes the filter, the folders and the pathspecs ask for, in the order file's order", async () => {
    const names = ["a", "b/x", "b/y", "c", "d"];
    const files = (content: string) => Object.fromEntries(names.map((name) => [name.replace("/", "-"), content]));
    const { "b-x": _, ...without } = files("2\n");
    const { dir, options } = cases.next(staged(files("1\n"), { ...without, e: "1\n" }), (made) => {
      writeFileSync(`${cases.dir}/order`, "d\nc\n");
      cases.git(made.dir, "config", "diff.orderFile", `${cases.dir}/order`);
    });
    for (const asked of [{}, { filter: "A" }, { filter: "D*" }, { folders: ["c", "d"] }, { pathspecs: ["b*"] }]) {
      const patch = await patchOf(dir, { ...options, ...asked });
      const awaited = await cases.repository(dir).diff({ ...options, ...asked, format: "patch" });
      expect(awaited?.toString("latin1")).toBe(patch);
    }
    expect(await patchOf(dir, { ...options, filter: "R" })).toBe("");
  });

  it("names an unmerged path of the index, never quoted", async () => {
    const { dir, options } = cases.next(staged({ "a\tb": "1\n", c: "1\n" }, {}), (made) => {
      const id = cases.blob(made.dir, "2\n");
      const stages = [1, 2, 3].map((stage) => `100644 ${id} ${stage}\ta\tb\0`).join("");
      cases.gitIn(made.dir, stages, "update-index", "-z", "--index-info");
    });
    expect(await patchOf(dir, options)).toMatch(/^\* Unmerged path a\tb\ndiff --git a\/c b\/c\ndeleted/);
  });
});

describe.each(FORMATS)("a patch against the work tree is git's, in %s:", (_, format) => {
  const crlf = (content: string) => content.replaceAll("\n", "\r\n");

  it("files edited, converted, untracked, meant to be added, gone, and by their stat alone", async () => {
    const made = cases.kept(() => {
      const dir = cases.repo(
        {
          ".gitattributes": "*.txt text\n*.bin -diff\nstat* text\n",
          "a.bin": "1\n",
          edited: changed(20),
          emptied: "1\n",
          gone: "1\n",
          "same.txt": changed(20),
          staged: "1\n",
          stat: "1\n",
          "to.txt": changed(20),
        },
        ...format,
      );
      rmSync(`${dir}/gone`);
      cases.puts(dir, {
        "a.bin": "2\n",
        edited: changed(20, 3),
        emptied: "",
        intended: "1\n",
        "intended-empty": "",
        "same.txt": crlf(changed(20)),
        staged: "2\n",
        stat: "1\n",
        "to.txt": crlf(changed(20, 3)),
        "un tracked": "1\n",
        "un.txt": crlf("1\n"),
      });
      cases.git(dir, "add", "--intent-to-add", "intended", "intended-empty");
      cases.git(dir, "add", "staged");
      const later = new Date(Date.now() + 5000);
      for (const file of ["stat", "staged"]) {
        utimesSync(`${dir}/${file}`, later, later);
      }
      return dir;
    });
    for (const refresh of ["true", "false"]) {
      const dir = cases.next(made, (now) => {
        cases.git(now, "config", "diff.autoRefreshIndex", refresh);
      });
      const patch = await patchOf(dir, { untracked: true });
      expect(patch).not.toMatch(/ b\/(?:stat|same\.txt)\n/);
      expect(patch).toContain("diff --git a/un tracked b/un tracked\nnew file mode 100644\n");
      await patchOf(dir, { renames: true });
    }
  });

  it("files unmerged, and submodules moved, changed inside, both and added", async () => {
    const dir = cases.kept(() => {
      const inner = cases.repo({ f: "1\n" }, ...format);
      const dir = cases.init(...format);
      const names = ["both", "dirty", "moved"];
      for (const name of names) {
        cases.git(dir, "clone", "-q", inner, name);
      }
      cases.puts(dir, { "un merged": "1\n" });
      cases.git(dir, "-c", "advice.addEmbeddedRepo=false", "add", "-A");
      cases.git(dir, "commit", "-q", "-m", "1");
      cases.puts(dir, { "both/f": "2\n", "dirty/f": "2\n", "un merged": "<<<\n1\n" });
      for (const name of ["both", "moved"]) {
        cases.git(`${dir}/${name}`, "commit", "-q", "--allow-empty", "-m", "2");
      }
      cases.git(dir, "clone", "-q", inner, "added");
      cases.git(dir, "-c", "advice.addEmbeddedRepo=false", "add", "added");
      const id = cases.blob(dir, "2\n");
      const stages = [1, 2, 3].map((stage) => `100644 ${id} ${stage}\tun merged\n`).join("");
      const zeros = "0".repeat(id.length);
      cases.gitIn(dir, `0 ${zeros}\tun merged\n${stages}`, "update-index", "--index-info");
      return dir;
    });
    for (const renames of [false, true]) {
      const patch = await patchOf(dir, { renames });
      expect(patch.match(/^\+Subproject commit \w+-dirty$/gm)).toHaveLength(2);
      expect(patch).toContain("+++ b/un merged\t\n@@ -1 +1,2 @@\n+<<<\n 1\n");
      expect(await patchOf(dir, { renames, to: INDEX })).toContain("* Unmerged path un merged\n");
    }
  });

  it.skipIf(process.platform === "win32")("modes, links, kinds, renames, and what a filter makes", async () => {
    const dir = cases.kept(() => {
      const dir = cases.repo(
        {
          ".gitattributes": "*.up filter=up\n",
          "f.up": "A\n",
          kind: "1\n",
          mode: "1\n",
          old: changed(20),
          "t\tb": "1\n",
        },
        ...format,
      );
      cases.git(dir, "config", "filter.up.clean", "tr a-z A-Z");
      renameSync(`${dir}/old`, `${dir}/new`);
      chmodSync(`${dir}/new`, 0o755);
      chmodSync(`${dir}/mode`, 0o755);
      rmSync(`${dir}/kind`);
      symlinkSync("target", `${dir}/kind`);
      cases.puts(dir, { "f.up": "a\nb\n", "t\tb": "2\n" });
      return dir;
    });
    for (const renames of [false, true]) {
      const patch = await patchOf(dir, { renames, untracked: true });
      expect(patch).toContain("\n A\n+B\n");
    }
  });

  it.skipIf(process.platform === "win32")("null where a filter makes a text of an empty file, shown empty", () => {
    const change = (dir: string) => {
      cases.git(dir, "config", "filter.up.clean", "cat; echo end");
      cases.puts(dir, { "f.up": "" });
    };
    const dir = cases.keptRepo({ ".gitattributes": "*.up filter=up\n", "f.up": "A\n" }, change, ...format);
    expect(cases.repository(dir).diffSync({ format: "numstat" })?.toString()).toBe("0\t1\tf.up\0");
    expect(cases.repository(dir).diffSync({ format: "patch" })).toBeNull();
  });
});
