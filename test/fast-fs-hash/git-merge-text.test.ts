/** The merge of texts of git-merge-text-core.h against git merge-tree, which merges them all in one process. */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";
import { askGitSync, readGit } from "./_run-git";

type Texts = readonly [base: string, ours: string, theirs: string];

const numbered = (n: number): string[] => Array.from({ length: n }, (_, i) => `line ${i}`);
const text = (lines: readonly string[], end = "\n"): string => lines.map((line) => line + end).join("");

/** `lines` with those `by` names replaced, each by one line, by more, or by none. */
const changed = (lines: readonly string[], by: Readonly<Record<number, string | readonly string[]>>): string[] =>
  lines.flatMap((line, i) => by[i] ?? line);

const TWELVE = numbered(12);
type Change = Readonly<Record<number, string | readonly string[]>>;
const of = (ours: Change, theirs: Change, end?: string): Texts => [
  text(TWELVE, end),
  text(changed(TWELVE, ours), end),
  text(changed(TWELVE, theirs), end),
];
/** Its last line end cut. */
const cut = (t: string): string => t.replace(/\r?\n$/, "");

const EQUAL = Array.from({ length: 20_000 }, () => "}");

const ROWS: Readonly<Record<string, Texts>> = {
  "changes far apart": of({ 1: "ours" }, { 9: "theirs" }),
  "changes one line apart, both taken": of({ 4: "ours" }, { 6: "theirs" }),
  "changes that touch, one conflict": of({ 4: "ours" }, { 5: "theirs" }),
  "a line changed, and one added next to it": of({ 4: "ours" }, { 5: ["added", "line 5"] }),
  "two changes of one side within one of the other": of({ 3: "a", 5: "b" }, { 3: "c", 4: "d", 5: "e", 6: "f" }),
  "the same change on both sides": of({ 4: "same" }, { 4: "same", 9: "theirs" }),
  "the same lines deleted on both sides, others next to them on one": of({ 4: [], 5: [] }, { 4: [], 5: [], 6: [] }),
  "a line deleted on one side and changed on the other": of({ 4: [] }, { 4: "theirs" }),
  "lines both sides have in a conflict": of(
    { 4: ["a", "s1", "s2", "s3", "s4", "b"] },
    { 4: ["c", "s1", "s2", "s3", "s4", "d"] },
  ),
  "a line both sides end a conflict with": of({ 4: ["a", "same"] }, { 4: ["b", "same"] }),
  "a line both sides start a conflict with": of({ 4: ["same", "a"] }, { 4: ["same", "b"] }),
  "conflicts three lines apart": of({ 2: "a", 6: "b" }, { 2: "c", 6: "d" }),
  "conflicts four lines apart": of({ 2: "a", 7: "b" }, { 2: "c", 7: "d" }),
  "conflicts three lines apart, one of them changed by one side": of({ 2: "a", 4: "o", 6: "b" }, { 2: "c", 6: "d" }),
  "conflicts three lines apart, one of them deleted by one side": of({ 2: "a", 4: [], 6: "b" }, { 2: "c", 6: "d" }),
  "conflicts three lines apart, one of them changed alike": of({ 2: "a", 4: "s", 6: "b" }, { 2: "c", 4: "s", 6: "d" }),
  "three conflicts in reach of each other": of({ 1: "a", 5: "b", 9: "c" }, { 1: "d", 5: "e", 9: "f" }),
  "a conflict at the start": of({ 0: "ours" }, { 0: "theirs" }),
  "a conflict at the end": of({ 11: "ours" }, { 11: "theirs" }),
  "lines added at the end by both": of({ 11: ["line 11", "ours"] }, { 11: ["line 11", "theirs"] }),
  "nothing before, both sides added": ["", text(["a", "s", "b"]), text(["c", "s", "d"])],
  "nothing before, one a start of the other": ["", text(["a", "b"]), text(["a", "b", "c"])],
  "all of it deleted on one side": [text(TWELVE), "", text(changed(TWELVE, { 3: "theirs" }))],
  "all of it deleted on the other": [text(TWELVE), text(changed(TWELVE, { 3: "ours" })), ""],
  "no last line end on our side": [text(["a", "b"]), "a\nx", text(["a", "y"])],
  "no last line end on theirs": [text(["a", "b"]), text(["a", "x"]), "a\ny"],
  "no last line end but in the base": ["a\nb", text(["a", "b", "x"]), text(["a", "b", "y"])],
  "no last line end anywhere, the last line changed by both": ["a\nb", "a\nx", "a\ny"],
  "no last line end anywhere, another line changed by each": [
    cut(text(TWELVE)),
    cut(text(changed(TWELVE, { 1: "ours" }))),
    cut(text(changed(TWELVE, { 8: "theirs" }))),
  ],
  "the last line end cut by one side, lines added by the other": [text(["a"]), "a", text(["a", "b"])],
  "CRLF everywhere": of({ 4: "ours" }, { 4: "theirs" }, "\r\n"),
  "CRLF everywhere, a conflict at the start": of({ 0: "ours" }, { 0: "theirs" }, "\r\n"),
  "CRLF everywhere, no last line end": ["a\r\nb", "a\r\nx", "a\r\ny"],
  "CRLF everywhere, one line with no end": ["b\r\n", "x", "y"],
  "LF in the base's first line alone": ["f\na\r\nb\r\nc\r\n", "f\r\na\r\nx\r\nc\r\n", "f\na\r\ny\r\nc\r\n"],
  "LF before the conflict on our side": ["a\r\nb\r\nc\r\n", "a\nx\r\nc\r\n", "a\r\ny\r\nc\r\n"],
  "LF before the conflict on theirs": ["a\r\nb\r\nc\r\n", "a\r\nx\r\nc\r\n", "a\ny\r\nc\r\n"],
  "LF only after the conflict": ["a\r\nb\r\nc\r\nd\n", "a\r\nx\nc\r\nd\n", "a\r\ny\nc\r\nd\n"],
  "nothing before, CRLF on both sides": ["", "a\r\n", "b\r\n"],
  "a CR that ends no line": ["a\rb\n", "a\rx\n", "a\ry\n"],
  "blank lines around a moved block": [
    text(["f {", "  a", "}", "", "g {", "  b", "}", ""]),
    text(["g {", "  b", "}", "", "f {", "  a", "}", ""]),
    text(["f {", "  a", "  c", "}", "", "g {", "  b", "}", ""]),
  ],
  "a line indented where a hunk may slide": [
    text(["a {", "  x", "}", "", "b {", "  x", "}"]),
    text(["a {", "  x", "}", "", "c {", "  x", "}", "", "b {", "  x", "}"]),
    text(["a {", "  x", "}", "", "d {", "  x", "}", "", "b {", "  x", "}"]),
  ],
  "20,000 equal lines, some added and some taken": [
    text(EQUAL),
    text(["o", ...EQUAL, "}"]),
    text([...EQUAL.slice(9), "t"]),
  ],
};

/** Always the same numbers below 1 for a seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 8) / 0x800000;
  };
}

/** A text of few different lines and two changed copies of it, in the line ends that a mixed file may have. */
function randomTexts(next: () => number): Texts {
  const int = (below: number): number => Math.floor(next() * below);
  const names = [2, 4, 12, 300][int(4)]!;
  const crlf = [0, 0, 1, 0.5][int(4)]!;
  const line = (): string => (int(5) === 0 ? "" : `w${int(names)}`) + (next() < crlf ? "\r\n" : "\n");
  const some = (most: number): string[] => Array.from({ length: int(most) }, line);
  const base = some([4, 15, 50][int(3)]!);
  const every = [3, 8, 20][int(3)]!;
  const edited = (): string[] => {
    const out: string[] = [];
    for (let i = 0; i < base.length; ++i) {
      const kind = int(every * 3);
      out.push(...(kind === 0 ? some(4) : kind === 1 ? [...some(3), base[i]!] : kind === 2 ? [] : [base[i]!]));
    }
    return int(5) === 0 ? [...out, ...some(3)] : out;
  };
  const ended = (lines: string[]): string => (int(6) === 0 ? cut(lines.join("")) : lines.join(""));
  return [ended(base), ended(edited()), ended(edited())];
}

describe.skipIf(!gitIs(45))("the merge of a text both sides changed", () => {
  const cases = new GitCases("git-merge-text");
  const next = random(507);
  const rows = Object.values(ROWS);
  const drawn = Array.from({ length: 400 }, () => randomTexts(next));
  const all = [...rows, ...drawn];
  let labels: [ours: string, theirs: string] = ["", ""];
  let gits: Buffer[] = []; // with conflicts marked, then with their lines in their place

  beforeAll(() => {
    const dir = cases.repo({});
    const [base, ours, theirs] = cases.trees(
      dir,
      [0, 1, 2].map((side) => Object.fromEntries(all.map((texts, i) => [`f${i}`, texts[side]!]))),
    );
    labels = [ours!, theirs!];
    gits = [[], ["-X", "theirs"]].flatMap((options) => {
      const args = ["merge-tree", "--write-tree", "--no-messages", ...options, `--merge-base=${base}`, ...labels];
      const tree = askGitSync(dir, args, { env: cases.env }).out.toString().slice(0, base!.length);
      const input = all.map((_, i) => `${tree}:f${i}\n`).join("");
      const bytes = readGit(dir, ["cat-file", "--batch"], { env: cases.env, input });
      let at = 0;
      return all.map(() => {
        const start = bytes.indexOf(10, at) + 1;
        const size = Number(bytes.toString("latin1", at, start).split(" ")[2]);
        at = start + size + 1;
        return bytes.subarray(start, start + size);
      });
    });
  });

  afterAll(() => cases.clean());

  const merged = (texts: Texts, favorTheirs: boolean) => {
    const [base, ours, theirs] = texts.map((side) => Buffer.from(side));
    return binding.gitMergeText(base!, ours!, theirs!, ...labels, 7, favorTheirs)!;
  };

  it.each(Object.keys(ROWS))("is git's: %s", (name) => {
    const i = Object.keys(ROWS).indexOf(name);
    const { text: plain, conflicts } = merged(rows[i]!, false);
    expect(plain.toString()).toBe(gits[i]!.toString());
    expect(conflicts).toBe(gits[i]!.toString().split(`<<<<<<< ${labels[0]}`).length - 1);
    expect(merged(rows[i]!, true)).toEqual({ text: gits[all.length + i], conflicts: 0 });
  });

  it("is git's for random texts", () => {
    const wrong = drawn.filter((texts, i) =>
      [false, true].some(
        (favor) => !merged(texts, favor).text.equals(gits[(favor ? all.length : 0) + rows.length + i]!),
      ),
    );
    expect(wrong).toEqual([]);
  });

  it("marks as many as it tells and writes a marker of the size asked", () => {
    const { text: marked, conflicts } = binding.gitMergeText(
      Buffer.from("a\n"),
      Buffer.from("b\n"),
      Buffer.from("c\n"),
      "x",
      "",
      3,
      false,
    )!;
    expect([marked.toString(), conflicts]).toEqual(["<<< x\nb\n===\nc\n>>>\n", 1]);
  });
});
