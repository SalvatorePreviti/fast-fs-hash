/** diff()'s "patch" format against the command its documentation names, byte for byte. */

import { chmodSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";

import type { GitDiffOptions } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { FORMATS, GitCases, INDEX } from "./_git-cases";

const cases = new GitCases("git-diff-patch");

afterAll(() => cases.clean());

type Content = string | Buffer;

/** Each file's text; of another mode, that and its text; of a submodule, that and its commit. */
type Tree = Readonly<Record<string, Content | { readonly mode: string; readonly text: Content }>>;

const link = (text: string) => ({ mode: "120000", text });
const program = (text: Content) => ({ mode: "100755", text });
const submodule = (text: string) => ({ mode: "160000", text });

/** The ids of trees that hold these files, in one pack and none on disk. */
function trees(dir: string, ...states: Tree[]): string[] {
  const rows = states.map((files) =>
    Object.entries(files).map(([name, file]) =>
      typeof file === "string" || Buffer.isBuffer(file) ? { name, mode: "100644", text: file } : { name, ...file },
    ),
  );
  const blobs = rows.flat().filter((file) => file.mode !== "160000");
  const ids = cases.blobs(dir, ["", ...blobs.map((file) => file.text)]).slice(1);
  const idOf = new Map(blobs.map((blob, i) => [blob, ids[i]]));
  return rows.map((row) => {
    const entries = row.map((file) =>
      file.mode === "160000"
        ? `160000 commit ${file.text.toString()}\t${file.name}\0`
        : `${file.mode} blob ${idOf.get(file)}\t${file.name}\0`,
    );
    return cases.gitIn(dir, entries.join(""), "mktree", "-z", "--missing");
  });
}

const text = (lines: readonly string[]): string => lines.map((line) => line + "\n").join("");
const indented = (n: number): string[] => Array.from({ length: n }, (_, i) => "  " + i);

/** `n` indented lines, those at `at` changed. */
const changed = (n: number, ...at: number[]): string =>
  text(indented(n).map((line, i) => (at.includes(i) ? "  new" + i : line)));

/** Expects git's patch, and gives it. */
async function patchOf(dir: string, options: GitDiffOptions = {}): Promise<string> {
  const said = await cases.expectDiff(dir, { ...options, format: "patch" });
  expect(said, cases.failure).not.toBeNull();
  return said!;
}

/** Expects git's patch from one tree to another, and gives it. */
function between(dir: string, from: Tree, to: Tree, options: GitDiffOptions = {}): Promise<string> {
  const [old, now] = trees(dir, from, to);
  return patchOf(dir, { ...options, from: old!, to: now! });
}

const linesOf = (patch: string): string[] => patch.split("\n");
const headsOf = (patch: string): string[] => linesOf(patch).filter((line) => line.startsWith("@@"));

describe.each(FORMATS)("a patch between two trees is git's, in %s:", (_, format) => {
  let dir = "";
  /** A commit's id in this format, of one digit. */
  let commit = (digit: string): string => digit;
  beforeAll(() => {
    dir = cases.init(...format);
    const size = cases.blob(dir, "").length;
    commit = (digit) => digit.repeat(size);
  });

  it("names quoted where git quotes them, with a tab after one that has a space", async () => {
    const names = ["a b", "tab\t", 'quote" b', "back\\slash", "\x01\x07\x1f\x7f", "é 中"];
    const every = (content: string) => Object.fromEntries(names.map((name) => [name, content]));
    const patch = await between(
      dir,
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
      dir,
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
      dir,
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
    for (const context of [0, 1, 3]) {
      const patch = await between(dir, side(0), side(1), { context });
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
    const [old, now] = trees(dir, { f: text(lines), g: "1\n" }, { f: text(to), g: "1\n2\n" });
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
    const none = await between(dir, { f: sides[0]! }, { f: sides[1]! }, { context: 0 });
    const one = await between(dir, { f: sides[0]! }, { f: sides[1]! }, { context: 1 });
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
    const heads = headsOf(await between(dir, files, to));
    expect(heads.filter((line) => line.endsWith("@@ far"))).toHaveLength(260);
    expect(heads.filter((line) => line.endsWith("@@ base"))).toHaveLength(7);
  });

  it("the heading of the hunk before where none is nearer, and never one from the new text", async () => {
    const old = text(["first()", ...indented(20), "old()", ...indented(40)]);
    const now = text(["first()", ...changed(20, 5, 15).split("\n").slice(0, -1), "new()", ...indented(40), "last"]);
    const heads = headsOf(await between(dir, { f: old }, { f: now }));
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
    const heads = headsOf(await between(dir, files, to)).map((line) => line.split(" @@ ")[1]);
    expect(heads).toHaveLength(26);
    expect(heads).toEqual(expect.arrayContaining(["name", "name\v\f", "name ", "a".repeat(80), "a".repeat(77)]));
  });
});

describe("a patch by the config and the attributes", () => {
  const late = [changed(20) + "a\n", changed(20) + "b\n"] as const;
  let dir = "";
  beforeAll(() => {
    dir = cases.init();
  });

  /** The commit of `files`, and the options for what the index then has, `to`. */
  function staged(files: Tree, to: Tree): GitDiffOptions {
    const [from, now] = trees(dir, files, to);
    cases.git(dir, "read-tree", now!);
    return { from: from!, to: INDEX };
  }

  it("is git's pinned one whatever the config says of how a patch is shown", async () => {
    const lines = ["é()", "", ...indented(9), "", ...indented(20)];
    const options = staged(
      { ".gitattributes": "*.x diff=x\n", "f é.x": text(lines), s: submodule("1".repeat(40)) },
      {
        ".gitattributes": "*.x diff=x\n",
        "f é.x": text(lines.map((line, i) => (i === 9 || i === 20 ? "  new" : line))),
        s: submodule("2".repeat(40)),
      },
    );
    const plain = await patchOf(dir, options);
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
      cases.git(dir, "config", key, value);
      expect(await patchOf(dir, options), key).toBe(plain);
      cases.git(dir, "config", "--unset", key);
    }
    const env = { ...cases.env, GIT_DIFF_OPTS: "-u0" }; // of ours alone: git's own command reads it
    expect(
      cases
        .repository(dir, env)
        .diffSync({ ...options, format: "patch" })
        ?.toString("latin1"),
    ).toBe(plain);
  });

  it.each([
    ["diff.algorithm", "histogram"],
    ["diff.x.algorithm", "patience"],
    ["diff.indentHeuristic", "false"],
  ])("is left to git under %s=%s", (key, value) => {
    const attributes = { ".gitattributes": "*.x diff=x\n" };
    const options = staged({ ...attributes, "f.x": "1\n" }, { ...attributes, "f.x": "2\n" });
    expect(cases.repository(dir).diffSync({ ...options, format: "patch" })).not.toBeNull();
    cases.git(dir, "config", key, value);
    expect(cases.repository(dir).diffSync({ ...options, format: "patch" })).toBeNull();
    cases.git(dir, "config", "--unset", key);
  });

  /** Expects git's patch where no heading is looked for, and none where one is. */
  async function driven(files: (text: string) => Tree, renamed = files): Promise<void> {
    const options = { ...staged(files(late[0]), renamed(late[1])), renames: true };
    expect(cases.repository(dir).diffSync({ ...options, format: "patch" })).toBeNull();
    await patchOf(dir, { ...options, context: Infinity });
    await patchOf(dir, staged(files("a\n" + late[0]), files("b\n" + late[0])));
    await patchOf(dir, staged({ other: "" }, files(late[1])));
    await patchOf(dir, staged(files(late[1]), { other: "" }));
  }

  it("is left to git where a driver looks for a heading, by a config of its own", async () => {
    const files = (rule: string) => (content: string) => ({ ".gitattributes": rule, "f.x": content });
    for (const [rule, key] of [
      ["*.x diff=own\n", "diff.own.xfuncname"],
      ["*.x diff=own\n", "diff.own.funcname"],
      ["", "diff.default.xfuncname"],
    ] as const) {
      cases.git(dir, "config", key, "^  (1.*)$");
      await driven(files(rule));
      cases.git(dir, "config", "--unset", key);
    }
  });

  it("is left to git where the old name's driver alone looks for a heading, or the new one's", async () => {
    const rule = { ".gitattributes": "*.py diff=python\n" };
    const named = (name: string) => (content: string) => ({ ...rule, [name]: content });
    await driven(named("f.py"), named("f.other"));
    await driven(named("f.other"), named("f.py"));
  });

  /** Each language git knows, and a line that starts a hunk's heading by its rules, not by the default ones. */
  const LANGUAGES = {
    ada: "  procedure Run is",
    bash: "  run() {",
    bibtex: "@article{run",
    cpp: "::run()",
    csharp: "  public void Run()",
    css: ".run {",
    dts: "  run {",
    elixir: "  def run do",
    fortran: "  subroutine run",
    fountain: ".RUN",
    golang: "  func run() {",
    html: "  <h1>Run</h1>",
    ini: "[run]",
    java: "  void run() {",
    kotlin: "  fun run() {",
    markdown: "# Run",
    matlab: "  function run",
    objc: "- (void)run",
    pascal: "  TRun = class",
    perl: "=head1 Run",
    php: "  function run() {",
    python: "  def run():",
    r: "  run <- function() {",
    ruby: "  def run",
    rust: "  fn run() {",
    scheme: "(define (run)",
    swift: "  func run() {",
    tex: "\\section{Run}",
  };

  it("is left to git where a language of its own looks for a heading, each by its own rules", async () => {
    const names = Object.keys(LANGUAGES);
    const files = (end: string): Tree => ({
      ".gitattributes": text(names.map((name) => `${name} diff=${name}`)),
      ...Object.fromEntries(Object.entries(LANGUAGES).map(([name, line]) => [name, text(["base", line]) + end])),
    });
    const options = { ...staged(files(late[0]), files(late[1])), format: "patch" } as const;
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
    cases.git(dir, "config", "diff.other.binary", "false");
    const rules = { ".gitattributes": attributes };
    const options = staged({ ...rules, ...files(late[0]) }, { ...rules, ...files(late[1]) });
    const head = "@@ -19,4 +19,4 @@ head";
    expect(headsOf(await patchOf(dir, options))).toEqual([head, head, head, head]);
    // git's driver "default" is that of the other two alone
    cases.git(dir, "config", "diff.default.xfuncname", "^  (1.*)$");
    const others = { from: options.from, to: INDEX, folders: ["binary", "other", "set"] };
    expect(headsOf(await patchOf(dir, others))).toEqual([head, head]);
    cases.git(dir, "config", "--unset", "diff.default.xfuncname");
    cases.git(dir, "config", "--unset", "diff.other.binary");
  });

  it.each(["true", "false"])("takes diff.default.binary=%s where nothing describes a file's driver", async (value) => {
    const names = ["described", "plain", "python", "set", "unknown", "unset"];
    const files = (line: string, lineEnd: string): Tree => ({
      ".gitattributes": "described* diff=own\npython* diff=python\nset* diff\nunknown* diff=lfs\nunset* -diff\n",
      ...Object.fromEntries(
        names.flatMap((name) => [
          [name, line],
          [name + " nul", "\0" + line],
        ]),
      ),
      ["renamed" + lineEnd.length]: changed(20).replaceAll("\n", lineEnd),
    });
    const options = { ...staged(files("1\n", "\n"), files("2\n", "\r\n")), renames: true };
    cases.git(dir, "config", "diff.own.any", "1");
    cases.git(dir, "config", "diff.default.binary", value);
    const forms = (["patch", "numstat", "raw-numstat", "hunks", "raw"] as const).map((format) => ({ format }));
    const [patch] = await cases.expectForms(dir, options, forms);
    expect(patch!.match(/^Binary files a/gm)).toHaveLength(value === "true" ? 9 : 4);
    cases.git(dir, "config", "--unset", "diff.default.binary");
    cases.git(dir, "config", "--unset", "diff.own.any");
  });

  it("is left to git for a binary file whose blob is replaced: git finds the two equal", async () => {
    const options = staged({ f: "\x001" }, { f: "\x002" });
    const [old, now] = ["\x001", "\x002"].map((content) => cases.blob(dir, content));
    cases.git(dir, "replace", old!, now!);
    expect(await cases.diff(dir, { ...options, format: "patch" })).toBe("");
    expect(cases.repository(dir).diffSync({ ...options, format: "patch" })).toBeNull();
    cases.git(dir, "replace", "-d", old!);
  });

  it("has the header alone of an empty file an attribute calls binary", async () => {
    const rules = { ".gitattributes": "e* -diff\n" };
    const [added, kinds] = [
      { ...rules, e: "", e2: "1" },
      { ...rules, e: link("t"), e2: link("t") },
    ];
    expect(await patchOf(dir, staged(rules, added))).toContain("Binary files /dev/null and b/e2 differ\n");
    await patchOf(dir, staged(added, rules));
    await patchOf(dir, staged(added, kinds));
    await patchOf(dir, staged(kinds, added));
  });

  it("has the changes the filter, the folders and the pathspecs ask for, in the order file's order", async () => {
    const names = ["a", "b/x", "b/y", "c", "d"];
    const files = (content: string) => Object.fromEntries(names.map((name) => [name.replace("/", "-"), content]));
    const { "b-x": _, ...without } = files("2\n");
    const options = staged(files("1\n"), { ...without, e: "1\n" });
    writeFileSync(`${cases.dir}/order`, "d\nc\n");
    cases.git(dir, "config", "diff.orderFile", `${cases.dir}/order`);
    for (const asked of [{}, { filter: "A" }, { filter: "D*" }, { folders: ["c", "d"] }, { pathspecs: ["b*"] }]) {
      const patch = await patchOf(dir, { ...options, ...asked });
      const awaited = await cases.repository(dir).diff({ ...options, ...asked, format: "patch" });
      expect(awaited?.toString("latin1")).toBe(patch);
    }
    expect(await patchOf(dir, { ...options, filter: "R" })).toBe("");
    cases.git(dir, "config", "--unset", "diff.orderFile");
  });

  it("names an unmerged path of the index, never quoted", async () => {
    const from = staged({ "a\tb": "1\n", c: "1\n" }, {}).from;
    const id = cases.blob(dir, "2\n");
    const stages = [1, 2, 3].map((stage) => `100644 ${id} ${stage}\ta\tb\0`).join("");
    cases.gitIn(dir, stages, "update-index", "-z", "--index-info");
    expect(await patchOf(dir, { from, to: INDEX })).toMatch(/^\* Unmerged path a\tb\ndiff --git a\/c b\/c\ndeleted/);
  });
});

describe.each(FORMATS)("a patch against the work tree is git's, in %s:", (_, format) => {
  const crlf = (content: string) => content.replaceAll("\n", "\r\n");

  it("files edited, converted, untracked, meant to be added, gone, and by their stat alone", async () => {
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
    for (const refresh of ["true", "false"]) {
      cases.git(dir, "config", "diff.autoRefreshIndex", refresh);
      const patch = await patchOf(dir, { untracked: true });
      expect(patch).not.toMatch(/ b\/(?:stat|same\.txt)\n/);
      expect(patch).toContain("diff --git a/un tracked b/un tracked\nnew file mode 100644\n");
      await patchOf(dir, { renames: true });
    }
  });

  it("files unmerged, and submodules moved, changed inside, both and added", async () => {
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
    for (const renames of [false, true]) {
      const patch = await patchOf(dir, { renames });
      expect(patch.match(/^\+Subproject commit \w+-dirty$/gm)).toHaveLength(2);
      expect(patch).toContain("+++ b/un merged\t\n@@ -1 +1,2 @@\n+<<<\n 1\n");
      expect(await patchOf(dir, { renames, to: INDEX })).toContain("* Unmerged path un merged\n");
    }
  });

  it.skipIf(process.platform === "win32")("modes, links, kinds, renames, and what a filter makes", async () => {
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
    for (const renames of [false, true]) {
      const patch = await patchOf(dir, { renames, untracked: true });
      expect(patch).toContain("\n A\n+B\n");
    }
  });

  it.skipIf(process.platform === "win32")("null where a filter makes a text of an empty file, shown empty", () => {
    const dir = cases.repo({ ".gitattributes": "*.up filter=up\n", "f.up": "A\n" }, ...format);
    cases.git(dir, "config", "filter.up.clean", "cat; echo end");
    cases.puts(dir, { "f.up": "" });
    expect(cases.repository(dir).diffSync({ format: "numstat" })?.toString()).toBe("0\t1\tf.up\0");
    expect(cases.repository(dir).diffSync({ format: "patch" })).toBeNull();
  });
});
