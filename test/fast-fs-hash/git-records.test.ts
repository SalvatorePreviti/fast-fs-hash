/** recordsOf, which cuts a native answer's text into records, at most `most` bytes decoded at a time. */

import { describe, expect, it } from "vite-plus/test";

import { recordsOf } from "../../packages/fast-fs-hash/src/git/git-records";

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
