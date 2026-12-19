import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { GitCases, INDEX } from "./_git-cases";

const isWindows = process.platform === "win32";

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

/** What git tells the index's line ends by: a text with CRLFs, one without, and a binary. */
const INDEXED = { lf: TEXTS.lf!, mixed: TEXTS.mixed!, binary: TEXTS["crlf-nul"]! };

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

const FORMATS = ["raw", "numstat", "hunks"] as const;

describe("GitRepository and what git converts", () => {
  const dir = `${cases.dir}/line-ends`;
  const kinds = Object.keys(TEXTS);
  const files = ATTRIBUTES.flatMap((_, i) =>
    kinds.flatMap((kind) => {
      const onDisk = TEXTS[kind]!;
      const indexed = { same: onDisk, converted: onDisk.replaceAll("\r\n", "\n"), ...INDEXED };
      return Object.entries(indexed).map(([as, text]): [string, string, string] => [
        `a${i}/${kind}/${as}`,
        text,
        onDisk,
      ]);
    }),
  );
  let config = "";

  /** Each kind on disk, under each attribute, against the index's; no stat known, so every file is compared. */
  beforeAll(() => {
    cases.git(cases.dir, "init", "-q", "-b", "main", dir);
    config = readFileSync(`${dir}/.git/config`, "utf8");
    cases.puts(dir, {
      ".gitattributes": ATTRIBUTES.map((attributes, i) => (attributes ? `a${i}/** ${attributes}\n` : "")).join(""),
    });
    stage(dir, files);
  });

  it.each([
    ["no setting", ""],
    ["core.autocrlf true", "autocrlf = true"],
    ["core.autocrlf INPUT", "autocrlf = INPUT"],
    ["core.autocrlf True, core.eol LF", "autocrlf = True\n\teol = LF"],
    ["core.eol crlf", "autocrlf = False\n\teol = CRLF"],
  ])("converts line ends as git: %s", async (_name, setting) => {
    writeFileSync(`${dir}/.git/config`, `${config}[core]\n\tsafecrlf = false\n\t${setting}\n`);
    const counted = await expectSame(
      dir,
      files.map(([name]) => name),
    );
    expect([counted.clean > 200, counted.modified > 500]).toEqual([true, true]);
  });

  it("converts a file longer than a read, a CRLF or an ident cut between two", async () => {
    const root = cases.init();
    const id = "$" + "Id";
    const ATTRIBUTE = { t: "text", a: "text=auto", i: "ident", ti: "text ident", ai: "text=auto ident" };
    cases.puts(root, {
      ".gitattributes": Object.entries(ATTRIBUTE)
        .map(([name, states]) => `${name}/* ${states}\n`)
        .join(""),
    });
    // Each ends its first read (64 KiB) at another byte of what follows it
    const cuts = ["\r\n", `${id}: 1 $\n`, `${id}: ${"x".repeat(70_000)} $\r\n`, `${id}: 1\r\n$\n`, "\r\r\n", `${id}:`];
    const texts = cuts.flatMap((cut) =>
      Array.from({ length: Math.min(cut.length, 8) + 1 }, (_, before) => "a".repeat(65_536 - before) + cut + "b\r\n"),
    );
    const onDisk = [...texts, `${"a\r\n".repeat(400_000)}`, `${"a\r\n".repeat(65_536)}\r`];
    const rows = Object.keys(ATTRIBUTE).flatMap((folder) =>
      onDisk.flatMap((text, i): [string, string, string][] => [
        [`${folder}/same${i}`, text, text],
        [`${folder}/lf${i}`, text.replaceAll("\r\n", "\n"), text],
        [`${folder}/both${i}`, text.replaceAll("\r\n", "\n").replace(/\$Id: [^$\n]*\$/g, `${id}$`), text],
        [`${folder}/id${i}`, text.replace(/\$Id: [^$\n]*\$/g, `${id}$`), text],
      ]),
    );
    stage(root, rows);
    const counted = await expectSame(
      root,
      rows.map(([name]) => name),
    );
    expect([counted.clean > 100, counted.modified > 100]).toEqual([true, true]);
  });

  it("gives `$Id: …$` back its short form as git, whatever stands around it", async () => {
    const root = cases.init();
    const id = "$" + "Id";
    cases.puts(root, { ".gitattributes": "on/* ident\nauto/* ident text=auto\noff/* -ident\nvalue/* ident=x\n" });
    const onDisk = [
      `${id}$\n`,
      `${id}: 1 $\n`,
      `${id}:$`,
      `${id}:`,
      `${id}: 1`,
      `${id}: 1\n$ ${id}: 2 $`,
      `$${id}: 1 $${id}: 2 $$\n`,
      `${id}${id}: 1 $`,
      `$I$Id: \0\x01 $\r\n`,
      `${id}x: 1 $`,
      `$id: 1 $`,
      `a\r\n${id}: ${"\x01".repeat(9)}${"p".repeat(1500)} $\r\n`, // binary or not by what the ident holds
    ];
    const short = (text: string) => text.replace(/\$Id:[^$\n]*\$/g, `${id}$`);
    const rows = ["on", "auto", "off", "value"].flatMap((folder) =>
      onDisk.flatMap((text, i): [string, string, string][] => [
        [`${folder}/${i}`, text, text],
        [`${folder}/${i}-short`, short(text), text],
        [`${folder}/${i}-lf`, short(text).replaceAll("\r\n", "\n"), text],
        [`${folder}/${i}-other`, "other\n", text],
      ]),
    );
    stage(root, rows);
    const counted = await expectSame(
      root,
      rows.map(([name]) => name),
    );
    expect([counted.clean > 40, counted.modified > 60]).toEqual([true, true]);
  });

  it.skipIf(isWindows)("decodes a working-tree-encoding as git, or takes what it cannot decode as it is", async () => {
    const root = cases.init();
    const text = `a\r\né $${"Id"}: 1 $\r\n\u{1F600}\n`;
    const utf16 = Buffer.from(text, "utf16le");
    const utf32 = Buffer.from(new Uint32Array(Array.from(text, (each) => each.codePointAt(0)!)).buffer);
    const bom = (marked: Buffer, size: number) =>
      Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]).subarray(0, size), marked]);
    const contents: Readonly<Record<string, Buffer>> = {
      utf8: Buffer.from(text),
      "utf8-crlf": Buffer.from("a\r\nb\r\n"),
      le: utf16,
      "le-bom": bom(utf16, 2),
      be: Buffer.from(utf16).swap16(),
      "be-bom": Buffer.from(bom(utf16, 2)).swap16(),
      "le-odd": bom(utf16, 2).subarray(0, -1),
      "le-half": Buffer.concat([bom(utf16, 2), Buffer.from([0x3d, 0xd8])]), // half a pair, at the end
      "le-lone": Buffer.concat([bom(Buffer.from([0x3d, 0xd8]), 2), utf16]),
      le32: utf32,
      "le32-bom": bom(utf32, 4),
      "be32-bom": Buffer.from(bom(utf32, 4)).swap32(),
      latin1: Buffer.from("a\r\ncaf\xe9\r\n", "latin1"),
      sjis: Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67, 0x0d, 0x0a]),
      iso2022: Buffer.from("\x1b$B%F%9%H\x1b(B\r\n\x1b$B%F%9%H\x1b(B\n"),
      mark: Buffer.from([0xff, 0xfe]),
      empty: Buffer.alloc(0),
      long: bom(Buffer.from("é\u{1F600}x\r\n".repeat(30_000), "utf16le"), 2),
      "long-odd": bom(Buffer.from(`z${"\u{1F600}".repeat(40_000)}`, "utf16le"), 2),
      "long-iso2022": Buffer.from("\x1b$B%F%9%H\x1b(Bab\n".repeat(20_000)),
    };
    const encodings = "UTF-16 utf16 UTF-16LE UTF-16BE UTF-16LE-BOM UTF-32 utf-32le latin-1 SHIFT-JIS".split(" ");
    const all = [...encodings, "ISO-2022-JP", "no-such", "UTF8", ""];
    const states = ["", " text=auto ident"];
    const folders = all.flatMap((encoding, i) =>
      states.map((state, j) => [`e${i}-${j}`, `${encoding}${state}`] as const),
    );
    const inIndex: Readonly<Record<string, string | Buffer>> = {
      text,
      lf: text.replaceAll("\r\n", "\n"),
      short: text.replaceAll("\r\n", "\n").replace(": 1 $", "$"),
      long: "é\u{1F600}x\n".repeat(30_000),
      iso2022: "テストab\n".repeat(20_000),
    };
    const rows = folders.flatMap(([folder]) =>
      Object.entries(contents).flatMap(([onDisk, bytes]) =>
        Object.entries({ ...inIndex, itself: bytes })
          .filter(([indexed]) => !/long|iso/.test(indexed) || /long/.test(onDisk))
          .map(([indexed, was]): [string, string | Buffer, Buffer] => [`${folder}/${indexed}/${onDisk}`, was, bytes]),
      ),
    );
    cases.puts(root, {
      ".gitattributes": folders.map(([folder, state]) => `${folder}/** working-tree-encoding=${state}\n`).join(""),
    });
    stage(root, rows);
    const counted = await expectSame(
      root,
      rows.map(([name]) => name),
    );
    expect([counted.clean > 100, counted.modified > 1000]).toEqual([true, true]);
  });

  describe.skipIf(isWindows)("a file with a character across any place it may be read in parts at", () => {
    let root = "";
    const utf16 = (text: string) => Buffer.from(`\u{FEFF}${text}`, "utf16le");
    const base64 = (run: string) => Buffer.from(run, "utf16le").swap16().toString("base64").replace(/=+$/, "");
    const encoded: Readonly<Record<string, readonly [char: string, encode: (text: string) => Buffer]>> = {
      "UTF-16": ["\u{1F600}", utf16],
      "UTF-16LE-BOM": ["\u{1F600}", utf16],
      "ISO-2022-JP": [
        "テ",
        (text) => Buffer.from(text.replace(/テ+/, (run) => `\x1b$B${"%F".repeat(run.length)}\x1b(B`)),
      ],
      HZ: ["中", (text) => Buffer.from(text.replace(/中+/, (run) => `~{${"VP".repeat(run.length)}~}`))],
      "EUC-TW": ["一", (text) => Buffer.from(text.replaceAll("一", "\x8e\xa1\xc4\xa1"), "latin1")],
      // Three bytes of one: more than the room first made for the text
      "TIS-620": ["ก", (text) => Buffer.from(text.replaceAll("ก", "\xa1"), "latin1")],
      "UTF-7": ["中", (text) => Buffer.from(text.replace(/中+/, (run) => `+${base64(run)}-`))],
    };
    const names = Object.keys(encoded);
    const rows = names.flatMap((name, i) => {
      const [char, encode] = encoded[name]!;
      // Past 1 KiB, past 64 KiB and, of one encoding, past the 1 MiB a file is decoded alone from
      return [600, 40_000, ...(i === 0 ? [600_000] : [])].flatMap((count) =>
        [0, 1, 2, 3].flatMap((shift): [string, string, Buffer][] => {
          const text = `${"a".repeat(shift)}${char.repeat(count)}\nb\n`;
          const at = `e${i}/${count}-${shift}`;
          return [
            [`${at}/same`, text, encode(text)],
            [`${at}/less`, text.slice(0, -2), encode(text)],
          ];
        }),
      );
    });

    beforeAll(() => {
      root = cases.init();
      cases.puts(root, {
        ".gitattributes": names.map((name, i) => `e${i}/** working-tree-encoding=${name}\n`).join(""),
      });
      stage(root, rows);
    });

    it("is decoded as git does", async () => {
      const counted = await expectSame(
        root,
        rows.map(([name]) => name),
      );
      expect([counted.clean > 15, counted.modified >= 52]).toEqual([true, true]); // not every iconv has all seven
    });

    it("has its lines counted as git does", async () => {
      expect(await cases.expectDiff(root, { format: "numstat" })).toContain("1\t0\te0/600-0/less\0");
    });
  });

  it.skipIf(isWindows)("leaves to git a file of over 128 MiB to decode", () => {
    const root = cases.repo({ f: "", ".gitattributes": "f working-tree-encoding=UTF-16LE\n" });
    const asked = (bytes: number) => {
      truncateSync(`${root}/f`, bytes);
      const repository = cases.repository(root);
      return [repository.statusSync([`${root}/f`])[0], repository.diffSync({ format: "name-status" })?.toString()];
    };
    expect(asked(2 ** 27)).toEqual(["modified", "M\0f\0"]);
    expect(asked(2 ** 27 + 2)).toEqual(["unknown", undefined]);
  });

  it("stops where git does: an encoding with no name, a filter required with no command or with a bare entry", async () => {
    for (const [attributes, filter] of [
      ["working-tree-encoding", ""],
      ["filter=x", "required = true"],
      ["filter=x", "clean"],
      ["filter=x", "process"],
      ["filter=x", "smudge"],
    ] as const) {
      const root = cases.repo({ f: "a\n", ".gitattributes": "" });
      appendFileSync(`${root}/.git/config`, `[filter "x"]\n\t${filter}\n`);
      cases.puts(root, { ".gitattributes": `f ${attributes}\n`, f: "b\n" });
      for (const format of FORMATS) {
        expect(await cases.expectDiff(root, { format }), `${attributes} ${filter} ${format}`).toBeNull();
      }
      expect(cases.repository(root).statusSync([`${root}/f`]), filter).toEqual(["unknown"]);
    }
  });

  it("leaves a file as it is under a filter that names no command, and to git under one that does", async () => {
    const root = cases.init();
    const filters: Readonly<Record<string, readonly string[]>> = {
      none: [],
      smudge: ["smudge=tr A-Z a-z"],
      empty: ["clean="],
      hidden: ["process=", "clean=tr a-z A-Z"],
      "with.dot": ["required=false"],
      up: ["clean=tr a-z A-Z", "smudge=tr A-Z a-z"],
    };
    const names = Object.keys(filters);
    for (const [name, entries] of Object.entries(filters)) {
      for (const entry of entries) {
        const at = entry.indexOf("=");
        cases.git(root, "config", `filter.${name}.${entry.slice(0, at)}`, entry.slice(at + 1));
      }
    }
    cases.puts(root, {
      ".gitattributes": `${names.map((name) => `${name}-* filter=${name}\n`).join("")}on-* filter\noff-* -filter\n`,
    });
    const all = [...names, "on", "off"];
    stage(
      root,
      all.flatMap((name): [string, string, string][] => [
        [`${name}-same`, "abc\n", "abc\n"],
        [`${name}-moved`, "abc\n", "abd\n"],
        [`${name}-up`, "ABC\n", "abc\n"],
      ]),
    );
    const left = { "up-same": "modified", "up-moved": "modified", "up-up": "clean" } as const;
    const told = all.filter((name) => name !== "up");
    await cases.expectStates(
      root,
      Object.fromEntries(
        told.flatMap((name) => [
          [`${name}-same`, "clean"],
          [`${name}-moved`, "modified"],
          [`${name}-up`, "modified"],
        ]),
      ),
      { left },
    );
    expect([cases.repository(root).changesSync(), cases.repository(root).diffSync({ to: INDEX })]).toEqual([
      null,
      expect.anything(),
    ]);
    cases.git(root, "update-index", "--force-remove", "up-same", "up-moved", "up-up");
    await expectSame(
      root,
      told.flatMap((name) => [`${name}-same`, `${name}-moved`, `${name}-up`]),
    );
  });

  describe.skipIf(isWindows)("under Git LFS's filter", () => {
    /** What git lfs clean prints, as its specification has a pointer; a file that is one goes through. */
    const CLEAN = `
      const bytes = require("node:fs").readFileSync(0);
      const id = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
      const kept = bytes.length === 0 || /^version https:..(git-lfs|hawser)/.test(bytes.toString("latin1"));
      const lines = ["version https://git-lfs.github.com/spec/v1", "oid sha256:" + id, "size " + bytes.length, ""];
      process.stdout.write(kept ? bytes : lines.join(String.fromCharCode(10)));
    `;
    const pointer = (text: string | Buffer) => {
      const id = createHash("sha256").update(text).digest("hex");
      return `version https://git-lfs.github.com/spec/v1\noid sha256:${id}\nsize ${Buffer.byteLength(text)}\n`;
    };
    /** A PATH of git alone, whatever is installed beside it, and one with the git-lfs above too. */
    const alone = { ...cases.env, PATH: `${cases.dir}/git` };
    const env = { ...cases.env, PATH: `${cases.dir}/lfs:${cases.dir}/git` };

    beforeAll(() => {
      const script = `${cases.dir}/lfs/clean.cjs`;
      cases.puts(`${cases.dir}/lfs`, {
        "clean.cjs": CLEAN,
        "git-lfs": `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`,
      });
      chmodSync(`${cases.dir}/lfs/git-lfs`, 0o755);
      const folder = cases.env.PATH!.split(":").find((each) => existsSync(`${each}/git`));
      mkdirSync(`${cases.dir}/git`);
      symlinkSync(`${folder}/git`, `${cases.dir}/git/git`);
    });

    const contents: Readonly<Record<string, string>> = {
      text: "abc\n",
      crlf: "a\r\nb\r\n",
      empty: "",
      pointer: pointer("abc\n"),
      "old-pointer": pointer("abc\n").replace("git-lfs.github", "hawser.github"),
      "1023": "x".repeat(1023),
      long: "0123456789abcde\n".repeat(20_000),
    };
    const repository = () => {
      const root = cases.init();
      const rows = Object.entries(contents).flatMap(([name, text]): [string, string, string][] => [
        [`${name}.bin`, text && !name.endsWith("pointer") ? pointer(text) : text, text],
        [`${name}-raw.bin`, text, text],
        [`${name}-other.bin`, pointer("other\n"), text],
      ]);
      cases.puts(root, { ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n" });
      stage(root, rows);
      cases.git(root, "config", "filter.lfs.clean", "git-lfs clean -- %f");
      cases.git(root, "config", "filter.lfs.required", "true");
      return { root, names: rows.map(([name]) => name) };
    };

    it("compares the pointer git-lfs would write, in process", async () => {
      const { root, names } = repository();
      const counted = await expectSame(root, names, env);
      expect([counted.clean > 5, counted.modified > 8]).toEqual([true, true]);
      const printed = await cases.ask(root, ["status", "--porcelain", "-z", "--no-renames"], env);
      expect(cases.repository(root, env).changesSync()).toEqual(printed);
      cases.puts(root, { new: "n\n", "new.bin": contents.long! });
      rmSync(`${root}/long.bin`);
      const text = await cases.expectDiff(root, { untracked: true, renames: true, format: "raw-numstat" }, { env });
      expect(text).toContain("new.bin");
    });

    it("leaves to git a filter that may do more, and a content only git-lfs can tell", async () => {
      const root = repository().root;
      const asked = (on = env) => cases.repository(root, on).statusSync([`${root}/text.bin`, `${root}/crlf-raw.bin`]);
      expect(asked()).toEqual(["clean", "modified"]);
      expect(asked(alone), "git-lfs not on PATH: git fails").toEqual(["unknown", "unknown"]);
      expect(await cases.states(root, ["text.bin"], false, alone)).toBeNull();
      expect(cases.failure).toContain("clean filter 'lfs' failed");
      for (const process of ["git-lfs filter-process", "git-lfs filter-process --skip"]) {
        cases.git(root, "config", "filter.lfs.process", process);
        expect(asked(), process).toEqual(["clean", "modified"]);
      }
      for (const [key, value] of [
        ["filter.lfs.process", "git-lfs filter-process && x"],
        ["lfs.extension.foo.clean", "foo"],
      ] as const) {
        cases.git(root, "config", key, value);
        expect(asked(), key).toEqual(["unknown", "unknown"]);
        cases.git(root, "config", "--unset", key);
      }
      cases.puts(root, { "text.bin": `${pointer("a")}more git-lfs\n` });
      expect(asked()).toEqual(["unknown", "modified"]);
    });
  });

  it("tells a file whose size moved with its content the same: changes() as git status, diff() as git diff", async () => {
    const root = cases.init();
    cases.git(root, "config", "core.autocrlf", "true");
    cases.puts(root, {
      ".gitattributes": "i ident\n",
      crlf: "a\r\nb\r\n",
      lf: "a\nb\n",
      i: `$${"Id"}$\n`,
      same: "a\r\nb\n",
    });
    const past = new Date(1e12);
    for (const name of ["crlf", "lf", "i", "same", ".gitattributes"]) {
      utimesSync(`${root}/${name}`, past, past);
    }
    cases.commit(root);
    cases.puts(root, { crlf: "a\nb\n", lf: "a\r\nb\r\n", i: `$${"Id"}: 1 $\n`, same: "a\nb\r\n" });
    expect(await cases.expectChanges(root)).toEqual([" M crlf", " M i", " M lf"]);
    expect(await cases.expectDiff(root, { format: "name-status" })).toBe("");
    await cases.expectStates(root, { crlf: "clean", lf: "clean", i: "clean", same: "clean" });
  });

  it("reads our side of a conflict for the line ends the index has", async () => {
    const root = cases.repo({ ".gitattributes": "", crlf: "0\n", lf: "0\n" });
    const sides = (crlf: string, lf: string) => {
      cases.puts(root, { crlf, lf });
      return cases.commit(root);
    };
    cases.git(root, "checkout", "-q", "-b", "theirs");
    sides("2\n", "2\r\n");
    cases.git(root, "checkout", "-q", "main");
    const ours = sides("1\r\n", "1\n");
    expect(() => cases.git(root, "merge", "theirs")).toThrow("exit 1:");
    cases.puts(root, { ".gitattributes": "* text=auto\n", crlf: "3\r\n", lf: "3\r\n" });
    for (const from of [ours, "theirs"]) {
      for (const format of FORMATS) {
        await cases.expectDiff(root, { from, format });
      }
    }
    cases.puts(root, { crlf: "1\r\n", lf: "1\r\n" });
    expect(await cases.expectDiff(root, { from: ours, format: "name-status" })).not.toContain("M\0crlf");
  });
});

/** Puts `rows` on disk and in the index, with no stat git could trust, and commits the index. */
function stage(
  dir: string,
  rows: readonly (readonly [name: string, indexed: string | Buffer, onDisk: string | Buffer])[],
) {
  const texts = [...new Set(rows.map((row) => row[1]))];
  const held = `${cases.dir}/blobs`;
  cases.puts(held, Object.fromEntries(texts.map((text, i) => [String(i), text])));
  const ids = cases.git(dir, "hash-object", "-w", "--no-filters", ...texts.map((_, i) => `${held}/${i}`)).split("\n");
  rmSync(held, { recursive: true });
  const idOf = new Map(texts.map((text, i) => [text, ids[i]]));
  const info = rows.map(([name, indexed]) => `100644 ${idOf.get(indexed)}\t${name}\n`);
  cases.gitIn(dir, info.join(""), "update-index", "--index-info");
  cases.git(dir, "commit", "-q", "-m", "c"); // which records the stat of a file on disk that is its entry's
  cases.puts(dir, Object.fromEntries(rows.map(([name, , onDisk]) => [name, onDisk])));
}

/** Expects git's status of `names`, and its hunks for what changes; gives how many are of each status. */
async function expectSame(dir: string, names: readonly string[], env = cases.env) {
  const index = readFileSync(`${dir}/.git/index`);
  const ours = cases.repository(dir, env).statusSync(names.map((name) => `${dir}/${name}`));
  const says = await cases.states(dir, names, false, env);
  if (says === null) {
    throw new Error(cases.failure);
  }
  writeFileSync(`${dir}/.git/index`, index); // git diff writes the stats it found, and nothing is compared after
  const wrong = names.flatMap((name, i) => (ours[i] === says[i] ? [] : [[name, says[i], ours[i]]]));
  expect(wrong, "[name, git's, ours]").toEqual([]);
  await cases.expectDiff(dir, { format: "hunks" }, { env });
  const count = (state: string) => says.filter((each) => each === state).length;
  return { clean: count("clean"), modified: count("modified") };
}
