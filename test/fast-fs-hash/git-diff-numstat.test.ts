import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { GitDiffOptions } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { diffArgs, FORMATS, GitCases, INDEX } from "./_git-cases";

const cases = new GitCases("git-diff-numstat");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

/** The forms that count lines, renames on and off. */
const COUNTED: readonly GitDiffOptions[] = [
  { format: "numstat" },
  { format: "numstat", renames: true },
  { format: "raw-numstat" },
  { format: "raw-numstat", renames: true, untracked: true },
  { format: "hunks" },
  { format: "hunks", renames: true, untracked: true },
];

/** Every file of `dir` but git's own as old as 2023: git then trusts the stat its index has of it. */
function age(dir: string): void {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (entry.isFile() && !`${file.replaceAll("\\", "/")}/`.includes("/.git/")) {
      utimesSync(file, 1_700_000_000, 1_700_000_000);
    }
  }
}

/** Commits all there is, every file trusted by its stat; the commit's id. */
function commit(dir: string): string {
  age(dir);
  return cases.commit(dir);
}

/** Expects git's answer in each counting form; git's --numstat rows, a rename's as `added removed old new`. */
async function counted(dir: string, options: GitDiffOptions = {}): Promise<string[]> {
  return rowsOf(await cases.expectForms(dir, options, COUNTED));
}

/** As {@link counted}, the awaited diff() giving git's text too. */
async function countedAwaited(dir: string, options: GitDiffOptions): Promise<string[]> {
  const texts = await cases.expectForms(dir, options, COUNTED);
  const repository = cases.repository(dir);
  const awaited = await Promise.all(COUNTED.map((form) => repository.diff({ ...options, ...form })));
  expect(awaited.map((bytes) => bytes?.toString("latin1") ?? null)).toEqual(texts);
  return rowsOf(texts);
}

/** As {@link counted}, a git for each form: one asked for the counts and a patch at once begins the patch by the
 *  algorithm of the last file it counted. */
async function countedApart(dir: string, options: GitDiffOptions): Promise<string[]> {
  return rowsOf(await Promise.all(COUNTED.map((form) => cases.expectDiff(dir, { ...options, ...form }))));
}

/** The rows of {@link COUNTED}'s first two answers. */
function rowsOf([numstat, renamed]: readonly (string | null)[]): string[] {
  const rows: string[] = [];
  for (const text of [numstat!, renamed!]) {
    const fields = text.split("\0").slice(0, -1);
    for (let i = 0; i < fields.length; ++i) {
      rows.push(fields[i]!.endsWith("\t") ? `${fields[i]}${fields[++i]} ${fields[++i]}` : fields[i]!);
    }
  }
  return rows;
}

/** Writes, at each call, the config `dir` has now and the text it is given after it. */
function configuring(dir: string): (text: string) => void {
  const path = join(dir, ".git", "config");
  const own = readFileSync(path, "utf8");
  return (text) => writeFileSync(path, own + text);
}

/** Expects null of every format that counts lines. */
function uncounted(dir: string, options: GitDiffOptions, why?: string): void {
  for (const format of ["numstat", "raw-numstat", "hunks"] as const) {
    expect(cases.repository(dir).diffSync({ ...options, format }), `${why ?? ""} ${format}`).toBeNull();
  }
}

const nul = (before: number) => `${"a".repeat(before)}\0\n`;

describe.each(FORMATS)("GitRepository.diff counting lines, %s", (_name, init) => {
  it.skipIf(isWindows)(
    "counts what each kind of change adds and removes, against a revision, the index and the work tree",
    async () => {
      const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`many/${i}`, `${i}\n`.repeat(i + 1)]));
      const { dir, first, second } = cases.kept(() => {
        const dir = cases.init(...init);
        cases.puts(dir, {
          ...many,
          text: "a\nb\nc\n",
          "no-end": "a\nb",
          gone: "x\ny\n",
          mode: "m\n",
          "to-link": "t\n",
          "nul-7999": nul(7999),
          "nul-8000": nul(8000),
          "binary-to-link": nul(10),
          "empty-before": "",
          large: "line\n".repeat(50_000),
          "moved-from": "one\ntwo\nthree\nfour\n",
        });
        symlinkSync("t1", join(dir, "link"));
        symlinkSync("l", join(dir, "link-to-binary"));
        const first = commit(dir);

        cases.puts(dir, {
          ...Object.fromEntries(Object.entries(many).map(([name, text]) => [name, `${text}more\n`])),
          text: "a\nB\nc\nd\n",
          "no-end": "a\nb\nc",
          added: "n\n",
          "nul-7999": `${nul(7999)}b\n`,
          "nul-8000": `${nul(8000)}b\n`,
          "empty-before": "x\n",
          large: `${"line\n".repeat(25_000)}middle\n${"line\n".repeat(25_000)}`,
          "moved-to": "one\ntwo\nthree\nfour\nfive\n",
        });
        rmSync(join(dir, "gone"));
        rmSync(join(dir, "moved-from"));
        rmSync(join(dir, "link"));
        symlinkSync("t2", join(dir, "link"));
        rmSync(join(dir, "to-link"));
        symlinkSync("t", join(dir, "to-link"));
        rmSync(join(dir, "binary-to-link"));
        symlinkSync("b", join(dir, "binary-to-link"));
        rmSync(join(dir, "link-to-binary"));
        cases.puts(dir, { "link-to-binary": nul(10) });
        chmodSync(join(dir, "mode"), 0o755);
        return { dir, first, second: commit(dir) };
      });

      const rows = await counted(dir, { from: first, to: second });
      for (const row of [
        "2\t1\ttext",
        "2\t1\tno-end",
        "0\t2\tgone",
        "0\t0\tmode",
        "1\t1\tto-link",
        "1\t1\tlink",
        "-\t-\tnul-7999",
        "1\t0\tnul-8000",
        "1\t0\tempty-before",
        "1\t0\tlarge",
        "1\t0\tmoved-from moved-to",
        "0\t4\tmoved-from",
        "1\t0\tmany/39",
      ]) {
        expect(rows).toContain(row);
      }
      // each file's hunks as -U0 heads them: none for a binary one or a mode alone, a type change as two
      const hunks = await cases.expectDiff(dir, { from: first, to: second, format: "hunks" });
      for (const records of [
        "T\0binary-to-link\0@@ -0,0 +1 @@\nM\0empty-before\0@@ -0,0 +1 @@\n",
        "M\0mode\0D\0moved-from\0@@ -1,4 +0,0 @@\n",
        "M\0nul-7999\0M\0nul-8000\0@@ -1,0 +2 @@\n",
        "T\0link-to-binary\0@@ -1 +0,0 @@\nM\0many/0\0@@ -1,0 +2 @@\n",
        "M\0text\0@@ -2 +2 @@\n@@ -3,0 +4 @@\nT\0to-link\0@@ -1 +0,0 @@\n@@ -0,0 +1 @@\n",
      ]) {
        expect(hunks).toContain(records);
      }
      await counted(dir, { from: second, to: first });
      expect(
        await cases.repository(dir).diff({ from: first, to: second, format: "raw-numstat", renames: true }),
      ).toEqual(cases.repository(dir).diffSync({ from: first, to: second, format: "raw-numstat", renames: true }));

      const staged = cases.next(dir, (now) => {
        cases.puts(now, { text: "staged\n", "staged-new": "s\n" });
        cases.git(now, "add", "text", "staged-new");
      });
      expect(await counted(staged, { from: first, to: INDEX })).toContain("1\t3\ttext");
      await counted(staged, { to: INDEX });

      const edited = cases.next(staged, (now) => {
        cases.puts(now, { text: "on disk\n", added: "n\nmore\n", untracked: "u\n", "no-end": "" });
        rmSync(join(now, "nul-8000"));
      });
      expect(await counted(edited)).toEqual(expect.arrayContaining(["1\t4\ttext", "1\t0\tadded", "0\t3\tno-end"]));
      expect(await counted(edited, { from: first })).toContain("0\t2\tno-end");
      await counted(cases.next(edited, age), { from: first, untracked: true });
    },
  );

  it("counts files packed as chains of deltas, moved, loose and replaced, many at once", async () => {
    const names = Array.from({ length: 40 }, (_, i) => `f${i}`);
    const lines = (name: string, version: number) =>
      Array.from({ length: 60 }, (_, i) => `${name} line ${i}${i % 9 < version ? ` of ${version}` : ""}\n`).join("");
    const { dir, ids, chains } = cases.kept(() => {
      const dir = cases.repo(Object.fromEntries(names.map((name) => [name, lines(name, 0)])), ...init);
      const ids = [cases.git(dir, "rev-parse", "HEAD").trim()];
      for (const version of [1, 2, 3, 4]) {
        if (version === 3) {
          mkdirSync(`${dir}/to`);
          for (const name of names) {
            renameSync(`${dir}/${name}`, `${dir}/to/n${name}`);
          }
        }
        const at = (name: string) => (version < 3 ? name : `to/n${name}`);
        cases.puts(dir, Object.fromEntries(names.map((name) => [at(name), lines(name, version)])));
        ids.push(commit(dir).trim());
      }
      cases.git(dir, "repack", "-adfq", "--depth=50");
      const chains = cases.git(
        dir,
        "verify-pack",
        "-v",
        ...readdirSync(`${dir}/.git/objects/pack`)
          .filter((name) => name.endsWith(".idx"))
          .map((name) => `${dir}/.git/objects/pack/${name}`),
      );
      const large = lines("f2", 6).repeat(100); // too much to be read whole for its size
      cases.blob(dir, large); // loose, where git add may pack what it writes
      cases.puts(dir, { "to/nf0": lines("f0", 6), "to/nf1": `${lines("f1", 4)}\0`, "to/nf2": large });
      ids.push(commit(dir).trim());
      cases.puts(dir, { "to/nf2": lines("f2", 7) }); // else git reads the file, not the object
      ids.push(commit(dir).trim());
      return { dir, ids, chains };
    });
    expect(chains, "chains of several deltas").toMatch(/chain length = [2-9]: /);
    for (const [from, to] of [
      [0, 1],
      [0, 4],
      [1, 3],
      [4, 2],
      [4, 5],
      [5, 2],
    ] as const) {
      const rows = await countedAwaited(dir, { from: ids[from]!, to: ids[to]! });
      expect(rows.length, `${from}..${to}`).toBeGreaterThan(1);
    }
    const replaced = cases.next(dir, (now) => {
      const blob = (rev: string) => cases.git(now, "rev-parse", rev).trim();
      cases.git(now, "replace", blob(`${ids[1]}:f7`), blob(`${ids[1]}:f8`));
    });
    expect((await countedAwaited(replaced, { from: ids[0]!, to: ids[1]! })).length, "replaced").toBeGreaterThan(1);
  });

  it.each([
    ["a", "b"],
    ["b", "a"],
  ])(
    "reads the sound of two packed copies, the damaged one in the pack %s, its delta small, the sound one's large",
    async (hurt, sound) => {
      const { dir, from, to, small, large } = cases.kept(() => {
        const dir = cases.init(...init);
        const folder = `${dir}/.git/objects/pack`;
        const rows = (seed: string, count: number) =>
          Array.from(
            { length: count },
            (_, i) => `${createHash("sha512").update(`${seed}${i}`).digest("base64")}\n`,
          ).join("");
        cases.puts(dir, { "old/x": `${rows("x", 3000)}more\n`, y: `${rows("y", 3000)}more\n` });
        const from = commit(dir).trim();
        rmSync(`${dir}/old`, { recursive: true });
        cases.puts(dir, { "new/x": rows("x", 3000), y: rows("y", 3000) });
        const to = commit(dir).trim();
        cases.puts(dir, { "new/x": "", y: "" }); // else git reads the files, not the objects
        commit(dir);
        const blob = (rev: string) => cases.git(dir, "rev-parse", rev).trim();
        const read = [blob(`${to}:new/x`), blob(`${to}:y`)];
        const near = [blob(`${from}:old/x`), blob(`${from}:y`)];
        const far = ["x", "y"].map((name) => cases.blob(dir, rows(name, 1800) + rows(`other ${name}`, 1300)).trim());
        const all = cases.git(dir, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").trim().split("\n");
        const pack = (name: string, ids: string[]) => {
          const made = cases
            .gitIn(dir, `${ids.join("\n")}\n`, "pack-objects", "-q", "--no-reuse-delta", `${dir}/made`)
            .trim();
          for (const end of ["pack", "idx"]) {
            renameSync(`${dir}/made-${made}.${end}`, `${dir}/${name}.${end}`);
          }
          return cases
            .git(dir, "verify-pack", "-v", `${dir}/${name}.idx`)
            .split("\n")
            .map((line) => line.split(/ +/))
            .filter(([id, , , , , depth]) => read.includes(id!) && depth === "1")
            .map(([, , size, packed, offset]) => ({ size: Number(size), end: Number(offset) + Number(packed) }));
        };
        pack(
          "rest",
          all.filter((id) => !read.includes(id)),
        );
        const small = pack(hurt, [...read, ...near]);
        const large = pack(sound, [...read, ...far]);
        const bytes = readFileSync(`${dir}/${hurt}.pack`);
        for (const { end } of small) {
          bytes.fill(0, end - 4, end); // its checksum
        }
        rmSync(`${dir}/${hurt}.pack`);
        writeFileSync(`${dir}/${hurt}.pack`, bytes);
        rmSync(`${dir}/.git/objects`, { recursive: true });
        mkdirSync(folder, { recursive: true });
        for (const name of ["a", "b", "rest"]) {
          for (const end of ["pack", "idx"]) {
            renameSync(`${dir}/${name}.${end}`, `${folder}/pack-${name}.${end}`);
          }
        }
        return { dir, from, to, small, large };
      });
      expect([small.length, large.length]).toEqual([2, 2]);
      expect(Math.max(...small.map((delta) => delta.size)), "a delta inflated whole for its size").toBeLessThan(
        1 << 16,
      );
      expect(Math.min(...large.map((delta) => delta.size)), "one that is not").toBeGreaterThan(65 << 10);
      expect(await countedAwaited(dir, { from, to })).toEqual([
        "3000\t0\tnew/x",
        "0\t3001\told/x",
        "0\t1\ty",
        "0\t1\told/x new/x",
        "0\t1\ty",
      ]);
    },
  );

  it("takes binary from the diff attribute, its driver's diff.<name>.binary, else a NUL in the first 8,000 bytes", async () => {
    const { dir, first, second } = cases.kept(() => {
      const dir = cases.init(...init);
      cases.puts(dir, {
        ".gitattributes":
          "minus -diff\nbin binary\nset diff\nnodrv diff=nodrv\non diff=on\noff diff=off\ntc diff=tc\n*.crlf diff=nodrv\n",
        minus: "a\n",
        bin: "a\n",
        set: "x\0a\n",
        nodrv: "x\0a\n",
        on: "a\n",
        off: "x\0a\n",
        tc: "a\nb\n",
        "old.crlf": "one\r\ntwo\r\nthree\r\nfour\r\n",
      });
      cases.git(dir, "config", "diff.on.binary", "true");
      cases.git(dir, "config", "diff.off.binary", "false");
      cases.git(dir, "config", "diff.tc.textconv", "sed p");
      const first = commit(dir);
      for (const name of ["minus", "bin", "set", "nodrv", "on", "off", "tc"]) {
        cases.puts(dir, { [name]: "more\n" });
      }
      rmSync(join(dir, "old.crlf"));
      cases.puts(dir, { "new.crlf": "one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n" });
      return { dir, first, second: commit(dir) };
    });

    const rows = await counted(dir, { from: first, to: second });
    for (const row of ["-\t-\tminus", "-\t-\tbin", "-\t-\tnodrv", "-\t-\ton", "1\t1\tset", "1\t1\toff", "1\t2\ttc"]) {
      expect(rows).toContain(row);
    }
    expect(rows).toContain("1\t0\told.crlf new.crlf");
    expect(await cases.expectDiff(dir, { from: first, to: second, renames: true })).toContain("R0");
    const edited = cases.next(dir, (now) => cases.puts(now, { set: "x\0b\n", off: "x\0b\n" }));
    await counted(edited, { from: first });
    const refused = cases.next(dir, (now) => {
      cases.git(now, "config", "diff.on.binary", "maybe");
    });
    expect(await cases.expectDiff(refused, { from: first, to: second, format: "numstat" }), "git fails").toBeNull();
  });

  it.skipIf(isWindows)(
    "takes a link or a submodule for binary by its content, as git loads no diff driver for them, and binary=auto as unset",
    async () => {
      const { dir, first, second } = cases.kept(() => {
        const dir = cases.init(...init);
        cases.puts(dir, {
          ".gitattributes": "lnk -diff\ndrv diff=on\nsub -diff\nau diff=au\nauz diff=au\n",
          au: "a\n",
          auz: "x\0a\n",
        });
        cases.git(dir, "config", "diff.on.binary", "true");
        cases.git(dir, "config", "diff.au.binary", "AUTO");
        symlinkSync("t1", join(dir, "lnk"));
        symlinkSync("t1", join(dir, "drv"));
        const commitId = (n: number) => String(n).repeat(init.includes("--object-format=sha256") ? 64 : 40);
        // a gitlink staged after add -A, which would take it out, with no folder on disk
        const withLink = (n: number) => {
          age(dir);
          cases.git(dir, "add", "-A");
          cases.git(dir, "update-index", "--add", "--cacheinfo", `160000,${commitId(n)},sub`);
          cases.git(dir, "commit", "-qm", "c");
          return cases.git(dir, "rev-parse", "HEAD");
        };
        const first = withLink(1);
        for (const name of ["lnk", "drv"]) {
          rmSync(join(dir, name));
          symlinkSync("t2", join(dir, name));
        }
        cases.puts(dir, { au: "bb\n", auz: "x\0bb\n" }); // sizes apart: the stat the index trusts tells them
        const second = withLink(2);
        return { dir, first, second };
      });

      expect(await counted(dir, { from: first, to: second })).toEqual([
        "1\t1\tau",
        "-\t-\tauz",
        "1\t1\tdrv",
        "1\t1\tlnk",
        "1\t1\tsub",
        "1\t1\tau",
        "-\t-\tauz",
        "1\t1\tdrv",
        "1\t1\tlnk",
        "1\t1\tsub",
      ]);
    },
  );

  it("takes the algorithm of a renamed file's old path's driver, as git does", async () => {
    const text = `${"a\n".repeat(23)}b\n${"a\n".repeat(10)}`;
    const moved = `${"a\n".repeat(3)}b\n${"a\n".repeat(22)}`;
    const { dir, first, second } = cases.kept(() => {
      const dir = cases.init(...init);
      cases.puts(dir, { ".gitattributes": "x diff=alg\nw2 diff=alg\n", x: text, w: text });
      cases.git(dir, "config", "diff.alg.algorithm", "patience");
      const first = commit(dir);
      rmSync(join(dir, "x"));
      rmSync(join(dir, "w"));
      cases.puts(dir, { z: moved, w2: moved });
      return { dir, first, second: commit(dir) };
    });
    const renamed = { from: first, to: second, renames: true, format: "numstat" } as const;
    expect(await cases.diff(dir, renamed), "git counts x to z by x's patience").toContain("12\t20\t\x00x\x00z\x00");
    const rows = ["1\t9\tw w2", "12\t20\tx z"];
    expect(await countedApart(dir, { from: first, to: second, filter: "R" })).toEqual(rows);
    const other = cases.next(dir, (now) => cases.puts(now, { ".gitattributes": "w2 diff=alg\n" }));
    // w2's patience is a new path's: git counts with myers
    expect(await counted(other, { from: first, to: second, filter: "R" })).toEqual(["1\t9\tw w2", "1\t9\tx z"]);
  });

  it("counts the files after an unmerged one by its driver's algorithm, where git diff -U0 takes none of it", async () => {
    const text = `${"a\n".repeat(23)}b\n${"a\n".repeat(10)}`;
    const moved = `${"a\n".repeat(3)}b\n${"a\n".repeat(22)}`;
    const dir = cases.kept(() => {
      const dir = cases.init(...init);
      cases.puts(dir, { ".gitattributes": "u diff=alg\n", u: "base\n", y: text });
      cases.git(dir, "config", "diff.alg.algorithm", "patience");
      commit(dir);
      cases.git(dir, "checkout", "-qb", "side");
      cases.puts(dir, { u: "on the side\n" }); // sizes apart: the stat the index trusts tells them
      commit(dir);
      cases.git(dir, "checkout", "-q", "main");
      cases.puts(dir, { u: "on main\n" });
      commit(dir);
      expect(() => cases.git(dir, "merge", "side"), "u conflicts").toThrow("exit 1:");
      cases.puts(dir, { y: moved });
      cases.git(dir, "add", "y");
      return dir;
    });
    const staged = { to: INDEX, format: "numstat" } as const;
    expect(await cases.diff(dir, staged)).toBe("0\t0\tu\x0012\t20\ty\x00");
    expect(await countedApart(dir, { to: INDEX })).toEqual(["0\t0\tu", "12\t20\ty", "0\t0\tu", "12\t20\ty"]);
    // by myers: patience takes out lines 4 to 23
    expect(await cases.expectDiff(dir, { to: INDEX, format: "hunks" })).toContain("y\0@@ -3,0 +4 @@\n");
  });

  it("lists an unmerged file with no hunks in the index, as git diff -U0 heads none, and its markers against HEAD", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init(...init);
      cases.puts(dir, { u: "base\n", y: "y\n" });
      commit(dir);
      cases.git(dir, "checkout", "-qb", "side");
      cases.puts(dir, { u: "on the side\n" }); // sizes apart: the stat the index trusts tells them
      commit(dir);
      cases.git(dir, "checkout", "-q", "main");
      cases.puts(dir, { u: "on main\n" });
      commit(dir);
      expect(() => cases.git(dir, "merge", "side"), "u conflicts").toThrow("exit 1:");
      cases.puts(dir, { y: "y\nz\n" });
      cases.git(dir, "add", "y");
      return dir;
    });
    expect(await cases.expectDiff(dir, { to: INDEX, format: "hunks" })).toBe("U\0u\0M\0y\0@@ -1,0 +2 @@\n");
    const edited = cases.next(dir, (now) => {
      cases.puts(now, { y: "y\nz\nw\n" });
      age(now);
    });
    // against HEAD, u is its file with the conflict's markers: one line before HEAD's, three after
    expect(await cases.expectDiff(edited, { format: "hunks" })).toBe(
      "M\0u\0@@ -0,0 +1 @@\n@@ -1,0 +3,3 @@\nM\0y\0@@ -1,0 +2,2 @@\n",
    );
  });

  it("counts by the algorithm of a path's diff driver, then the files after it too, as git does", async () => {
    const text = `${"a\n".repeat(23)}b\n${"a\n".repeat(10)}`;
    const moved = `${"a\n".repeat(3)}b\n${"a\n".repeat(22)}`;
    const made = cases.kept(() => {
      const dir = cases.init(...init);
      cases.puts(dir, { ".gitattributes": "x diff=alg\n", x: text, y: text });
      const first = commit(dir);
      cases.puts(dir, { x: moved, y: moved });
      return { dir, first, second: commit(dir) };
    });
    const { dir, first, second } = cases.copied(made);
    const two = { from: first, to: second } as const;
    const configured = configuring(dir);
    const alone = ["1\t9\tx", "1\t9\ty", "1\t9\tx", "1\t9\ty"];

    const cut = ["12\t20\tx", "12\t20\ty", "12\t20\tx", "12\t20\ty"];
    for (const [own, driver, rows] of [
      ["", "patience", cut],
      ["", "Histogram", cut],
      ["", "minimal", alone],
      ["", "Myers", alone],
      ["", "default", alone],
      ["", "none such", alone], // git keeps the one it has
      ["patience", "none such", cut],
      ["patience", "default", alone],
      ["histogram", "minimal", alone],
    ] as const) {
      const config = own === "" ? "" : `[diff]\n\talgorithm = ${own}\n`;
      configured(`${config}[diff "alg"]\n\talgorithm = ${driver}\n`);
      expect(await cases.keepAnswers(() => counted(dir, two)), `${own} ${driver}`).toEqual(rows);
    }
    configured('[diff "alg"]\n\talgorithm\n');
    expect(await cases.keepAnswers(() => cases.diff(dir, { ...two, format: "numstat" })), "git fails").toBeNull();
    uncounted(dir, two, "a driver's bare algorithm");
    // "after" is by git's order of the files: y first here
    cases.puts(dir, { ".git/order": "y\n" });
    configured('[diff]\n\torderFile = .git/order\n[diff "alg"]\n\talgorithm = patience\n');
    const ordered = ["1\t9\ty", "12\t20\tx"];
    expect(await cases.keepAnswers(() => countedApart(dir, two))).toEqual([...ordered, ...ordered]);
    // a driver no file counted names: git's default
    const unused = '[diff "unused"]\n\talgorithm = patience\n';
    configured(unused);
    expect(await cases.keepAnswers(() => counted(dir, two))).toEqual(alone);
    // `diff` set names no driver, whatever one of the name "set" says
    configured(`${unused}[diff "set"]\n\talgorithm = patience\n`);
    cases.puts(dir, { ".gitattributes": "x diff\n" });
    expect(await cases.keepAnswers(() => counted(dir, two))).toEqual(alone);
    // a file the filter leaves out is not counted, nor is its driver's algorithm taken
    const later = cases.nextOf(made, (now) => {
      cases.git(now.dir, "config", "diff.alg.algorithm", "patience");
      rmSync(join(now.dir, "x"));
      cases.puts(now.dir, { y: text });
      return { dir: now.dir, third: commit(now.dir) };
    });
    expect(await counted(later.dir, { from: second, to: later.third, filter: "M" })).toEqual(["9\t1\ty", "9\t1\ty"]);
  });

  it("counts a submodule by the commit checked out, nothing where that is the old side's", async () => {
    const made = cases.kept(() => {
      const inner = cases.repo({ f: "1\n" }, ...init);
      cases.puts(inner, { f: "2\n" });
      cases.commit(inner);
      const dir = cases.repo({ g: "g\n" }, ...init);
      cases.git(dir, "submodule", "--quiet", "add", inner, "s");
      cases.git(dir, "config", "-f", ".gitmodules", "submodule.s.url", "./inner"); // no path a copy has another of
      cases.git(dir, "add", ".gitmodules");
      cases.git(dir, "commit", "-qm", "s");
      cases.git(`${dir}/s`, "checkout", "-q", "HEAD~1");
      return dir;
    });
    /** Git's answer and ours, `diff.submodule` having those values, in a copy of `kept`. */
    const showing = (kept: string) => {
      const dir = cases.copied(kept);
      const configured = configuring(dir);
      return async (values: readonly string[], options: GitDiffOptions) => {
        configured(values.map((value) => `[diff]\n\tsubmodule${value === "" ? "" : ` = ${value}`}\n`).join(""));
        return cases.keepAnswers(() => cases.expectDiff(dir, options));
      };
    };
    const hunks = { format: "hunks" } as const;
    expect(await counted(made)).toEqual(["1\t1\ts", "1\t1\ts"]);
    expect(await cases.expectDiff(made, hunks)).toBe("M\0s\0@@ -1 +1 @@\n");
    const shows = showing(made);
    await shows(["log"], { format: "numstat" });
    // git lists the submodule's commits in place of its hunk
    expect(await shows(["log"], hunks)).toBe("M\0s\0");
    expect(await shows(["log"], { from: "HEAD~1", format: "hunks" })).toBe("A\0.gitmodules\0@@ -0,0 +1,3 @@\nA\0s\0");
    expect(await shows(["log"], { from: "HEAD", to: "HEAD~1", format: "hunks" })).toBe(
      "D\0.gitmodules\0@@ -1,3 +0,0 @@\nD\0s\0",
    );
    const dir = cases.copied(made);
    const configured = configuring(dir);
    configured("[diff]\n\tsubmodule = diff\n");
    expect(cases.repository(dir).diffSync(hunks), "diff.submodule=diff").toBeNull();
    // git warns of a value it does not know and keeps the last; it fails on a bare key
    configured("[diff]\n\tsubmodule = diff\n\tsubmodule = Short\n");
    expect(cases.repository(dir).diffSync(hunks), "diff, then Short").toBeNull();
    await shows(["diff", "Short", "short"], hunks);
    expect(await shows(["Log"], { from: "HEAD~1", format: "hunks" })).toBe(
      "A\0.gitmodules\0@@ -0,0 +1,3 @@\nA\0s\0@@ -0,0 +1 @@\n",
    );
    await shows(["short"], hunks);
    configured("[diff]\n\tsubmodule = short\n[diff]\n\tsubmodule\n");
    const bare = await cases.keepAnswers(() => cases.diff(dir, { format: "numstat" }));
    expect(bare, "a bare diff.submodule").toBeNull();
    uncounted(dir, {}, "a bare diff.submodule");
    const staged = cases.next(made, (now) => {
      cases.git(now, "add", "s");
      cases.git(`${now}/s`, "checkout", "-q", "main"); // HEAD's commit again, not the index's
    });
    expect(await cases.expectDiff(staged, {})).toContain("s");
    expect(await cases.expectDiff(staged, { format: "numstat" }), "git leaves it out").toBe("");
    await cases.expectDiff(staged, { format: "raw-numstat" });
    expect(await cases.expectDiff(staged, hunks)).toBe("M\0s\0");
    // made a file: git lists the submodule's commits for the old side, the file's lines for the new
    const asFile = cases.next(staged, (now) => {
      cases.git(now, "rm", "-qf", "--cached", "s");
      rmSync(`${now}/s`, { recursive: true, force: true });
      cases.puts(now, { s: "file\n" });
      cases.git(now, "add", "s");
    });
    const showsFile = showing(asFile);
    expect(await showsFile(["log"], hunks)).toContain("T\0s\0@@ -0,0 +1 @@\n");
    expect(await showsFile(["short"], hunks)).toContain("T\0s\0@@ -1 +0,0 @@\n@@ -0,0 +1 @@\n");
  });

  it("filters as git diff --diff-filter does, a `*` too", async () => {
    const { dir, first, second } = cases.kept(() => {
      const dir = cases.init(...init);
      cases.puts(dir, { kept: "k\n", gone: "g\n", "moved-from": "one\ntwo\nthree\n" });
      const first = commit(dir);
      cases.puts(dir, { kept: "k2\n", added: "a\n", "moved-to": "one\ntwo\nthree\n" });
      rmSync(join(dir, "gone"));
      rmSync(join(dir, "moved-from"));
      return { dir, first, second: commit(dir) };
    });
    await Promise.all(
      ["M", "R", "A*", "X*", "d", "r"].map(async (filter) => {
        await cases.expectForms(dir, { from: first, to: second, filter }, COUNTED);
      }),
    );
    expect(await cases.expectDiff(dir, { from: first, to: second, filter: "X*", format: "numstat" })).toBe("");
    expect(
      await cases.expectDiff(dir, { from: first, to: second, filter: "R", format: "numstat", renames: true }),
    ).toBe("0\t0\t\0moved-from\0moved-to\0");
    // a `*` listing none: git writes and counts nothing, where counting would have no answer
    const configured = cases.next(dir, (now) => {
      cases.git(now, "config", "diff.default.binary", "false");
    });
    uncounted(configured, { from: first, to: second });
    expect(await counted(configured, { from: first, to: second, filter: "X*" })).toEqual([]);
  });

  it("gives null where git's config decides the counts or a required filter fails, where raw still answers", async () => {
    const { dir, first, second } = cases.copied(
      cases.kept(() => {
        const dir = cases.init(...init);
        cases.puts(dir, { ".gitattributes": "*.t text\n*.up filter=up\n", a: "a\n" });
        const first = commit(dir);
        cases.puts(dir, { a: "a\nb\n" });
        return { dir, first, second: commit(dir) };
      }),
    );
    const configured = configuring(dir);
    const two = { from: first, to: second } as const;

    for (const [key, value, told] of [
      ["diff.algorithm", "histogram", true],
      ["diff.algorithm", "patience", true],
      ["diff.algorithm", "minimal", true],
      ["diff.algorithm", "myers", true],
      ["diff.algorithm", "MYERS", true],
      ["diff.algorithm", "default", true],
      ["core.bigFileThreshold", "512m", true],
      ["core.bigFileThreshold", "0x7fffffffffffffff", !isWindows], // past git's unsigned long there
      ["core.bigFileThreshold", "512t", false],
      ["core.bigFileThreshold", "-1", false],
    ] as const) {
      const [section, name] = key.split(".");
      configured(`[${section}]\n\t${name} = ${value}\n`);
      await cases.keepAnswers(async () => {
        await cases.expectDiff(dir, two);
        if (told) {
          expect(await counted(dir, two), `${key}=${value}`).toContain("1\t0\ta");
        } else {
          uncounted(dir, two, `${key}=${value}`);
        }
      });
    }
    configured("");
    expect(await cases.keepAnswers(() => counted(dir, two))).toEqual(["1\t0\ta", "1\t0\ta"]);
    // the patch's own config: where a hunk slides, which leaves the counts alone; a submodule's, with none here
    configured("[diff]\n\tindentHeuristic = false\n");
    expect(await cases.keepAnswers(() => counted(dir, two))).toEqual(["1\t0\ta", "1\t0\ta"]);
    configured("[diff]\n\tindentHeuristic = maybe\n"); // git fails at it
    uncounted(dir, two, "diff.indentHeuristic=maybe");
    configured("[diff]\n\tindentHeuristic = true\n\tsubmodule = log\n");
    expect(await cases.keepAnswers(() => cases.expectDiff(dir, { ...two, format: "hunks" }))).toBe(
      "M\0a\0@@ -1,0 +2 @@\n",
    );
    configured("[diff]\n\tindentHeuristic\n"); // true, as git reads a bare key
    await cases.keepAnswers(() => cases.expectDiff(dir, { ...two, format: "hunks" }));

    configured('[filter "up"]\n\tclean = tr a-z A-Z\n');
    const untracked = { untracked: true } as const;
    cases.puts(dir, { "new.t": "1\r\n2\r\n" });
    expect(await cases.keepAnswers(() => counted(dir, untracked))).toContain("2\t0\tnew.t");
    cases.puts(dir, { "new.up": "n\n" });
    await cases.keepAnswers(() => cases.expectDiff(dir, untracked));
    configured('[filter "up"]\n\tclean = false\n\trequired = true\n');
    uncounted(dir, untracked, "a filter that fails");
  });
});

describe("a file past core.bigFileThreshold", () => {
  /** `lines` lines of nine bytes, the `changed`th of them another. */
  const long = (lines: number, changed = -1) =>
    Array.from({ length: lines }, (_, i) => `line ${i === changed ? "X" : i % 10}${"abc"[i % 3]}${i % 7}\n`).join("");
  const WORK: GitDiffOptions = {};
  const STAGED: GitDiffOptions = { to: INDEX };
  const RENAMES = { renames: true } as const;

  function changed(files: Readonly<Record<string, string>>, value = "100"): string {
    const dir = cases.repo(files);
    cases.git(dir, "config", "core.bigFileThreshold", value);
    return dir;
  }

  // What git takes for binary by its size, unread, unless it has read the file before: to tell whether only its stat
  // changed, or to find what was renamed.
  it.each<[string, GitDiffOptions, Readonly<Record<string, string>>, (dir: string) => void, string]>([
    ["of the old size", WORK, {}, (dir) => cases.puts(dir, { a: long(30, 4) }), "1\t1\ta"],
    ["of another size", WORK, {}, (dir) => cases.puts(dir, { a: long(31) }), "-\t-\ta"],
    ["that shrank below it", WORK, {}, (dir) => cases.puts(dir, { a: long(3) }), "-\t-\ta"],
    [
      "of another size that converts",
      WORK,
      { ".gitattributes": "* text\n" },
      (dir) => cases.puts(dir, { a: long(3) + long(30) }),
      "-\t-\ta",
    ],
    [
      "that converts to the old size",
      WORK,
      { ".gitattributes": "* text\n" },
      (dir) => cases.puts(dir, { a: long(30, 4).replaceAll("\n", "\r\n") }),
      "1\t1\ta",
    ],
    [
      "that converts and grew",
      WORK,
      { ".gitattributes": "* text\n", a: "a\n" },
      (dir) => cases.puts(dir, { a: long(30) }),
      "30\t1\ta",
    ],
    [
      "its attribute has for text",
      WORK,
      { ".gitattributes": "* diff\n" },
      (dir) => cases.puts(dir, { a: long(31) }),
      "1\t0\ta",
    ],
    [
      "staged, its stat another",
      WORK,
      {},
      (dir) => {
        cases.puts(dir, { a: long(30, 4) });
        cases.git(dir, "add", "a");
        utimesSync(join(dir, "a"), 1, 1);
      },
      "1\t1\ta",
    ],
    [
      "staged, of the old size",
      STAGED,
      {},
      (dir) => {
        cases.puts(dir, { a: long(30, 4) });
        cases.git(dir, "add", "a");
      },
      "-\t-\ta",
    ],
    [
      "renamed by the likeness of its lines",
      { ...STAGED, ...RENAMES },
      {},
      (dir) => {
        cases.git(dir, "mv", "a", "b");
        cases.puts(dir, { b: long(31) });
        cases.git(dir, "add", "b");
      },
      "1\t0\ta b",
    ],
    ["renamed as it is", { ...STAGED, ...RENAMES }, {}, (dir) => cases.git(dir, "mv", "a", "b"), "-\t-\ta b"],
    [
      "in the work tree renamed as it is",
      { ...WORK, ...RENAMES, untracked: true },
      {},
      (dir) => renameSync(join(dir, "a"), join(dir, "b")),
      "-\t-\ta b",
    ],
    [
      "held against a deleted one too unlike in size",
      { ...WORK, ...RENAMES, untracked: true },
      {},
      (dir) => {
        rmSync(join(dir, "a"));
        cases.puts(dir, { b: long(90) });
      },
      "-\t-\tb",
    ],
    [
      "held against a deleted one of other lines",
      { ...WORK, ...RENAMES, untracked: true },
      {},
      (dir) => {
        rmSync(join(dir, "a"));
        cases.puts(dir, { b: "other\n".repeat(50) });
      },
      "50\t0\tb",
    ],
    [
      "added beside no deleted one",
      { ...WORK, ...RENAMES, untracked: true },
      {},
      (dir) => cases.puts(dir, { b: long(50) }),
      "-\t-\tb",
    ],
  ])("%s counts as git counts it", async (_name, options, files, change, row) => {
    const dir = cases.kept(() => {
      const dir = changed({ a: long(30), ...files });
      change(dir);
      return dir;
    });
    expect(await cases.expectDiff(dir, { ...options, format: "numstat" })).toContain(
      `${row.replace("a b", "\0a\0b")}\0`,
    );
    await cases.expectForms(dir, options, COUNTED);
  });

  it.skipIf(isWindows)(
    "is judged by its size once its mode changes, a link by its target but once stored",
    async () => {
      const dir = cases.kept(() => {
        const dir = changed({ a: long(30), b: "b\n", ".gitattributes": "* text\n" });
        cases.puts(dir, { a: long(30, 4) });
        chmodSync(join(dir, "a"), 0o755);
        symlinkSync(`${"a/".repeat(60)}one`, join(dir, "link"));
        return dir;
      });
      expect(await cases.expectDiff(dir, { format: "numstat", untracked: true })).toBe("-\t-\ta\x001\t0\tlink\0");
      await cases.expectForms(dir, { untracked: true }, COUNTED);
      const added = cases.next(dir, (now) => {
        cases.git(now, "add", "-A");
      });
      expect(await cases.expectDiff(added, { format: "numstat", to: INDEX })).toBe("-\t-\ta\0-\t-\tlink\0");
      await cases.expectForms(added, { to: INDEX }, COUNTED);
      const relinked = cases.next(added, (now) => {
        cases.commit(now);
        rmSync(join(now, "link"));
        symlinkSync(`${"a/".repeat(60)}two`, join(now, "link"));
      });
      expect(await cases.expectDiff(relinked, { format: "numstat" })).toBe("1\t1\tlink\0");
      await cases.expectForms(relinked, WORK, COUNTED);
    },
  );

  it("ends git where it reads a file of the work tree, and at no other, past a threshold it cannot read", async () => {
    const dir = cases.keptRepo({ a: "hello\n" }, (dir) => {
      utimesSync(join(dir, "a"), 1, 1);
      cases.git(dir, "add", "a"); // its stat taken long after it was written: git need not read it again
      cases.git(dir, "config", "core.bigFileThreshold", "k");
      cases.git(dir, "config", "core.trustCtime", "false"); // utimes moves the ctime, maybe to another second
    });
    expect(await cases.expectChanges(dir)).toEqual([]);
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBe("");
    // nanoseconds alone, which git compares in no stat it hashes the file for
    const touched = cases.next(dir, (now) => utimesSync(join(now, "a"), 1, 1.5));
    expect(await cases.expectChanges(touched)).toEqual([]);
    await cases.expectStates(touched, { a: "clean" });
    expect(await cases.expectDiff(touched, { format: "name-status" })).toBe("");
    const edited = cases.next(dir, (now) => cases.puts(now, { a: "jello\n" }));
    await cases.expectChanges(edited);
    expect(cases.repository(edited).changesSync()).toBeNull();
    // git diff reads it to find whether more than its stat changed, which asks no threshold, and hashes it to count it
    expect(await cases.expectDiff(edited, { format: "raw" })).toMatch(/ M\0a\0$/);
    expect(await cases.expectDiff(edited, { format: "numstat" })).toBeNull();
  });

  it("gives no answer where git, its list written, refreshes the index past a threshold it cannot read", async () => {
    const dir = cases.copied(
      cases.kept(() => {
        const dir = cases.repo({ a: "hello\n", b: "x\n", c: "z\n", ".gitattributes": "c filter=x\n" });
        if (!isWindows) {
          symlinkSync("a", join(dir, "l"));
          cases.commit(dir);
        }
        cases.git(dir, "config", "filter.x.clean", "cat");
        age(dir);
        cases.git(dir, "update-index", "--refresh");
        cases.git(dir, "config", "core.bigFileThreshold", "k");
        cases.git(dir, "config", "core.trustCtime", "false"); // utimes moves the ctime, maybe to another second
        return dir;
      }),
    ); // git writes to the index, or locks it, at each answer
    utimesSync(join(dir, "a"), 1_600_000_000, 1_600_000_000); // its stat alone: git drops the pair, then refreshes
    const raw = diffArgs({ format: "raw" });
    // Each asked before git, whose refresh may write the index; git on the index itself, unlocked
    const unlocked = cases.repository(dir).diffSync({ format: "raw" });
    expect([unlocked, await cases.ask(dir, raw)]).toEqual([null, null]);
    // the index locked, git refreshes nothing
    cases.puts(dir, { ".git/index.lock": "" });
    const locked = cases.repository(dir).diffSync({ format: "raw" })?.toString();
    expect([locked, String(await cases.ask(dir, raw))]).toEqual(["", ""]);
    rmSync(join(dir, ".git/index.lock"));
    if (!isWindows && process.getuid?.() !== 0) {
      chmodSync(join(dir, ".git"), 0o555); // nor where it may not make the lock
      try {
        const kept = cases.repository(dir).diffSync({ format: "raw" })?.toString();
        expect([kept, String(await cases.ask(dir, raw))]).toEqual(["", ""]);
      } finally {
        chmodSync(join(dir, ".git"), 0o755);
      }
    }
    // one a filter's program reads, alike once converted
    utimesSync(join(dir, "a"), 1_700_000_000, 1_700_000_000);
    utimesSync(join(dir, "c"), 1_600_000_000, 1_600_000_000);
    const filtered = cases.repository(dir).diffSync({ format: "raw" });
    expect([filtered, await cases.ask(dir, raw)]).toEqual([null, null]);
    utimesSync(join(dir, "c"), 1_700_000_000, 1_700_000_000);
    // a file whose stat is the index's, or no pair dropped: git refreshes nothing it hashes
    utimesSync(join(dir, "a"), 1_700_000_000, 1_700_000_000);
    cases.puts(dir, { b: "y\n" });
    const changed = cases.repository(dir).diffSync({ format: "name-only" })?.toString();
    expect([changed, String(await cases.ask(dir, diffArgs({ format: "name-only" })))]).toEqual(["b\0", "b\0"]);
    if (!isWindows) {
      // a link's pair dropped, which git hashes nothing for: its refresh hashes b, another of its size, and fails
      lutimesSync(join(dir, "l"), 1_600_000_000, 1_600_000_000);
      const both = cases.repository(dir).diffSync({ format: "name-only" });
      expect([both, await cases.ask(dir, diffArgs({ format: "name-only" }))]).toEqual([null, null]);
      // b left out of the paths asked: the refresh reads the whole index
      const one = { format: "name-only", pathspecs: ["l"] } as const;
      expect([cases.repository(dir).diffSync(one), await cases.ask(dir, diffArgs(one))]).toEqual([null, null]);
      if (process.getuid?.() !== 0) {
        // the index a link into a folder git may write: it takes the lock beside the file the link leads to
        mkdirSync(`${dir}-index`);
        renameSync(join(dir, ".git/index"), `${dir}-index/index`);
        symlinkSync(`${dir}-index/index`, join(dir, ".git/index"));
        chmodSync(join(dir, ".git"), 0o555);
        try {
          const linked = cases.repository(dir).diffSync({ format: "raw" });
          expect([linked, await cases.ask(dir, raw)]).toEqual([null, null]);
        } finally {
          chmodSync(join(dir, ".git"), 0o755);
        }
      }
    }
  });

  it("gives no answer where git's refresh hashes a link kept as a file under core.symlinks false", async () => {
    const dir = cases.copied(
      cases.kept(() => {
        const dir = cases.repo({ r: "r\n", ".gitattributes": "r filter=r\n" });
        cases.git(dir, "config", "core.symlinks", "false");
        cases.git(dir, "config", "filter.r.clean", "cat");
        cases.git(dir, "config", "filter.r.required", "true");
        cases.git(dir, "update-index", "--add", "--cacheinfo", `120000,${cases.blob(dir, "r")},l`);
        cases.puts(dir, { l: "r" }); // the link's target as its content
        cases.git(dir, "commit", "-q", "-m", "l");
        age(dir);
        cases.git(dir, "update-index", "--refresh");
        cases.git(dir, "config", "core.bigFileThreshold", "k");
        cases.git(dir, "config", "core.trustCtime", "false"); // utimes moves the ctime, maybe to another second
        return dir;
      }),
    ); // git writes to the index, or locks it, at each answer
    const raw = diffArgs({ format: "raw" });
    const both = async () => [
      cases.repository(dir).diffSync({ format: "raw" })?.toString() ?? null,
      (await cases.ask(dir, raw))?.toString() ?? null,
    ];
    // a required filter's file dropped, its stat alone changed: git hashes it by the filter, asking no threshold
    utimesSync(join(dir, "r"), 1_600_000_000, 1_600_000_000);
    expect(await both()).toEqual(["", ""]);
    // the link's file too, which git hashes as any regular file
    utimesSync(join(dir, "r"), 1_550_000_000, 1_550_000_000);
    utimesSync(join(dir, "l"), 1_600_000_000, 1_600_000_000);
    expect(await both()).toEqual([null, null]);
  });

  it("gives no answer where git's refresh hashes a racy file the diff left out", async () => {
    const dir = cases.copied(
      cases.kept(() => {
        const dir = cases.repo({ r: "r\n", b: "b\n", ".gitattributes": "r filter=r\n" });
        cases.git(dir, "config", "filter.r.clean", "cat");
        cases.git(dir, "config", "filter.r.required", "true");
        age(dir);
        cases.git(dir, "update-index", "--refresh");
        cases.git(dir, "config", "core.bigFileThreshold", "k");
        cases.git(dir, "config", "core.trustCtime", "false"); // utimes moves the ctime, maybe to another second
        return dir;
      }),
    ); // git writes to the index, or locks it, at each answer
    const raw = [...diffArgs({ format: "raw" }), "--", "r"];
    const both = async () => [
      cases
        .repository(dir)
        .diffSync({ format: "raw", pathspecs: ["r"] })
        ?.toString() ?? null,
      (await cases.ask(dir, raw))?.toString() ?? null,
    ];
    utimesSync(join(dir, "r"), 1_600_000_000, 1_600_000_000); // dropped, its stat alone changed: refreshed
    // b, of the index's stat, is not racy while the index is newer, and is where it is older than b
    expect(await both()).toEqual(["", ""]);
    utimesSync(join(dir, "r"), 1_550_000_000, 1_550_000_000); // dropped again: git refreshed it
    utimesSync(join(dir, ".git/index"), 1_650_000_000, 1_650_000_000);
    expect(await both()).toEqual([null, null]);
  });

  it.each<[string, string | null]>([
    ["0", "-\t-\ta\0"],
    ["0x10d", "-\t-\ta\0"],
    ["269", "-\t-\ta\0"],
    ["270", "29\t0\ta\0"],
    ["1k", "29\t0\ta\0"],
    [" 1K", "29\t0\ta\0"],
    ["", null],
    ["k", null],
    ["1kb", null],
  ])("is past %j as git reads it", async (value, expected) => {
    const dir = cases.keptRepo({ a: long(1) }, (dir) => {
      cases.puts(dir, { a: long(30) });
      cases.git(dir, "add", "-A");
      cases.git(dir, "config", "core.bigFileThreshold", value);
    });
    const said = await cases.expectDiff(dir, { format: "numstat", to: INDEX });
    expect(said).toBe(expected);
    await cases.expectDiff(dir, { format: "hunks", to: INDEX });
  });

  it("is not asked of the new side where the old one is binary by its attribute, as git's || stops there", async () => {
    const dir = cases.keptRepo({ ".gitattributes": "*.bin -diff\n", "a.bin": long(30), "c.bin": long(20) }, (dir) => {
      cases.git(dir, "mv", "a.bin", "b");
      rmSync(join(dir, "c.bin"));
      if (!isWindows) {
        symlinkSync("b", join(dir, "c.bin"));
      }
      cases.commit(dir);
      cases.git(dir, "config", "core.bigFileThreshold", "k");
    });
    const two = { from: "HEAD~1", to: "HEAD", format: "numstat", renames: true } as const;
    expect(await cases.expectDiff(dir, two)).toBe(`-\t-\t\0a.bin\0b\0-\t-\tc.bin\0`);
    // git -U0 shows the link added alone, so judges it by its size; with none, the deleted file is binary by attribute
    const hunks = isWindows ? "R100\0a.bin\0b\0D\0c.bin\0" : null;
    expect(await cases.expectDiff(dir, { ...two, format: "hunks" })).toBe(hunks);
  });

  describe("beside the index, past a threshold git cannot read", () => {
    /** A repository of `files`, all staged with a stat git cannot trust (as new as the index or newer: racy), then the
     *  threshold refused. */
    const racy = (files: Record<string, string>, staged: (dir: string) => void): string =>
      cases.kept(() => {
        const dir = cases.repo(files);
        staged(dir);
        const later = Date.now() / 1000 + 100_000;
        // the files not yet staged too: else one is racy only where git add -A runs in the second it was written
        const names = cases.git(dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0");
        for (const name of names.filter(Boolean)) {
          utimesSync(join(dir, name), later, later);
        }
        cases.git(dir, "add", "-A");
        cases.git(dir, "config", "core.bigFileThreshold", "k");
        return dir;
      });

    it.each([
      ["*.bin -diff\n", "a.bin", "b"],
      ["*.txt diff\n*.bin -diff\n", "a.txt", "b.bin"], // text by its attribute: no bytes read either
    ])("answers a rename binary by its attribute (%j), whose ids alone git compares", async (attributes, from, to) => {
      const dir = racy({ ".gitattributes": attributes, [from]: long(3) }, (d) => cases.git(d, "mv", from, to));
      const options = { to: INDEX, renames: true } as const;
      expect(await cases.expectDiff(dir, { ...options, format: "numstat" })).toBe(`-\t-\t\0${from}\0${to}\0`);
      expect(await cases.expectDiff(dir, { ...options, format: "hunks" })).toBe(`R100\0${from}\0${to}\0`);
    });

    it("fails where git reads the size of a binary file it would hash first, and -p heads it unread but a new one", async () => {
      const dir = racy({ ".gitattributes": "*.bin -diff\n", "a.bin": long(3) }, (d) =>
        cases.puts(d, { "a.bin": long(4) }),
      );
      expect(await cases.expectDiff(dir, { to: INDEX, format: "numstat" })).toBeNull();
      expect(await cases.expectDiff(dir, { to: INDEX, format: "hunks" })).toBe("M\0a.bin\0");
      // added: no regular file stands beside it, so -p reads it
      const added = racy({ ".gitattributes": "*.bin -diff\n" }, (d) => cases.puts(d, { "a.bin": long(3) }));
      expect(await cases.expectDiff(added, { to: INDEX, format: "numstat" })).toBeNull();
      expect(await cases.expectDiff(added, { to: INDEX, format: "hunks" })).toBeNull();
    });

    it("fails where git reads a racy file in place of its blob, as it hashes it first, and answers one it converts", async () => {
      const dir = racy({ ".gitattributes": "a diff\n", a: long(3) }, (d) => cases.puts(d, { a: long(4) }));
      expect(await cases.expectDiff(dir, { to: INDEX, format: "numstat" })).toBeNull();
      expect(await cases.expectDiff(dir, { to: INDEX, format: "hunks" })).toBeNull();
      const converted = cases.next(dir, (now) => {
        cases.puts(now, { ".gitattributes": "* diff text\n" });
        cases.git(now, "-c", "core.bigFileThreshold=1m", "add", ".gitattributes");
      });
      expect(await cases.expectDiff(converted, { to: INDEX, format: "numstat" })).toBe(
        "1\t1\t.gitattributes\x001\t0\ta\0",
      );
    });

    it("fails where git scores a rename to a racy file it would read in place of its blob, and answers one it converts", async () => {
      const moved = (d: string) => {
        cases.git(d, "mv", "a", "b");
        cases.puts(d, { b: long(4) });
      };
      const options = { to: INDEX, renames: true, format: "name-status" } as const;
      expect(await cases.expectDiff(racy({ a: long(3) }, moved), options)).toBeNull();
      const converted = racy({ ".gitattributes": "* text\n", a: long(3) }, moved);
      expect(await cases.expectDiff(converted, options)).toMatch(/^R0\d\d\0a\0b\0$/);
    });

    it("fails where git may read a racy file in place of its blob, as the sparse checkout takes it", async () => {
      const sparse = (dir: string) =>
        cases.next(dir, (now) => {
          cases.git(now, "config", "core.sparseCheckout", "true");
          cases.puts(now, { ".git/info/sparse-checkout": "/*\n" });
        });
      const dir = sparse(racy({ ".gitattributes": "a diff\n", a: long(3) }, (d) => cases.puts(d, { a: long(4) })));
      expect(await cases.expectDiff(dir, { to: INDEX, format: "numstat" })).toBeNull();
      expect(await cases.expectDiff(dir, { to: INDEX, format: "hunks" })).toBeNull();
      // a threshold git reads: the file hashed is the blob's bytes, whichever git reads
      const readable = cases.next(dir, (now) => {
        cases.git(now, "config", "--unset", "core.bigFileThreshold");
      });
      expect(await cases.expectDiff(readable, { to: INDEX, format: "numstat" })).toBe("1\t0\ta\0");
      const moved = sparse(
        racy({ a: long(3) }, (d) => {
          cases.git(d, "mv", "a", "b");
          cases.puts(d, { b: long(4) });
        }),
      );
      expect(await cases.expectDiff(moved, { to: INDEX, renames: true, format: "name-status" })).toBeNull();
    });
  });

  describe("beside the index in a sparse checkout, where git reads a file in place of its blob on its patterns alone", () => {
    const NAMES = ["a", "in/a", "in/deep/a", "in2/a", "out/a"];

    /** A repository whose files `NAMES` hold "1\n" at HEAD and "2\n2\n" staged, then of the same size on disk
     *  but other bytes with the stat staged: git counts the bytes on disk (1 1) where it reads them, else the blob's
     *  (2 1). */
    function staged(cone: boolean, patterns: string | null): string {
      const dir = cases.repo(Object.fromEntries(NAMES.map((name) => [name, "1\n"])));
      cases.git(dir, "config", "core.trustctime", "false");
      cases.puts(dir, Object.fromEntries(NAMES.map((name) => [name, "2\n2\n"])));
      age(dir);
      cases.git(dir, "add", "-A");
      cases.puts(dir, Object.fromEntries(NAMES.map((name) => [name, "3333"])));
      age(dir);
      cases.git(dir, "config", "core.sparseCheckout", "true");
      cases.git(dir, "config", "core.sparseCheckoutCone", String(cone));
      if (patterns !== null) {
        cases.puts(dir, { ".git/info/sparse-checkout": patterns });
      }
      return dir;
    }

    /** git's numstat, each file of `taken` counted from disk and the others from their blob. */
    const counted = (taken: readonly string[]) =>
      NAMES.map((name) => `${taken.includes(name) ? "1\t1" : "2\t1"}\t${name}\0`).join("");

    it.each([
      [false, null, NAMES], // no file: no patterns, every path in
      [false, "", []], // no pattern: none matches
      [false, "/*\n", NAMES],
      [false, "/*\n!/in/\n", ["a", "in2/a", "out/a"]],
      [false, "in/\n!deep/\n", ["in/a"]],
      [false, "a\n!/in/\n", NAMES], // a file's own match decides before its folder's
      [false, "/a\n!/in/\nin/deep/\n", ["a", "in/deep/a"]], // a folder's verdict stands for what nothing in it decides
      [false, "# c\n\n  \n/a  \n", ["a"]],
      [true, "/*\n!/*/\n/in/\n", ["a", "in/a", "in/deep/a"]],
      [true, "/*\n!/*/\n/in/\n!/in/*/\n/in/deep/\n", ["a", "in/a", "in/deep/a"]],
      [true, "/*\n!/*/\n/in/\n!/in/*/\n", ["a", "in/a"]],
      [true, "", ["a"]], // the files at the top are always in
      [true, "/*\n", NAMES],
      [true, "/in/\n", ["a", "in/a", "in/deep/a"]],
      [true, "/*\n!/*/\n/i\\n/\n", ["a", "in/a", "in/deep/a"]], // an escape dropped
      [true, "/in\\*/\n", ["a"]], // an escaped wildcard is a name, the pattern still of cone mode
      [true, "/*\n!/*/\n/in/*\n", ["a", "in/a", "in/deep/a"]], // no cone pattern: all read as gitignore lines
      [true, "!/*/\n/in/\n/in/\n!/in/*/\n", ["a", "in/a", "in/deep/a"]], // one of two `/in/` left whole
      [true, "/in/\n\r\n", ["in/a", "in/deep/a"]], // an empty one ends cone mode, where a top file is in
    ] as const)("takes the files of patterns %j %j as git does", async (cone, patterns, taken) => {
      const dir = cases.kept(() => staged(cone, patterns));
      expect(await cases.expectDiff(dir, { to: INDEX, format: "numstat" })).toBe(counted(taken));
    });

    it("compares the folders named in cone mode as core.ignoreCase does", async () => {
      const made = cases.kept(() => staged(true, "/*\n!/*/\n/IN/\n"));
      for (const [fold, taken] of [
        ["true", ["a", "in/a", "in/deep/a"]],
        ["false", ["a"]],
      ] as const) {
        const dir = cases.next(made, (now) => {
          cases.git(now, "config", "core.ignoreCase", fold);
        });
        expect(await cases.expectDiff(dir, { to: INDEX, format: "numstat" }), fold).toBe(counted(taken));
      }
    });

    it("reads the patterns of the work tree asked, a linked one's of its own", async () => {
      const { dir, linked } = cases.kept(() => {
        const dir = staged(false, "/*\n");
        cases.git(dir, "worktree", "add", "-q", "--detach", "wt");
        const linked = `${dir}/wt`;
        cases.puts(linked, Object.fromEntries(NAMES.map((name) => [name, "2\n2\n"])));
        age(linked);
        cases.git(linked, "add", "-A");
        cases.puts(linked, Object.fromEntries(NAMES.map((name) => [name, "3333"])));
        age(linked);
        cases.puts(linked, {
          [join(cases.git(linked, "rev-parse", "--absolute-git-dir"), "info/sparse-checkout")]: "/in/\n",
        });
        return { dir, linked };
      });
      expect(await cases.expectDiff(linked, { to: INDEX, format: "numstat" })).toBe(counted(["in/a", "in/deep/a"]));
      expect(await cases.expectDiff(dir, { to: INDEX, format: "numstat" })).toBe(counted(NAMES));
    });
  });

  it("fails where git hashes a file of the work tree to count it, read before to find a rename", async () => {
    const dir = cases.keptRepo({ a: long(3) }, (dir) => {
      renameSync(join(dir, "a"), join(dir, "b"));
      appendFileSync(join(dir, "b"), "more\n");
      cases.git(dir, "config", "core.bigFileThreshold", "k");
    });
    const options = { untracked: true, renames: true } as const;
    expect(await cases.expectDiff(dir, { ...options, format: "name-status" })).toMatch(/^R0\d\d\0a\0b\0$/);
    expect(await cases.expectDiff(dir, { ...options, format: "numstat" })).toBeNull();
    expect(await cases.expectDiff(dir, { ...options, format: "hunks" })).toBeNull();
  });
});

// git opens a file it reads to tell whether it changed before it converts it (ce_compare_data, and diff's
// diff_populate_filespec once its stat changed), and calls it changed where that open fails.
describe.skipIf(isWindows || process.getuid?.() === 0)("a file git cannot open where it reads it", () => {
  /** `files` committed, `made` done, then the file `a` locked to its owner too. */
  const locked = (files: Readonly<Record<string, string>>, made: (dir: string) => void): string =>
    cases.keptRepo(files, (dir) => {
      made(dir);
      chmodSync(join(dir, "a"), 0);
    });

  /** The file `a` as new as the index or newer (racy), staged as it is. */
  const racy = (dir: string) => {
    const later = Date.now() / 1000 + 100_000;
    utimesSync(join(dir, "a"), later, later);
    cases.git(dir, "add", "a");
  };

  it.each<[string, Readonly<Record<string, string>>, (dir: string) => void, string, string]>([
    [
      "staged and racy",
      { a: "1\n", b: "x\n" },
      (dir) => (cases.puts(dir, { a: "2\n" }), racy(dir)),
      "MM a",
      "1\t1\ta\0",
    ],
    ["racy", { a: "1\n" }, racy, " M a", ""],
    ["of another stat, its size the same", { a: "1\n" }, (dir) => utimesSync(join(dir, "a"), 1, 1), " M a", ""],
    [
      "of another size, binary by its attribute",
      { ".gitattributes": "a -diff\n", a: "1\n" },
      (dir) => cases.puts(dir, { a: "one\n" }),
      " M a",
      "",
    ],
    [
      "emptied, binary by its attribute",
      { ".gitattributes": "a -diff\n", a: "1\n" },
      (dir) => cases.puts(dir, { a: "" }),
      " M a",
      "",
    ],
    ["emptied, binary before", { a: "1\0\n" }, (dir) => cases.puts(dir, { a: "" }), " M a", ""],
    [
      "racy, which a filter git would fail at cleans",
      { ".gitattributes": "a filter=x\n", a: "1\n" },
      (dir) => {
        racy(dir);
        cases.git(dir, "config", "filter.x.clean", "false");
        cases.git(dir, "config", "filter.x.required", "true");
      },
      " M a",
      "",
    ],
  ])("is changed, %s, and its blob read beside it", async (_, files, made, change, staged) => {
    const dir = locked(files, made);
    expect(await cases.expectChanges(dir)).toEqual([change]);
    await cases.expectStates(dir, { a: "modified" });
    expect(await cases.expectDiff(dir, { to: INDEX, format: "numstat" })).toBe(staged);
    expect(await cases.expectDiff(dir, { format: "name-status" })).toBe("M\0a\0");
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBeNull(); // git cannot hash it to count it
  });

  it.each([
    ["beside a file a program converts", []],
    ["before a program is asked of an added file", ["z.x"]],
  ])("fails the count at once, %s: no program starts again, nor one git starts none of", async (_, added) => {
    const files = { ".gitattributes": "*.x filter=x\n", a: "1\n", "f.x": "1\n" };
    const made = (dir: string) => {
      cases.git(dir, "config", "filter.x.clean", "echo %f >>.git/started; cat");
      cases.puts(dir, { a: "one\n", "f.x": "two\n", ...Object.fromEntries(added.map((name) => [name, "z\n"])) });
      if (added.length > 0) {
        cases.git(dir, "add", "--intent-to-add", ...added);
      }
      rmSync(join(dir, ".git/started"), { force: true });
    };
    const dir = cases.copied(cases.keptRepo(files, made));
    chmodSync(join(dir, "a"), 0);
    const started = () => {
      const names = readFileSync(join(dir, ".git/started"), "utf8");
      rmSync(join(dir, ".git/started"));
      return names;
    };
    expect(cases.repository(dir).diffSync({ format: "numstat" })).toBeNull();
    expect(started()).toBe("f.x\n");
    expect(await cases.ask(dir, ["diff", "--numstat", "-z"])).toBeNull();
    expect(started()).toBe("f.x\n");
  });

  it("counts a link led to a file no one may read, before a program is asked of an added file", async () => {
    const made = (dir: string) => {
      symlinkSync("one", join(dir, "link"));
      cases.git(dir, "add", "link");
      cases.git(dir, "commit", "-qm", "a link");
      cases.git(dir, "config", "filter.x.clean", "cat");
      rmSync(join(dir, "link"));
      symlinkSync("a", join(dir, "link"));
      cases.puts(dir, { a: "untracked\n", "z.x": "z\n" });
      cases.git(dir, "add", "--intent-to-add", "z.x");
    };
    const dir = locked({ ".gitattributes": "*.x filter=x\n" }, made);
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBe("1\t1\tlink\x001\t0\tz.x\0");
  });

  it.each<[string, (dir: string) => void]>([
    ["racy", racy],
    ["of another stat", (dir) => utimesSync(join(dir, "a"), 1, 1)],
  ])("is changed to git status alone, empty and %s, as git diff reads nothing of it", async (_, made) => {
    const dir = locked({ a: "" }, made);
    expect(await cases.expectChanges(dir)).toEqual([" M a"]);
    await cases.expectStates(dir, { a: "clean" });
    expect(await cases.expectDiff(dir, { format: "name-status" })).toBe("");
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBe("");
  });

  it("is changed where git would hash it but for a threshold it cannot read, as it opens it first", async () => {
    const made = (dir: string) => {
      racy(dir);
      cases.git(dir, "config", "core.bigFileThreshold", "k");
    };
    const dir = locked({ a: "1\n" }, made);
    expect(await cases.expectChanges(dir)).toEqual([" M a"]);
    await cases.expectStates(dir, { a: "modified" });
    expect(await cases.expectDiff(dir, { format: "name-status" })).toBe("M\0a\0");
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBeNull();
  });
});
