/** The line comparison of git-lines-core.h against git diff --numstat, -U0 and -U1. */

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";

type Text = string | Buffer;

/** diff.algorithm's words, by the number the binding takes. */
const ALGORITHMS = ["myers", "minimal", "patience", "histogram"] as const;
type Algorithm = (typeof ALGORITHMS)[number];

/** What is told of a pair: the counts of --numstat, null for a binary one, then the changes, a line each. */
interface Told {
  readonly removed: number | null;
  readonly added: number | null;
  /** -U0's hunks. */
  readonly hunks: string;
  /** What -U1 shows changed, a hunk of -U0 each. */
  readonly context: string;
}

const numbered = (n: number, prefix = "line "): string[] => Array.from({ length: n }, (_, i) => prefix + i);
const text = (lines: readonly string[]): string => lines.map((line) => line + "\n").join("");
const same = (line: string, n: number): string[] => Array.from({ length: n }, () => line);
const words = (line: string): string => text(line.split(" "));
const nulAt = (at: number): Buffer => Buffer.from("a\n".repeat(5000)).fill(0, at, at + 1);

/** `lines` with those at `at` replaced, each by what `by` gives. */
const replaced = (lines: readonly string[], at: readonly number[], by: (i: number) => string[]): string[] =>
  lines.flatMap((line, i) => (at.includes(i) ? by(i) : [line]));

const HUNDRED_THOUSAND = numbered(100_000);

/** One of its "}" has 48 others and 152 lines `side` alone has in the 100 before and after it, "}" next to these. */
const crowded = (side: string): string[] => {
  const around = Array.from({ length: 100 }, (_, i) => (i % 4 === 1 && i < 96 ? "}" : side + i));
  const ends = Array.from({ length: 8 }, () => "}");
  return [...ends, ...[...around].reverse().map((line) => line + (line === "}" ? "" : "<")), "}", ...around, ...ends];
};

/** A copied block whose one line to begin it at stands `up` lines above its lowest place. */
const copied = (up: number): [string, string] => {
  const block = Array.from({ length: 104 }, (_, i) => (i === (174 - up) % 104 ? "t" : " " + i.toString(36)));
  const rest = block.slice(0, 70);
  return [text([" h", ...block, ...rest, " z"]), text([" h", ...block, ...block, ...rest, " z"])];
};

/** Blocks whose changed lines are partly equal once histogram's groups slid: of every second one a group is split. */
const comparedAgain = (blocks: number): [string, string] => {
  const side = (...of: readonly [string, string]) =>
    Array.from({ length: blocks }, (_, i) => [
      ...of[i % 2]!.split(" ").map((line) => line + i),
      ...numbered(8 + 2 * Math.log2((i + 1) & -(i + 1)), `${i}.`),
    ]).flat();
  return [text(side("p p q r", "p q q q")), text(side("q p q p q", "r q r q q r"))];
};

const PAIRS: Readonly<Record<string, readonly [Text, Text]>> = {
  "the same text": ["a\nb\n", "a\nb\n"],
  "no line end at the old end": ["a\nb", "a\nb\n"],
  "no line end at the new end": ["a\nb\n", "a\nb"],
  "no line end at either end": ["a\nb", "x\na\nb"],
  "a last line changed with no line end": ["a\nb", "a\nc"],
  "one text a start of the other, inside a line": ["ab", "abc"],
  "CRLF turned into LF": ["a\r\nb\r\nc\r\n", "a\nb\nc\n"],
  "a CR alone, which ends no line": ["a\rb\rc\n", "a\rx\rc\n"],
  "both empty": ["", ""],
  "all added": ["", "a\nb\nc\n"],
  "all added with no line end": ["", "a\nb"],
  "all removed": ["a\nb\nc\n", ""],
  "one empty line added": ["", "\n"],
  "added at the start": ["b\nc\n", "a\nb\nc\n"],
  "added at the end": ["b\nc\n", "b\nc\nd\n"],
  "removed in the middle": [text(numbered(20)), text(numbered(20).filter((_, i) => i < 7 || i > 9))],
  "a repeated line once more": ["a\n".repeat(5), "a\n".repeat(6)],
  "a repeated line between others once less": ["x\n" + "a\n".repeat(5) + "y\n", "x\n" + "a\n".repeat(4) + "y\n"],
  "a line repeated 3,000 times more": ["a\n".repeat(4000), "a\n".repeat(7000)],
  "very long lines, their last byte changed": [
    "x".repeat(1 << 20) + "a\ny\n" + "z".repeat(300_000),
    "x".repeat(1 << 20) + "b\ny\n" + "z".repeat(300_000),
  ],
  "100,000 lines with a few changes": [
    text(HUNDRED_THOUSAND),
    text(replaced(HUNDRED_THOUSAND, [0, 999, 50_000, 50_001, 99_999], (i) => (i === 999 ? [] : ["new " + i, "more"]))),
  ],
  "nothing in common": [text(numbered(30_000, "old ")), text(numbered(20_000, "new "))],
  "one line against 50,000 without it": ["a\n", text(numbered(50_000))],
  "one line against 50,000 with it": ["line 777\n", text(numbered(50_000))],
  "50,000 lines against one with it": [text(numbered(50_000)), "line 777\n"],
  "bytes that are no UTF-8": [
    Buffer.from([0xff, 10, 0xfe, 10, 0xc3, 10]),
    Buffer.from([0xff, 10, 0xc3, 10, 0xc3, 0x28, 10]),
  ],
  "a NUL at byte 7,999 of the old text": [nulAt(7999), "a\n"],
  "a NUL at byte 7,999 of the new text": ["a\n", nulAt(7999)],
  "a NUL at byte 8,000": [nulAt(8000), nulAt(8002)],
  // git diff -U0 compares but the start, where a line held 16 times is frequent, --numstat all, where one held 64 is.
  "a line frequent only without the equal end": [
    text([...same("}", 50), ...numbered(10, "o"), "}", ...numbered(10, "p"), ...numbered(4000)]),
    text([...same("}", 50), ...numbered(10, "n"), "}", ...numbered(10, "m"), ...numbered(4000)]),
  ],
  "a frequent line with just enough others around": [
    text([...same("}", 90), ...crowded("o"), "end"]),
    text([...same("}", 90), ...crowded("n"), "end", "end"]),
  ],
  "a line held 1,500 times of a million": [
    text([...same("x", 1 << 20), ...same("}", 1500), ...numbered(10, "o"), "}", ...numbered(10, "p")]),
    text([...same("x", 1 << 20), ...same("}", 1500), ...numbered(10, "n"), "}", ...numbered(10, "m")]),
  ],
  "a method added before one that ends alike": [
    "class A {\n  a() {\n    x();\n  }\n\n  b() {\n    x();\n  }\n}\n",
    "class A {\n  a() {\n    x();\n  }\n\n  c() {\n    x();\n  }\n\n  b() {\n    x();\n  }\n}\n",
  ],
  "groups joined, then less free to slide than the first": [
    words("l0 l1 l2 l0 l1 l2 l2"),
    words("l2 l1 l0 l0 l1 l1 l2 l1 l1 l2 l1 l1 l2 l1 l2 l2 l1"),
  ],
  "a last line equal, the changed one before it starting with the same bytes": [
    "h\n  a\n    b\n",
    "h\n  a\n  a\n    b\n    b\n",
  ],
  "a group that slides beside another, with a line of its own in it": [words("a b"), words("b a c b")],
  "a group that joins one above, beside another with an equal line": [words("a b"), words("c b a c b")],
  "a line in both groups that the new text's slide brings together": [words("a b c"), words("c b a c")],
  "2,000 blocks whose groups are compared again": comparedAgain(2000),
  "a line only patience cuts at": [words("a a a u b b b"), words("b b b u a a a")],
  "a good place 100 lines up": copied(100),
  "a good place 101 lines up": copied(101),
};

/** A generator of numbers below 1, always the same ones for a seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Maker {
  readonly #next: () => number;

  public constructor(seed: number) {
    this.#next = random(seed);
  }

  public int(below: number): number {
    return Math.floor(this.#next() * below);
  }

  public pick<T>(from: readonly T[]): T {
    return from[this.int(from.length)]!;
  }

  public lines(n: number, line: () => string): string[] {
    return Array.from({ length: n }, line);
  }

  /** `lines` with parts added, removed, replaced, doubled and copied, one line in `every` on average. */
  public edited(lines: readonly string[], line: () => string, every: number, most: number): string[] {
    const out: string[] = [];
    for (let i = 0; i < lines.length;) {
      const kind = this.int(every * 5);
      const size = 1 + this.int(most);
      const from = this.int(lines.length);
      if (kind === 0) {
        i += size;
      } else if (kind === 1) {
        out.push(...this.lines(size, line));
      } else if (kind === 2) {
        out.push(...this.lines(size, line));
        i += size;
      } else if (kind === 3) {
        out.push(...lines.slice(Math.max(0, i - size), i), lines[i++]!);
      } else if (kind === 4) {
        out.push(...lines.slice(from, from + size));
      } else {
        out.push(lines[i++]!);
      }
    }
    return out;
  }

  /** A small pair full of equal, blank and indented lines. */
  public small(): [Text, Text] {
    const names = this.pick([1, 2, 3, 12, 400]);
    const space = this.pick([
      ["", "  ", "    ", "      "],
      ["", "", "\t", "\t\t", " \t"],
      ["", "\r", "\f", "\v", " "],
    ]);
    const line = (): string => {
      const of = this.int(5);
      return this.pick(space) + (of === 0 ? "" : of === 1 ? "}" : "w" + this.int(names));
    };
    const old = this.lines(this.int(this.pick([6, 20, 60, 200])), line);
    const now = this.edited(old, line, this.pick([2, 5, 20]), this.pick([1, 3, 10]));
    const ended = (lines: string[]): string => (this.int(6) === 0 ? lines.join("\n") : text(lines));
    return [ended(old), ended(now)];
  }

  /** A pair whose old text has each line `times` times. */
  public held(times: number): [Text, Text] {
    const names = 1 + this.int(3);
    const old = Array.from({ length: times * names }, (_, i) => "w" + (i % names));
    for (let i = old.length - 1; i > 0; --i) {
      const with_ = this.int(i + 1);
      [old[i], old[with_]] = [old[with_]!, old[i]!];
    }
    return [text(old), text(this.edited(old, () => "w" + this.int(names + 1), 3, 4))];
  }

  /** A pair whose search passes its cost limit. */
  public costly(): [Text, Text] {
    const names = this.pick([8, 60, 2000]);
    const line = (): string => "w" + this.int(names);
    const old = this.lines(3000, line);
    return [text(old), text(this.int(3) === 0 ? this.lines(2000, line) : this.edited(old, line, 1, 4))];
  }

  /** A pair whose search stops at a point well reached, after a run of 20 equal lines. */
  public longRuns(): [Text, Text] {
    const line = (): string => "l" + this.int(60);
    const old = this.lines(30_000, line);
    const now: string[] = [];
    for (let at = 0; at < old.length;) {
      const end = at + 1 + this.int(60);
      now.push(...old.slice(at, end), ...this.lines(this.int(16), line));
      at = end + (this.#next() < 0.3 ? this.int(10) : 0);
    }
    return [text(old), text(now)];
  }
}

const bytes = (content: Text): Buffer => (typeof content === "string" ? Buffer.from(content) : content);

function ours([from, to]: readonly [Text, Text], algorithm: Algorithm = "myers", indents = true): Told {
  const by = ALGORITHMS.indexOf(algorithm);
  const counts = binding.gitLines(bytes(from), bytes(to), false, false, by, indents)!;
  if (counts.binary) {
    return { removed: null, added: null, hunks: "", context: "" };
  }
  const changes = (context: boolean): string => {
    const hunks = binding.gitLines(bytes(from), bytes(to), true, context, by, indents)!.hunks;
    return text(Array.from({ length: hunks.length / 4 }, (_, i) => hunks.subarray(i * 4, (i + 1) * 4).join(" ")));
  };
  return { removed: counts.removed, added: counts.added, hunks: changes(false), context: changes(true) };
}

/** The changes in git's patch of files named by numbers, by their names: the lines removed and added side by side. */
function changesOf(patch: string): Map<string, string> {
  const changes = new Map<string, string>();
  let name = "";
  const next = [0, 0]; // the number of each side's next line
  let change = [0, 0];
  const end = () => {
    if (change[0] !== 0 || change[1] !== 0) {
      const fields = change.flatMap((count, side) => [next[side]! - (count === 0 ? 1 : count), count]);
      changes.set(name, `${changes.get(name) ?? ""}${fields.join(" ")}\n`);
    }
    change = [0, 0];
  };
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(,0)?\S* \+(\d+)(,0)?/.exec(line);
    const side = "-+".indexOf(line[0] ?? " ");
    if (hunk !== null) {
      end();
      next[0] = Number(hunk[1]) + (hunk[2] === undefined ? 0 : 1);
      next[1] = Number(hunk[3]) + (hunk[4] === undefined ? 0 : 1);
    } else if (line.startsWith("diff --git ")) {
      end();
      name = /^diff --git a\/(\d+) /.exec(line)![1]!;
      next.fill(0);
    } else if (next[0] === 0 && next[1] === 0) {
      continue; // between a file's name and its first hunk
    } else if (side >= 0) {
      ++next[side]!;
      ++change[side]!;
    } else if (line[0] !== "\\") {
      end();
      ++next[0]!;
      ++next[1]!;
    }
  }
  end();
  return changes;
}

const cases = new GitCases("git-lines");

/** What git tells of each pair, read by one git for the counts and one for each kind of changes. */
function gits(pairs: readonly (readonly [Text, Text])[], algorithm: Algorithm = "myers", indents = true): Told[] {
  const by = [`--diff-algorithm=${algorithm}`, indents ? "--indent-heuristic" : "--no-indent-heuristic"];
  const repo = cases.init();
  const [from, to] = cases.trees(
    repo,
    ([0, 1] as const).map((side) => Object.fromEntries(pairs.map((pair, i) => [String(i), pair[side]]))),
  );
  const counts = new Map<string, readonly [added: string, removed: string]>();
  for (const line of cases.git(repo, "diff", "--no-renames", ...by, "--numstat", from!, to!).split("\n")) {
    const [added, removed, name] = line.split("\t");
    counts.set(name!, [added!, removed!]);
  }
  const [hunks, context] = ["-U0", "-U1"].map((lines) =>
    changesOf(cases.git(repo, "diff", "--no-renames", ...by, lines, from!, to!)),
  );
  const count = (figure: string): number | null => (figure === "-" ? null : Number(figure));
  return pairs.map((_, i) => {
    const [added, removed] = counts.get(String(i)) ?? ["0", "0"];
    const of = (changes: Map<string, string>) => changes.get(String(i)) ?? "";
    return { removed: count(removed), added: count(added), hunks: of(hunks!), context: of(context!) };
  });
}

afterAll(() => cases.clean());

// git compares a group by histogram again where it slid beside another since 2.54
describe.each(ALGORITHMS.map((name) => [name, name !== "histogram" || gitIs(54)] as const))(
  "the lines two texts differ in by %s",
  (algorithm, comparable) => {
    const names = Object.keys(PAIRS);
    let told: Told[] = [];
    beforeAll(() => {
      told = comparable ? gits(Object.values(PAIRS), algorithm) : [];
    });

    it.skipIf(!comparable).each(names)("are git's: %s", (name) => {
      expect(ours(PAIRS[name]!, algorithm)).toEqual(told[names.indexOf(name)]);
    });

    it.skipIf(!comparable).each([
      ["small ones full of equal lines", 1500, (maker: Maker) => maker.small()],
      ["small ones, their hunks slid by no indentation", 1500, (maker: Maker) => maker.small(), false],
      ["those of lines held 63 to 66 times", 400, (maker: Maker, i: number) => maker.held(63 + (i % 4))],
      ["those past the cost limit", 24, (maker: Maker) => maker.costly()],
      ["two whose search meets long equal runs", 2, (maker: Maker) => maker.longRuns(), true, [19, 29]],
    ])("are git's in random pairs: %s", (_name, count, make, indents = true, seeds: readonly number[] = []) => {
      const pairs = Array.from({ length: count }, (_, i) => make(new Maker(seeds[i] ?? i + 1), i));
      const expected = gits(pairs, algorithm, indents);

      expect(expected.filter((each) => each.hunks.split("\n").length > 2).length).toBeGreaterThan(count / 3);
      expect(pairs.map((pair) => ours(pair, algorithm, indents))).toEqual(expected);
    });
  },
);

describe("the lines two texts differ in", () => {
  const names = Object.keys(PAIRS);

  it("are by histogram, whatever git is installed, those of git 2.54 where a group slides beside another", () => {
    // The first is the example of git's own change; its lines that stay are no part of the hunks
    const pairs: [from: string, to: string, hunks: string][] = [
      ["A\n\nA\nA\nA\n\nA\nA\nA\n", "A\n\nA\nx\nA\n\nA\nA\nA\n", "4 1 4 1\n"],
      [words("a b"), words("b a c b"), "0 0 1 1\n1 0 3 1\n"],
      [words("a b c"), words("c b a c"), "0 0 1 2\n2 1 3 0\n"],
    ];
    expect(pairs.map(([from, to]) => ours([from, to], "histogram").context)).toEqual(pairs.map(([, , hunks]) => hunks));
  });

  it("take a few moves of each group where thousands are compared again", () => {
    const blocks = 2000;
    const [from, to] = comparedAgain(blocks);
    const groupMoves = binding.gitLines(bytes(from), bytes(to), false, false, 3)!.groupMoves;

    expect(groupMoves).toBeGreaterThan(blocks);
    expect(groupMoves).toBeLessThan(blocks * 20);
  });

  it("are counted as --numstat does without the hunks and as -U1 shows them, as -U0 does for its hunks", () => {
    const name = "a line frequent only without the equal end";
    const [from, to] = PAIRS[name]!;
    const { removed, hunks, context } = gits(Object.values(PAIRS))[names.indexOf(name)]!;
    const sum = (changes: string) =>
      changes.split("\n").reduce((lines, change) => lines + Number(change.split(" ")[1] ?? 0), 0);
    const ofPair = (...asked: [hunks: boolean, context?: boolean]) =>
      binding.gitLines(bytes(from), bytes(to), ...asked)!.removed;

    expect(sum(hunks)).not.toBe(removed);
    expect(sum(context)).toBe(removed);
    expect([ofPair(false), ofPair(true, true), ofPair(true)]).toEqual([removed, removed, sum(hunks)]);
  });
});
