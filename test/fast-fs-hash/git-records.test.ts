/** Native answers' texts as records: refs and worktrees given as a string or, where no string holds them, as bytes that
 *  recordsOf cuts where a record ends, at most `most` bytes decoded at a time, a record longer than that whole; lines
 *  given as bytes alone. */

import { describe, expect, it } from "vite-plus/test";

import { linesOf, recordsOf, refListOf, refsOf, worktreesOf } from "../../packages/fast-fs-hash/src/git/git-records";

describe("recordsOf", () => {
  it.each([
    ["ended records", "ab\ncd\n\nef\n", ["ab", "cd", "", "ef"]],
    ["a last record with no end, which is none", "ab\ncdef", ["ab"]],
    ["nothing", "", []],
    ["no end at all", "abcdef", []],
    ["one record longer than every window", "abcdefgh\ni\n", ["abcdefgh", "i"]],
  ])("gives the same records of %s however few bytes are decoded at once", (_name, text, records) => {
    const bytes = Buffer.from(text);
    for (let most = 1; most <= bytes.length + 1; ++most) {
      expect([most, recordsOf(bytes, "\n", "utf8", most)]).toEqual([most, records]);
    }
  });

  it.each([
    ["all of it, as it fits a window", "ab\ncd\nef", 9, [[0, 8]]],
    ["all of it, as long as a window", "ab\ncd\nef", 8, [[0, 8]]],
    [
      "as many whole records as a window holds, then the rest",
      "ab\ncd\nef",
      4,
      [
        [0, 3],
        [3, 6],
        [6, 8],
      ],
    ],
    [
      "a record longer than the window whole",
      "abcdefgh\ni\n",
      1,
      [
        [0, 9],
        [9, 11],
      ],
    ],
  ])("decodes %s", (_name, text, most, windows) => {
    const bytes = Buffer.from(text);
    const decoded: [number | undefined, number | undefined][] = [];
    const toString = bytes.toString.bind(bytes);
    bytes.toString = (encoding?: BufferEncoding, start?: number, end?: number) => {
      decoded.push([start, end]);
      return toString(encoding, start, end);
    };
    expect(recordsOf(bytes, "\n", "utf8", most)).toEqual(text.split("\n").slice(0, -1));
    expect(decoded).toEqual(windows);
  });

  it("decodes characters of several bytes whole, as records end only at an ASCII end", () => {
    const bytes = Buffer.from("é\0üü\0€\0");
    for (let most = 1; most <= bytes.length; ++most) {
      expect([most, recordsOf(bytes, "\0", "utf8", most)]).toEqual([most, ["é", "üü", "€"]]);
    }
  });

  it("decodes latin1 as latin1", () => {
    expect(recordsOf(Buffer.from([0xff, 0x0a, 0xe9, 0x0a]), "\n", "latin1", 2)).toEqual(["ÿ", "é"]);
  });
});

describe("native texts of refs and worktrees given as a string or as bytes, lines as bytes", () => {
  const refs = `${"1".repeat(40)} refs/heads/é\n\n${"2".repeat(40)} refs/tags/t refs/heads/é\n link\n`;
  const trees = `/a\0${"1".repeat(40)}\0refs/heads/é\0l\0why é\0/b\0\0\0b\0\0/c\0\0\0d\0\0/d\0\0\0p\0\0/e\0\0\0l\0\0`;
  const lines = "ab\n\xe9\n\n";

  it.each([
    ["refsOf", refsOf, refs],
    ["refListOf", refListOf, refs],
    ["worktreesOf", worktreesOf, trees],
  ] as const)("%s answers the same of either", (_name, of, text) => {
    const answer = of(text);
    expect(answer).not.toEqual([]);
    expect(of(Buffer.from(text))).toEqual(answer);
    expect(of(null)).toBeNull();
  });

  it("refsOf and refListOf take an empty line for no ref, and a ref with no id for a link", () => {
    const tip = { name: "refs/heads/é", oid: "1".repeat(40), target: null };
    const tag = { name: "refs/tags/t", oid: "2".repeat(40), target: "refs/heads/é" };
    const link = { name: "link", oid: null, target: null };
    expect(refsOf(refs)).toEqual([tip, null, tag, link]);
    expect(refListOf(`${"1".repeat(40)} refs/heads/é\n link\n`)).toEqual([tip, link]);
  });

  it("worktreesOf reads five fields a work tree, its marks told apart", () => {
    expect(worktreesOf(trees)).toEqual([
      {
        path: "/a",
        head: "1".repeat(40),
        branch: "refs/heads/é",
        bare: false,
        detached: false,
        locked: "why é",
        prunable: false,
      },
      { path: "/b", head: null, branch: null, bare: true, detached: false, locked: null, prunable: false },
      { path: "/c", head: null, branch: null, bare: false, detached: true, locked: null, prunable: false },
      { path: "/d", head: null, branch: null, bare: false, detached: false, locked: null, prunable: true },
      { path: "/e", head: null, branch: null, bare: false, detached: false, locked: "", prunable: false },
    ]);
  });

  it("linesOf decodes latin1 lines, as recordsOf decodes them window by window", () => {
    const bytes = Buffer.from(lines, "latin1");
    expect(linesOf(bytes)).toEqual(["ab", "\xe9", ""]);
    expect(recordsOf(bytes, "\n", "latin1", 1)).toEqual(linesOf(bytes));
    expect(linesOf(null)).toBeNull();
  });
});
