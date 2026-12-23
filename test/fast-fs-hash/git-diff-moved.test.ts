/** The lines diffRecords() tells as moved, against those git diff --color-moved marks. */

import type { GitDiffRecordsOptions } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { gitMoved } from "./_git-diff-records";
import type { Tree } from "./_git-trees";
import { link, submodule, treesIn } from "./_git-trees";

const cases = new GitCases("git-diff-moved");

afterAll(() => cases.clean());

/** Expects the lines moved that git marks, with no context and with some, and all else as with none asked for; gives
 *  them by file: `-2,3`, three lines removed from the second on, and `+` those added. */
async function expectMoved(
  dir: string,
  options: GitDiffRecordsOptions,
  env = cases.env,
): Promise<Record<string, string>> {
  const repository = cases.repository(dir, env);
  let told: Record<string, string> = {};
  for (const context of [3, 0]) {
    const asked = { ...options, context };
    const marked = await cases.diff(dir, { ...asked, format: "patch" }, { env, moved: true });
    expect(marked, cases.failure).not.toBeNull();
    const records = repository.diffRecordsSync({ ...asked, moved: true });
    expect(await repository.diffRecords({ ...asked, moved: true })).toEqual(records);
    const files = records?.files ?? [];
    expect(
      files.flatMap((file) => file.hunks.map((hunk) => hunk.moved)),
      JSON.stringify(asked),
    ).toEqual(gitMoved(marked!));
    const without = files.map((file) => ({ ...file, hunks: file.hunks.map((hunk) => ({ ...hunk, moved: null })) }));
    expect(repository.diffRecordsSync(asked)).toEqual({ files: without, nested: [], text: null });
    told = Object.fromEntries(
      files.map((file) => {
        const spans = (sign: "-" | "+") =>
          file.hunks
            .flatMap((hunk) => hunk.moved?.[sign === "-" ? "old" : "new"] ?? [])
            .map((span) => `${sign}${span.start},${span.count}`);
        return [file.path, [...spans("-"), ...spans("+")].join(" ")];
      }),
    );
  }
  return told;
}

const A = "alpha beta gamma delta 1\n";
const B = "epsilon zeta eta theta 2\n";
/** `old` removed from a file and `now` added to another. */
const moves = (old: string, now: string): [Tree, Tree] => [
  { a: `top\n${old}end\n`, b: "x\ny\n" },
  { a: "top\nend\n", b: `x\n${now}y\n` },
];

const ROWS: Readonly<Record<string, readonly [from: Tree, to: Tree, told: Readonly<Record<string, string>>]>> = {
  "a block of 20 letters and digits": [
    ...moves("abcdefghij\nk_lm(n) opq123\n", "abcdefghij\nk_lm(n) opq123\n"),
    { a: "-2,2", b: "+2,2" },
  ],
  "none of 19, whatever else it has": [
    ...moves("abcdefghij\nk_lm(n) opq12 é\n", "abcdefghij\nk_lm(n) opq12 é\n"),
    { a: "", b: "" },
  ],
  "a block indented by one width more, a tab up to its stop": [
    ...moves("\tabcdefghij\n        klmno\n  \t  pqrst\n", "abcdefghij\nklmno\n  pqrst\n"),
    { a: "-2,3", b: "+2,3" },
  ],
  "none whose lines are indented by two widths": [
    ...moves("abcdefghijkl\nmnopqrstuvwx\n", " abcdefghijkl\n  mnopqrstuvwx\n"),
    { a: "", b: "" },
  ],
  "blank lines in a block and beside it, however wide": [
    ...moves(`\n${A}  \n\n${B}\t\n`, `  \n${A}\n \r\n${B}\n`),
    { a: "-2,6", b: "+2,6" },
  ],
  "none of blank lines or of braces alone": [
    ...moves("\n\n}\n}\n".repeat(30), "\n\n}\n}\n".repeat(30)),
    { a: "", b: "" },
  ],
  "none with other blanks inside, at the end, or a CR": [
    { a: `1\n${A}2\n`, b: `1\n${B}2\n`, c: "1\niota kappa lambda mu nu 3\n2\n", d: "x\n" },
    {
      a: "1\n2\n",
      b: "1\n2\n",
      c: "1\n2\n",
      d: `x\n${A.replace(" ", "  ")}y\n${B.replace("\n", " \n")}y\niota kappa lambda mu nu 3\r\n`,
    },
    { a: "", b: "", c: "", d: "" },
  ],
  "feeds before the indentation taken off": [...moves(A + "  " + B, "\f\v" + A + "\f  " + B), { a: "-2,2", b: "+2,2" }],
  "one block removed, added twice": [
    { a: `1\n${A}${B}2\n`, b: "1\n2\n", c: "1\n2\n" },
    { a: "1\n2\n", b: `1\n${A}${B}2\n`, c: `1\n${A}${B}2\n` },
    { a: "-2,2", b: "+2,2", c: "+2,2" },
  ],
  "the longest of the blocks a line begins, and one its next line does": [
    {
      a: `1\n${A}2\n`,
      b: `1\n${A}iota\n2\n`,
      c: "1\nfoo\nbar\n2\n",
      d: "1\nbar\nabcdefghijklmnopqrst\n2\n",
      e: "1\n2\n",
    },
    { a: "1\n2\n", b: "1\n2\n", c: "1\n2\n", d: "1\n2\n", e: `1\n${A}iota\n2\nfoo\nbar\nabcdefghijklmnopqrst\n` },
    { a: "-2,1", b: "-2,2", c: "", d: "-2,2", e: "+2,2 +6,2" },
  ],
  "none over an unchanged line, on either side": [
    {
      a: "1\nabcdefghijkl\nmnopqrstuvwx\n2\n",
      b: "1\nm\n2\n",
      c: "1\nyzabcdefghij\nn\nklmnopqrstuv\n2\n",
      d: "1\n2\n",
    },
    {
      a: "1\n2\n",
      b: "1\nabcdefghijkl\nm\nmnopqrstuvwx\n2\n",
      c: "1\nn\n2\n",
      d: "1\nyzabcdefghij\nklmnopqrstuv\n2\n",
    },
    { a: "", b: "", c: "", d: "" },
  ],
  "a block reindented in its place, and one with no line end": [
    { a: `1\n${A}${B}2\n`, b: "1\niota kappa lambda mu nu 3", c: "1\n" },
    { a: `1\n  ${A}  ${B}2\n`, b: "1\n", c: "1\niota kappa lambda mu nu 3\n" },
    { a: "-2,2 +2,2", b: "-2,1", c: "+2,1" },
  ],
  "a submodule's commit and a link's name, and both parts of a file of another kind": [
    { a: submodule("1".repeat(40)), c: "abcdefghijklmnopqrstuvwxyz", d: `1\n${A}` },
    { b: submodule("1".repeat(40)), c: link("t"), d: "1\n", e: link("abcdefghijklmnopqrstuvwxyz"), f: A },
    { a: "-1,1", b: "+1,1", c: "-1,1", d: "-2,1", e: "+1,1", f: "+1,1" },
  ],
  "a block of 20 letters before a NUL, none of those after it": [
    { "a.nul": "1\nabcdefghijklmnopqrst\0x\n2\nx\0abcdefghijklmnopqrstuvwxyz\n", "b.nul": "1\n2\n3\n" },
    { "a.nul": "1\n2\n", "b.nul": "1\nabcdefghijklmnopqrst\0x\n2\nx\0abcdefghijklmnopqrstuvwxyz\n3\n" },
    { "a.nul": "-2,1", "b.nul": "+2,1" },
  ],
  "300 of one text a side, each before another line": [
    { a: Array.from({ length: 300 }, (_, i) => `${A}old${i}\n`).join("") },
    { b: Array.from({ length: 300 }, (_, i) => `${A}new${i}\n`).join("") },
    {
      a: Array.from({ length: 300 }, (_, i) => `-${i * 2 + 1},1`).join(" "),
      b: Array.from({ length: 300 }, (_, i) => `+${i * 2 + 1},1`).join(" "),
    },
  ],
};

/** Each file's rule and how wide a tab is by it, 3 by core.whitespace: its block is one there alone. */
const RULES: readonly (readonly [rule: string, width: number])[] = [
  ["whitespace=tabwidth=4", 4],
  ["whitespace=-trailing-space,-tabwidth=5x", 5],
  ["whitespace=tabwidth=2,tabwidth=64,tabwidth=0", 2],
  ["whitespace=tabwidth=63", 63],
  ["whitespace=xtabwidth=4,tabwidth", 8],
  ["whitespace=trailing-space", 8],
  ["whitespace=tabwidth=4,-,tabwidth=2", 4],
  ["whitespace=-,tabwidth=4", 8],
  ["whitespace", 3],
  ["-whitespace", 3],
  ["", 3],
];

const ATTRIBUTES = [
  ...RULES.map(([rule], i) => `f${i}.tab ${rule}`),
  "*.new whitespace=tabwidth=4",
  "*.nul diff",
  "*.tex diff=tex",
  "*.bad whitespace=tab-in-indent,indent-with-non-tab",
];

function tabs(): [Tree, Tree] {
  const name = (i: number) => "abcdefghilm".charAt(i).repeat(12);
  const old = RULES.map(([, width], i) => `1\n\t${name(i)}\n${" ".repeat(width)}${name(i)}2\n`);
  const same = Array.from({ length: 9 }, (_, i) => `same ${i}\n`).join("");
  const added = RULES.map((_, i) => `${name(i)}\n${name(i)}2\n1\n`).join("");
  return [
    {
      ...Object.fromEntries(old.map((text, i) => [`f${i}.tab`, text])),
      "was.old": `${same}\tjjjjjjjjjjjj\n    kkkkkkkkkkkk\n`,
    },
    {
      ...Object.fromEntries(old.map((_, i) => [`f${i}.tab`, "1\n"])),
      "now.new": same,
      z: `${added}jjjjjjjjjjjj\nkkkkkkkkkkkk\n`,
    },
  ];
}

function randomSides(): [Tree, Tree] {
  let seed = 538;
  const below = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * n);
  };
  const pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
  const words = ["aaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbb", "ccccc", "}", "{", "dd dd", "e", ""];
  const widths = ["", "  ", "    ", "\t", " \t", "        "];
  const line = () => pick(widths) + pick(words) + pick(["", "", "", "", "", "", "", " ", "\r"]);
  const lines = (n: number) => Array.from({ length: 1 + below(n) }, line);
  const blocks = Array.from({ length: 12 }, () => lines(6));
  const file = () => {
    const parts = Array.from({ length: 1 + below(6) }, () => {
      const width = pick(widths);
      return below(3) === 0 ? lines(2) : pick(blocks).map((each) => (each === "" ? each : width + each));
    });
    return parts.flatMap((part) => [...part, ...(below(3) === 0 ? [] : [`same ${below(3)}`])]).join("\n") + "\n";
  };
  const side = (): Tree => Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, file()]));
  return [side(), side()];
}

describe("the lines moved are those git marks:", () => {
  let dir = "";
  /** By its name, a row's or one of these, the options for two trees. */
  let sides: Record<string, { from: string; to: string }> = {};

  beforeAll(() => {
    ({ dir, sides } = cases.shared("trees", () => {
      const pairs: Record<string, readonly [Tree, Tree]> = {
        ...Object.fromEntries(Object.entries(ROWS).map(([name, [from, to]]) => [name, [from, to]])),
        tabs: tabs(),
        random: randomSides(),
        refused: [{ "a.bad": "1\n" }, { "a.bad": "2\n" }],
        known: moves(A, A),
        untold: [
          { "a.tex": "1\n2\n3\n4\n5\n" + A, b: "1\n" },
          { "a.tex": "1\n2\n3\n4\n5\n", b: "1\n" + A },
        ],
      };
      const made = cases.init();
      cases.puts(made, { ".git/info/attributes": ATTRIBUTES.map((line) => line + "\n").join("") });
      const trees = treesIn(cases, made, ...Object.values(pairs).flat());
      const [from, to] = cases.trees(made, [
        { a: `1\n${A}`, "s/a": `1\n${B}` },
        { "s/b": A, "s/c": B },
      ]);
      const between = Object.keys(pairs).map((name, i) => [name, { from: trees[i * 2]!, to: trees[i * 2 + 1]! }]);
      return { dir: made, sides: { ...Object.fromEntries(between), folders: { from: from!, to: to! } } };
    }));
  });

  it.each(Object.entries(ROWS))("%s", async (name, [, , told]) => {
    expect(await expectMoved(dir, sides[name]!)).toEqual(told);
  });

  it("among the files of the call alone: none that folders, pathspecs or a filter leave out", async () => {
    const all = sides["folders"]!;
    expect(await expectMoved(dir, all)).toEqual({ a: "-2,1", "s/a": "-2,1", "s/b": "+1,1", "s/c": "+1,1" });
    const within = { "s/a": "-2,1", "s/b": "", "s/c": "+1,1" };
    expect(await expectMoved(dir, { ...all, folders: ["s"] })).toEqual(within);
    expect(await expectMoved(dir, { ...all, pathspecs: [":(exclude)a"] })).toEqual(within);
    expect(await expectMoved(dir, { ...all, filter: "A" })).toEqual({ "s/b": "", "s/c": "" });
  });

  it("a tab as wide as core.whitespace has it, or the file's whitespace attribute, a renamed one's by its new name", async () => {
    const options = { ...sides["tabs"]!, renames: true };
    const env = {
      ...cases.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.whitespace",
      GIT_CONFIG_VALUE_0: "trailing-space, tabwidth=3",
    };
    const files = (moved: (width: number) => boolean) =>
      Object.fromEntries(RULES.map(([, width], i) => [`f${i}.tab`, moved(width) ? "-2,2" : ""]));
    const { z, "now.new": renamed, ...rest } = await expectMoved(dir, options, env);
    expect(rest).toEqual(files(() => true));
    expect(renamed).toBe("-10,2");
    expect(z).toBe([...RULES, ""].map((_, i) => `+${i * 3 + 1},2`).join(" "));
    const { z: _z, "now.new": _new, ...unset } = await expectMoved(dir, options);
    expect(unset).toEqual(files((width) => width !== 3));
  });

  it("no answer where git refuses the file's whitespace attribute", async () => {
    const options = sides["refused"]!;
    expect(await cases.diff(dir, { ...options, format: "patch" }, { moved: true })).toBeNull();
    expect(cases.repository(dir).diffRecordsSync({ ...options, moved: true })).toBeNull();
  });

  it.each(["known", "untold"])("beside the patch's text, the headings %s", async (name) => {
    const options = sides[name]!;
    expect(Object.values(await expectMoved(dir, { ...options })).join(" ")).toMatch(/^-\d,1 \+2,1$/);
    const repository = cases.repository(dir);
    const marks = gitMoved((await cases.diff(dir, { ...options, format: "patch" }, { moved: true }))!);
    const records = repository.diffRecordsSync({ ...options, text: true, moved: true })!;
    expect(records.files.flatMap((file) => file.hunks.map((hunk) => hunk.moved))).toEqual(marks);
    const plain = repository.diffRecordsSync({ ...options, text: true })!;
    const without = records.files.map((file) => ({
      ...file,
      hunks: file.hunks.map((hunk) => ({ ...hunk, moved: null })),
    }));
    expect({ files: without, text: records.text }).toEqual(plain);
    const patch = await cases.diff(dir, { ...options, format: "patch" });
    expect(records.text?.toString("latin1")).toBe(name === "known" ? patch : undefined);
  });

  it("random files", async () => {
    const told = Object.values(await expectMoved(dir, sides["random"]!)).join(" ");
    expect(told.match(/-\d/g)?.length).toBeGreaterThan(50);
    expect(told.match(/\+\d/g)?.length).toBeGreaterThan(50);
  });
});

it("a block moved into a new file is told where untracked names the file, and only there", async () => {
  const dir = cases.keptRepo({ a: `1\n${A}${B}2\n`, b: "1\n" }, (made) =>
    cases.puts(made, { a: "1\n2\n", b: `1\n${A}`, new: `  ${A}  ${B}`, other: B }),
  );
  expect(await expectMoved(dir, { untracked: ["new"] })).toEqual({ a: "-2,2", b: "+2,1", new: "+1,2" });
  expect(await expectMoved(dir, { untracked: true })).toEqual({ a: "-2,2", b: "+2,1", new: "+1,2", other: "+1,1" });
  expect(await expectMoved(dir, {})).toEqual({ a: "-2,1", b: "+2,1" });
  expect(await expectMoved(dir, { from: { index: true } })).toEqual({ a: "-2,1", b: "+2,1" });
});

it("the lines moved are of those the configured algorithm finds", async () => {
  const words = (all: string): string => all.replaceAll(" ", "\n") + "\n";
  const block = "alphabetagammadelta one two";
  const [from, to] = [words(`a ${block} a a a b a a a`), words(`a a a a b a ${block} a`)];
  const told: Record<string, string>[] = [];
  for (const algorithm of ["histogram", "patience"]) {
    const dir = cases.kept(() => {
      const dir = cases.repo({ f: from });
      cases.git(dir, "config", "diff.algorithm", algorithm);
      cases.puts(dir, { f: to });
      return dir;
    });
    told.push(await expectMoved(dir, {}));
  }
  // patience cuts at the block, whose lines each text has once: nothing of it changed
  expect(told).toEqual([{ f: "-2,3 +7,3" }, { f: "" }]);
});

it.runIf(process.platform === "win32")("no answer where a line has a tab git's system attributes may set", () => {
  const dir = cases.repo({ a: "1\n", img: "1\n", tab: "1\n" });
  cases.puts(dir, { ".git/info/attributes": "a diff\nimg -diff\ntab diff\n", a: "2\n", img: "2\n" });
  const env = Object.fromEntries(Object.entries(cases.env).filter(([key]) => key !== "GIT_ATTR_NOSYSTEM"));
  const files = (moved: boolean) => cases.repository(dir, env).diffRecordsSync({ moved })?.files.length;
  expect([files(false), files(true)]).toEqual([2, 2]);
  cases.puts(dir, { tab: "\t2\n" });
  expect([files(false), files(true)]).toEqual([3, undefined]);
  cases.puts(dir, { ".git/info/attributes": "a diff\nimg -diff\ntab diff -whitespace\n" });
  expect(files(true)).toBe(3);
});
