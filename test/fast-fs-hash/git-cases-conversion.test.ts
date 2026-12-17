import { readFileSync, utimesSync, writeFileSync } from "node:fs";

import type { GitFileStatus } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const cases = new GitCases("git-cases-conversion");

afterAll(() => cases.clean());

/** Contents apart in their line ends, in what makes git call a file binary, and in how they end. */
const TEXTS: Readonly<Record<string, string>> = {
  lf: "a\nb\nc\n",
  crlf: "a\r\nb\r\nc\r\n",
  mixed: "a\r\nb\nc\r\n",
  "lone-cr": "a\nb\rc\n",
  "crlf-lone-cr": "a\r\nb\rc\r\n",
  "crlf-nul": "a\r\nb\0\r\nc\r\n",
  "lf-nul": "a\nb\0\nc\n",
  cr: "a\rb\rc\r",
  "crlf-sub": "a\r\nb\r\n\x1a",
  control: "\x01\x02\x03\x04\r\nab\r\n",
  empty: "",
  "no-end": "a\r\nb",
  "cr-end": "a\r\nb\r",
};

const ATTRIBUTES = [
  "",
  "text",
  "-text",
  "text=auto",
  "eol=lf",
  "eol=crlf",
  "text eol=crlf",
  "text=auto eol=crlf",
  "text=auto eol=lf",
  "-text eol=crlf",
  "crlf",
  "-crlf",
  "crlf=input",
  "crlf=auto",
  "text=bogus",
  "eol=bogus",
  "binary",
  "eol",
  "-eol",
  "text=input",
  "text=crlf",
];

/** Those under which no line end is converted, whatever the config. */
const NEVER = new Set(["-text", "-text eol=crlf", "-crlf", "binary"]);

describe("GitRepository.status and what git converts", () => {
  const dir = `${cases.dir}/line-ends`;
  const kinds = Object.keys(TEXTS);
  const files = ATTRIBUTES.flatMap((attributes, i) =>
    kinds.flatMap((indexed) =>
      kinds.map((onDisk) => ({ name: `a${i}/${indexed}/${onDisk}`, attributes, indexed, onDisk })),
    ),
  );
  const names = files.map((file) => file.name);
  let config = "";

  /** Each kind in the index against each on disk, under each attribute; no stat known, so every file is compared. */
  beforeAll(() => {
    cases.git(cases.dir, "init", "-q", "-b", "main", dir);
    config = readFileSync(`${dir}/.git/config`, "utf8");
    const ids = new Map(kinds.map((kind) => [kind, cases.blob(dir, TEXTS[kind]!)]));
    cases.puts(dir, Object.fromEntries(files.map(({ name, onDisk }) => [name, TEXTS[onDisk]!])));
    cases.puts(dir, {
      ".gitattributes": ATTRIBUTES.map((attributes, i) => (attributes ? `a${i}/** ${attributes}\n` : "")).join(""),
    });
    const info = files.map(({ name, indexed }) => `100644 ${ids.get(indexed)}\t${name}\n`).join("");
    cases.gitIn(dir, info, "update-index", "--index-info");
  });

  it.each([
    ["no setting", ""],
    ["core.autocrlf true", "autocrlf = true"],
    ["core.autocrlf INPUT", "autocrlf = INPUT"],
    ["core.autocrlf True, core.eol LF", "autocrlf = True\n\teol = LF"],
    ["core.eol crlf", "autocrlf = False\n\teol = CRLF"],
  ])("is never wrong about line ends, and unknown only for a CR git may convert: %s", async (_name, setting) => {
    // Without the index written back, so that each setting meets files compared whole
    writeFileSync(`${dir}/.git/config`, `${config}[core]\n\tsafecrlf = false\n\t${setting}\n`);
    const index = readFileSync(`${dir}/.git/index`);
    const ours = cases.repository(dir).statusSync(names.map((name) => `${dir}/${name}`));
    const says = (await cases.states(dir, names))!;
    writeFileSync(`${dir}/.git/index`, index);

    const isLeft = ({ onDisk, attributes }: (typeof files)[number]) =>
      TEXTS[onDisk]!.includes("\r") && !NEVER.has(attributes);
    const wrong = files.filter((file, i) => ours[i] !== says[i] && !(ours[i] === "unknown" && isLeft(file)));
    expect(wrong.map(({ name, attributes }) => [name, attributes])).toEqual([]);
    const count = (states: readonly GitFileStatus[], state: GitFileStatus) =>
      states.filter((each) => each === state).length;
    expect([count(says, "clean") > 200, count(says, "modified") > 2000, count(ours, "unknown") > 0]).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("knows a file that is as git wrote it, and leaves a changed one to git: ident, filters, encodings", async () => {
    const root = cases.init();
    cases.git(root, "config", "filter.up.clean", "tr a-z A-Z");
    cases.git(root, "config", "filter.up.smudge", "tr A-Z a-z");
    const id = "$" + "Id";
    cases.puts(root, {
      ".gitattributes": [
        "i* ident\ni-off -ident\ni-value ident=x\ni-none !ident",
        "f filter=up\nf-missing filter=none\nf-set filter\nf-off -filter",
        "e working-tree-encoding=UTF-16\ne-same working-tree-encoding=utf-8\n",
      ].join("\n"),
      i: `${id}$\n`,
      "i-long": `${id}: 0123 $\n`,
      "i-off": `${id}: 1 $\n`,
      "i-value": `${id}: 1 $\n`,
      "i-none": `${id}: 1 $\n`,
      f: "abc\n",
      "f-missing": "abc\n",
      "f-set": "abc\n",
      "f-off": "abc\n",
      e: Buffer.from(`${String.fromCodePoint(0xfeff)}abc\n`, "utf16le"),
      "e-same": "abc\n",
    });
    const names = ["i", "i-long", "i-off", "i-value", "i-none", "f", "f-missing", "f-set", "f-off", "e", "e-same"];
    const past = new Date(1e12);
    for (const name of names) {
      utimesSync(`${root}/${name}`, past, past);
    }
    cases.git(root, "add", ".");
    const clean = names.map((name): [string, GitFileStatus] => [name, "clean"]);
    await cases.expectStates(root, Object.fromEntries(clean));

    const same = new Set(["i", "i-off", "f", "e"]);
    cases.puts(root, { i: `${id}: 99 $\n`, "i-long": `${id}: 98765 $ x\n`, "i-off": `${id}: 1 $\n` });
    cases.puts(root, { "i-value": `${id}: 2 $\n`, "i-none": `${id}: 2 $\n`, f: "ABC\n" });
    cases.puts(root, { "f-missing": "abd\n", "f-set": "abd\n", "f-off": "abd\n", "e-same": "abd\n" });
    cases.puts(root, { e: Buffer.from(`${String.fromCodePoint(0xfeff)}abc\n`, "utf16le") });
    const now = (name: string): GitFileStatus => (same.has(name) ? "clean" : "modified");
    const isLeft = (name: string) => ["i", "i-long", "f", "f-missing", "e"].includes(name);
    const rows = (wanted: boolean) =>
      Object.fromEntries(names.filter((name) => isLeft(name) === wanted).map((name) => [name, now(name)]));
    await cases.expectStates(root, rows(false), { left: rows(true) });
  });
});
