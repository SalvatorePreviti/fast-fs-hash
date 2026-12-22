import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";

import { GitRepository } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { GitCases, namesOf } from "./_git-cases";
import { gitIs } from "./_git-version";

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
const INDEXED = [TEXTS.lf!, TEXTS.mixed!, TEXTS["crlf-nul"]!];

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
      const indexed = [onDisk, onDisk.replaceAll("\r\n", "\n"), ...INDEXED];
      return [[`a${i}/${kind}`, onDisk, indexed] as const];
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
  });

  it.each([
    ["no setting", ""],
    ["core.autocrlf true", "autocrlf = true"],
    ["core.autocrlf INPUT", "autocrlf = INPUT"],
    ["core.autocrlf True, core.eol LF", "autocrlf = True\n\teol = LF"],
    ["core.eol crlf", "autocrlf = False\n\teol = CRLF"],
  ])("converts line ends as git: %s", async (_name, setting) => {
    writeFileSync(`${dir}/.git/config`, `${config}[core]\n\tsafecrlf = false\n\t${setting}\n`);
    const counted = await cases.expectIndexed(dir, files);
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
      onDisk.map((text, i) => {
        const lf = text.replaceAll("\r\n", "\n");
        const short = (of: string) => of.replace(/\$Id: [^$\n]*\$/g, `${id}$`);
        return [`${folder}/${i}`, text, [text, lf, short(lf), short(text)]] as const;
      }),
    );
    const counted = await cases.expectIndexed(root, rows);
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
      onDisk.map(
        (text, i) =>
          [`${folder}/${i}`, text, [text, short(text), short(text).replaceAll("\r\n", "\n"), "other\n"]] as const,
      ),
    );
    const counted = await cases.expectIndexed(root, rows);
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
      Object.entries(contents).map(([onDisk, bytes]) => {
        const indexed = Object.entries(inIndex).filter(([name]) => !/long|iso/.test(name) || /long/.test(onDisk));
        return [`${folder}/${onDisk}`, bytes, [...indexed.map(([, text]) => text), bytes]] as const;
      }),
    );
    cases.puts(root, {
      ".gitattributes": folders.map(([folder, state]) => `${folder}/** working-tree-encoding=${state}\n`).join(""),
    });
    const counted = await cases.expectIndexed(root, rows);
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
      cases.stage(root, rows);
    });

    it("is decoded as git does", async () => {
      const counted = await cases.expectSame(
        root,
        rows.map(([name]) => name),
      );
      expect([counted.clean > 15, counted.modified >= 52]).toEqual([true, true]); // not every iconv has all seven
      await cases.expectBlobIds(
        root,
        rows.map(([name]) => name),
      );
    });

    it("has its lines counted as git does", async () => {
      expect(await cases.expectDiff(root, { format: "numstat" })).toContain("1\t0\te0/600-0/less\0");
    });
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

  it("leaves a file as it is under a filter that names no command", async () => {
    const { root, all } = cases.kept(() => {
      const root = cases.init();
      const filters: Readonly<Record<string, readonly string[]>> = {
        none: [],
        smudge: ["smudge=tr A-Z a-z"],
        empty: ["clean="],
        hidden: ["process=", "clean=tr a-z A-Z"],
        "with.dot": ["required=false"],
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
      cases.stage(
        root,
        all.flatMap((name): [string, string, string][] => [
          [`${name}-same`, "abc\n", "abc\n"],
          [`${name}-moved`, "abc\n", "abd\n"],
          [`${name}-up`, "ABC\n", "abc\n"],
        ]),
      );
      return { root, all };
    });
    const counted = await cases.expectSame(
      root,
      all.flatMap((name) => [`${name}-same`, `${name}-moved`, `${name}-up`]),
    );
    expect(counted).toEqual({ clean: all.length, modified: 2 * all.length });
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
      cases.stage(root, rows);
      cases.git(root, "config", "filter.lfs.clean", "git-lfs clean -- %f");
      cases.git(root, "config", "filter.lfs.required", "true");
      return { root, names: rows.map(([name]) => name) };
    };

    it("compares the pointer git-lfs would write, in process", async () => {
      const { root, names } = repository();
      const counted = await cases.expectSame(root, names, env);
      expect([counted.clean > 5, counted.modified > 8]).toEqual([true, true]);
      const printed = await cases.ask(root, ["status", "--porcelain", "-z", "--no-renames"], env);
      expect(cases.repository(root, env).changesSync()).toEqual(printed);
      cases.puts(root, { new: "n\n", "new.bin": contents.long! });
      rmSync(`${root}/long.bin`);
      const text = await cases.expectDiff(root, { untracked: true, renames: true, format: "raw-numstat" }, { env });
      expect(text).toContain("new.bin");
    });

    it("has the id of its pointer from blobIds, with no program started", async () => {
      const root = repository().root;
      const kinds = Object.keys(contents);
      const paths = kinds.map((name) => `${root}/${name}.bin`);
      const own = (name: string) => name === "empty" || name.endsWith("pointer");
      const blobs = kinds.map((name) => (own(name) ? contents[name]! : pointer(contents[name]!)));
      const ids = await new GitRepository({ root, env, filters: false }).blobIds(paths);
      expect(ids).toEqual(blobs.map((text) => cases.blob(root, text)));
      expect(await cases.expectBlobIds(root, ["text.bin", "empty.bin", "old-pointer.bin"], env)).toEqual([
        ids[kinds.indexOf("text")],
        ids[kinds.indexOf("empty")],
        ids[kinds.indexOf("old-pointer")],
      ]);
    });

    it("starts git-lfs where the filter does more, or only it can tell a content", async () => {
      const root = repository().root;
      const file = "text.bin";
      const asked = (on: typeof env, filters = true) =>
        new GitRepository({ root, env: on, filters }).statusSync([`${root}/${file}`])[0];
      const expectGits = async (on: typeof env, name: string) => {
        const state = asked(on); // first: git diff writes the stats it finds
        expect(state, name).toBe((await cases.states(root, [file], false, on))?.[0] ?? "unknown");
        return state;
      };
      expect(await expectGits(alone, "git-lfs not on PATH, the filter required")).toBe("unknown");
      expect(cases.failure).toContain("clean filter 'lfs' failed");
      cases.git(root, "config", "filter.lfs.required", "false");
      expect(asked(alone, false)).toBe("unknown");
      expect(await expectGits(alone, "git-lfs not on PATH")).toBe("modified");
      for (const process of ["git-lfs filter-process", "git-lfs filter-process --skip"]) {
        cases.git(root, "config", "filter.lfs.process", process);
        expect([asked(env), asked(env, false)], process).toEqual(["clean", "clean"]);
      }
      cases.git(root, "config", "--unset", "filter.lfs.process");
      for (const [key, value] of [
        ["filter.lfs.clean", "git-lfs clean %f; echo more"],
        ["lfs.extension.foo.clean", "foo"],
      ] as const) {
        const before = cases.git(root, "config", "--default", "", key);
        cases.git(root, "config", key, value);
        expect(asked(env, false), key).toBe("unknown");
        await expectGits(env, key);
        cases.git(root, "config", ...(before ? [key, before] : ["--unset", key]));
      }
      cases.puts(root, { [file]: `${pointer("a")}more git-lfs\n` });
      expect(asked(env, false)).toBe("unknown");
      expect(await expectGits(env, "perhaps a pointer")).toBe("modified");
    });
  });

  it("tells a file whose size moved by what git makes of it, where git converts it", async () => {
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
    const changes = async () =>
      gitIs(98) ? cases.expectChanges(root) : namesOf(cases.repository(root).changesSync({ renames: false })!);
    expect(await changes()).toEqual([]);
    expect(await cases.expectDiff(root, { format: "name-status" })).toBe("");
    await cases.expectStates(root, { crlf: "clean", lf: "clean", i: "clean", same: "clean" });

    cases.puts(root, { crlf: "a\nc\n", i: `$${"Id"}: 1 $\nx\n` });
    expect(await changes()).toEqual([" M crlf", " M i"]);
  });

  it("takes a file git converts no more, of another size, for changed in changes(), as git status", async () => {
    const root = cases.kept(() => {
      const root = cases.init();
      cases.git(root, "config", "core.autocrlf", "true");
      cases.puts(root, { f: "a\r\nb\r\n", driven: "a\r\nb\r\n" });
      const past = new Date(1e12);
      for (const name of ["f", "driven"]) {
        utimesSync(`${root}/${name}`, past, past);
      }
      cases.commit(root);
      cases.git(root, "config", "core.autocrlf", "false");
      cases.git(root, "config", "filter.none.required", "false"); // of no command: git takes the file for converted
      cases.puts(root, { ".git/info/attributes": "driven filter=none\n", f: "a\nb\n", driven: "a\nb\n" });
      return root;
    });
    expect(await cases.expectChanges(root, ["f"])).toEqual([" M f"]);
    const changes = gitIs(98)
      ? await cases.expectChanges(root)
      : namesOf(cases.repository(root).changesSync({ renames: false })!);
    expect(changes).toEqual([" M f"]);
    await cases.expectStates(root, { driven: "clean" });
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
