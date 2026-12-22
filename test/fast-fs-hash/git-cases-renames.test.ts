import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

import { GitRepository } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, GitCases } from "./_git-cases";

const cases = new GitCases("git-cases-renames");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

/** Twenty lines that share none with another `tag`'s. */
const text = (tag: string) => Array.from({ length: 20 }, (_, i) => `${tag} line ${i}\n`).join("");

/** Moves the file `from` on disk alone, and has the index know `to` by git add --intent-to-add. */
function moveOnDisk(dir: string, from: string, to: string): void {
  mkdirSync(dirname(`${dir}/${to}`), { recursive: true });
  renameSync(`${dir}/${from}`, `${dir}/${to}`);
  cases.git(dir, "add", "--intent-to-add", "--force", to);
}

/** A repository in the middle of a merge that both sides changed `u` in, beside the unchanged `rest`. */
async function merging(u: string, rest: Readonly<Record<string, string>>): Promise<string> {
  const dir = cases.repo({ u, ...rest });
  cases.git(dir, "checkout", "-q", "-b", "other");
  cases.puts(dir, { u: `${u}theirs\n` });
  cases.commit(dir);
  cases.git(dir, "checkout", "-q", "main");
  cases.puts(dir, { u: `${u}ours\n` });
  cases.commit(dir);
  await cases.ask(dir, ["merge", "-q", "other"]);
  return dir;
}

/** What git status lists with the renames it finds by itself, one entry after another, a rename's two names too. */
const renamed = async (dir: string, folders?: readonly string[]) =>
  (await cases.expectChanges(dir, folders, { renames: true })).join("|");

/** A repository of `config`, as lines of its file: a key with no value is one no option of git writes. */
function configure(dir: string, ...config: readonly string[]): void {
  const file = `${dir}/.git/config`;
  const own = readFileSync(file, "utf8").split("[test]")[0]!;
  const lines = config.map((line) => `[${line.slice(0, line.indexOf("."))}]\n${line.slice(line.indexOf(".") + 1)}\n`);
  writeFileSync(file, `${own}[test]\n${lines.join("")}`);
}

describe.each(BOTH_FORMATS)("GitRepository.changes with renames, %s", (_, format) => {
  it("names what a staged file was renamed from, then edited or not, and a folder's files each", async () => {
    const dir = cases.keptRepo(
      { a: text("a"), b: text("b"), c: "", "d/e/f": text("f"), "d/g": text("g") },
      (dir) => {
        for (const [from, to] of ["a a2", "b b2", "c c2", "d e"].map((pair) => pair.split(" "))) {
          cases.git(dir, "mv", from!, to!);
        }
        appendFileSync(`${dir}/b2`, "more\n");
        cases.git(dir, "add", "b2");
      },
      ...format,
    );
    expect(await renamed(dir)).toBe("R  a2|a|R  b2|b|R  c2|c|R  e/e/f|d/e/f|R  e/g|d/g");
    expect(await cases.expectChanges(dir), "unasked").toEqual(
      ["a", "a2", "b", "b2", "c", "c2", "d/e/f", "d/g", "e/e/f", "e/g"].map((name) =>
        /2|^e/.test(name) ? `A  ${name}` : `D  ${name}`,
      ),
    );
    const repository = cases.repository(dir);
    expect(await repository.changes({ renames: true })).toEqual(repository.changesSync({ renames: true }));
  });

  it("names what a file only the disk has moved was renamed from, once git add -N tells of it", async () => {
    const dir = cases.repo({ a: text("a"), b: text("b"), c: "", "d/e": text("e"), ".gitignore": "*.no\n" }, ...format);
    renameSync(`${dir}/a`, `${dir}/a2`);
    expect(await renamed(dir), "untracked").toBe(" D a|?? a2");
    cases.git(dir, "add", "-N", "a2");
    for (const [from, to] of ["b n/b2", "c c2", "d/e e.no"].map((pair) => pair.split(" "))) {
      moveOnDisk(dir, from!, to!);
    }
    appendFileSync(`${dir}/n/b2`, "more\n");
    expect(await renamed(dir)).toBe(" R a2|a| R c2|c| R e.no|d/e| R n/b2|b");
  });

  it("pairs submodules by their commit, and none that only the disk has moved", async () => {
    const one = cases.repo({ f: "1\n" }, ...format);
    const dir = cases.init(...format);
    cases.puts(dir, { a: "1\n" });
    cpSync(one, `${dir}/s`, { recursive: true });
    cases.commit(dir);
    moveOnDisk(dir, "s", "t");
    expect(await renamed(dir)).toBe(" D s| A t");
    cases.git(dir, "add", "-A");
    expect(await renamed(dir)).toBe("R  t|s");
  });
});

describe("GitRepository.changes with renames", () => {
  it("tells both letters of a file renamed in the index, its old name there again, and one staged then moved", async () => {
    const dir = cases.keptRepo({ a: text("a"), b: text("b"), c: text("c") }, (dir) => {
      cases.git(dir, "mv", "a", "a2");
      cases.git(dir, "mv", "b", "b2");
      cases.puts(dir, { a: "other\n", a2: `${text("a")}more\n`, c: `${text("c")}more\n` });
      rmSync(`${dir}/b2`);
      cases.git(dir, "add", "c");
      moveOnDisk(dir, "c", "c2");
    });
    expect(await renamed(dir)).toBe("RM a2|a|RD b2|b|M  c| R c2|c|?? a");
  });

  it("tells the old name of the work tree's rename where the index has changed the new one too", async () => {
    const dir = cases.repo({ a: text("a"), b: text("b"), c: text("c") });
    cases.git(dir, "rm", "-q", "--cached", "b");
    rmSync(`${dir}/b`);
    moveOnDisk(dir, "a", "b");
    expect(await renamed(dir)).toBe("DR b|a");
    cases.git(dir, "mv", "c", "c2");
    moveOnDisk(dir, "c2", "c");
    expect(await renamed(dir)).toBe("DR b|a| R c|c2|R  c2|c");
  });

  it("has an unmerged path take the file deleted that it is alike, and its own side deleted be renamed", async () => {
    const dir = await merging("1\n", { gone: text("g") });
    expect(await renamed(dir)).toBe("UU u");
    rmSync(`${dir}/gone`);
    expect(await renamed(dir)).toBe(" D gone|UU u");
    cases.puts(dir, { u: text("g") });
    expect(await renamed(dir), "git lists gone no more").toBe("UU u");
    expect(await cases.expectChanges(dir)).toEqual([" D gone", "UU u"]);

    const other = await merging(text("u"), {});
    cases.puts(other, { u: `${text("u")}ours\n` });
    moveOnDisk(other, "u", "v");
    expect(await renamed(other)).toBe("UU u| R v|u");
  });

  it("counts the unmerged path taking a file among its copies", async () => {
    const dir = await merging("1\n", { gone: text("g") });
    configure(dir, "status.renames = copies");
    moveOnDisk(dir, "gone", "new");
    cases.puts(dir, { u: text("g") });
    expect(await renamed(dir)).toBe(" C new|gone|UU u");
    configure(dir);
    expect(await renamed(dir)).toBe(" R new|gone|UU u");
  });

  it("finds copies under status.renames copies: of a file deleted, all but the last, and of one changed", async () => {
    const dir = cases.repo({ a: text("a"), b: text("b"), c: text("c") });
    configure(dir, "status.renames = copies");
    cases.puts(dir, { a1: text("a"), a2: `${text("a")}more\n`, b: `${text("b")}more\n`, b1: text("b") });
    rmSync(`${dir}/a`);
    cases.git(dir, "add", "-A");
    cases.puts(dir, { c: `${text("c")}more\n`, c1: text("c"), c2: text("c") });
    cases.git(dir, "add", "-N", "c1", "c2");
    expect(await renamed(dir)).toBe("C  a1|a|R  a2|a|M  b|C  b1|b| M c| C c1|c| C c2|c");
    configure(dir);
    expect(await renamed(dir)).toBe("R  a1|a|A  a2|M  b|A  b1| M c| A c1| A c2");
  });

  it("copies from the first of one content that is unused or of the same base name, deleted or not", async () => {
    const dir = cases.keptRepo({ "x/a": text("a"), "y/b": text("a") }, (dir) => {
      configure(dir, "status.renames = copies");
      cases.puts(dir, { "x/a": "other\n", "z/a": text("a") });
      rmSync(`${dir}/y/b`);
      cases.git(dir, "add", "-A");
    });
    expect(await renamed(dir)).toBe("M  x/a|D  y/b|C  z/a|x/a");
  });

  it("copies nothing from a file unmerged in the index but what HEAD and our side have of it", async () => {
    const dir = await merging(text("u"), {});
    configure(dir, "status.renames = copies");
    cases.puts(dir, { v: `${text("u")}ours\n`, w: `${text("u")}ours\n` });
    cases.git(dir, "add", "v");
    cases.git(dir, "add", "-N", "w");
    expect(await renamed(dir)).toBe("UU u|C  v|u| C w|u");
  });

  it("follows status.renames, else the first diff.renames, in every form git reads", async () => {
    const dir = cases.repo({ a: text("a") });
    cases.git(dir, "mv", "a", "b");
    const rows: [config: string[], renames: boolean][] = [
      [[], true],
      [["status.renames = false"], false],
      [["diff.renames = false"], false],
      [["status.renames = true", "diff.renames = false"], true],
      [["diff.renames = false", "status.renames = true"], true],
      [["diff.renames = false", "diff.renames = true"], false],
      [["diff.renames = true", "diff.renames = false"], true],
      [["status.renames = false", "status.renames = true"], true],
      [["diff.renames = true", "diff.renames = bogus"], true], // not looked at
      [["status.renames = no", "diff.renames = bogus"], false],
      [["status.renames"], true],
      [["status.renames ="], false],
      [["status.renames = Copy"], true],
      [["status.renames = 1k"], true],
      [["status.renames = 0k"], false],
      [["status.renames = -1"], true],
    ];
    for (const [config, renames] of rows) {
      configure(dir, ...config);
      expect(await renamed(dir), config.join()).toBe(renames ? "R  b|a" : "D  a|A  b");
    }
  });

  it("is null for a value of the four keys git fails on, renames asked or not; diff() reads none", async () => {
    const dir = cases.repo({ a: text("a") });
    cases.git(dir, "mv", "a", "b");
    const values = {
      renames: [" = copied", " = 5000000000", " = 1kb"],
      renameLimit: ["", " =", " = all", " = 1.5", " = 3g", " = 2147483648", " = 99999999999999999999"],
    };
    for (const section of ["status", "diff"]) {
      for (const [key, list] of Object.entries(values)) {
        for (const value of list) {
          const line = `${section}.${key}${value}`;
          configure(dir, line);
          expect(await renamed(dir), line).toBe("");
          expect(cases.repository(dir).changesSync({ renames: true }), line).toBeNull();
          expect(await cases.expectChanges(dir), line).toEqual([]);
          expect(cases.repository(dir).changesSync(), line).toBeNull();
          if (section === "diff") {
            expect(() => cases.git(dir, "diff", "HEAD"), line).toThrow();
          }
          expect(cases.repository(dir).diffSync({ format: "name-status" })?.toString(), line).toBe("D\0a\0A\0b\0");
        }
      }
    }
    configure(dir, "status.renameLimit = 5", "diff.renameLimit = all");
    expect(await renamed(dir), "not looked at").toBe("R  b|a");
  });

  it("compares no files but of one content or one name where there are more than the limit", async () => {
    const names = ["1", "2", "3"];
    const dir = cases.repo(Object.fromEntries([...names, "same", "d/base"].map((name) => [name, text(name)])));
    cases.git(dir, "mv", "same", "same2");
    cases.git(dir, "mv", "d", "e");
    for (const name of names) {
      cases.git(dir, "mv", name, `n${name}`);
    }
    for (const name of ["e/base", ...names.map((name) => `n${name}`)]) {
      appendFileSync(`${dir}/${name}`, "more\n");
    }
    cases.git(dir, "add", "-A");
    const all = "R  e/base|d/base|R  n1|1|R  n2|2|R  n3|3|R  same2|same";
    const few = "D  1|D  2|D  3|R  e/base|d/base|A  n1|A  n2|A  n3|R  same2|same";
    const rows: [config: string[], says: string][] = [
      [["status.renameLimit = 3"], all],
      [["status.renameLimit = 2"], few],
      [["status.renameLimit = 0"], all],
      [["status.renameLimit = 0x2"], few],
      [["status.renameLimit = 2", "status.renameLimit = -2"], all],
      [["status.renameLimit = 1k", "diff.renameLimit = 2"], all],
      [["diff.renameLimit = 2", "status.renameLimit = -1"], all],
      [["status.renameLimit = -1", "diff.renameLimit = 2"], few],
      [["diff.renameLimit = 2", "diff.renameLimit = 3"], few],
      [["diff.renameLimit = -7", "diff.renameLimit = 2"], all],
    ];
    for (const [config, says] of rows) {
      configure(dir, ...config);
      expect(await renamed(dir), config.join()).toBe(says);
    }
    configure(dir, "status.renameLimit = 2");
    cases.git(dir, "reset", "-q");
    cases.git(dir, "add", "-N", "e/base", "n1", "n2", "n3", "same2");
    expect(await renamed(dir), "in the work tree").toBe(few.replace(/([RDA]) {2}/g, " $1 "));
  });

  it("pairs among the folders asked alone, and in a sparse index", async () => {
    const dir = cases.repo({ "x/a": text("a"), "y/b": text("b"), "z/c": text("c") });
    cases.git(dir, "mv", "x/a", "y/a");
    expect(await renamed(dir, ["y"])).toBe("A  y/a");
    expect(await renamed(dir, ["x"])).toBe("D  x/a");
    expect(await renamed(dir, ["x", "y"])).toBe("R  y/a|x/a");
    cases.git(dir, "reset", "-q", "--hard");
    cases.git(dir, "sparse-checkout", "set", "--cone", "--sparse-index", "x");
    cases.git(dir, "mv", "x/a", "x/a2");
    expect(await renamed(dir)).toBe("R  x/a2|x/a");
  });

  it("scores files of each length up to 200 against one another as git, lines shared, cut and past 64 bytes", async () => {
    const lines = ["}\n", "\n", "  return value;\n", `${"wide ".repeat(13)}\n`, `${"é".repeat(32)}\n`, "x".repeat(130)];
    const long = Array.from({ length: 60 }, (_, i) => `${i * 7919}${lines[i % 7] ?? `own ${i}\n`}`).join("");
    for (const line of [...lines, "own 6\n"]) {
      expect(long).toContain(line);
    }
    const lengths = Array.from({ length: 201 }, (_, i) => i);
    const cut = (length: number) => Buffer.from(long).subarray(length * 3, length * 4);
    const dir = cases.repo(Object.fromEntries(lengths.map((length) => [`old/${length}`, cut(length)])));
    rmSync(`${dir}/old`, { recursive: true });
    const edited = (length: number) => Buffer.concat([cut(length).subarray(length >> 3), Buffer.from(`${length}`)]);
    cases.puts(dir, Object.fromEntries(lengths.map((length) => [`new/n${length}`, edited(length)])));
    cases.commit(dir);
    await cases.expectDiff(dir, { from: "HEAD~1", to: "HEAD", renames: true, format: "patch" });
    const says = await cases.expectDiff(dir, { from: "HEAD~1", to: "HEAD", renames: true, format: "name-status" });
    const scores = new Set(says!.match(/R\d{3}/g));
    expect(scores.size, "scores").toBeGreaterThan(20);
  });

  it("takes line ends for one another in a file its attributes make text", async () => {
    const dir = cases.keptRepo({ a: text("a"), b: text("b"), ".gitattributes": "b2 -diff\n" }, (dir) => {
      for (const name of ["a", "b"]) {
        cases.git(dir, "mv", name, `${name}2`);
        cases.puts(dir, { [`${name}2`]: text(name).replaceAll("\n", "\r\n") });
      }
      cases.git(dir, "-c", "core.autocrlf=false", "add", "-A");
    });
    expect(await renamed(dir)).toBe("R  a2|a|D  b|A  b2");
  });

  it.skipIf(isWindows)("pairs a file on disk by what git converts it to", async () => {
    const dir = cases.repo({ lines: text("lines"), wide: text("wide"), id: `${text("id")}$Id$\n`, over: text("over") });
    cases.puts(dir, {
      ".gitattributes": "*.lf text\n*.utf16 working-tree-encoding=UTF-16LE\n*.id ident\n*.drv filter=gone\n",
    });
    cases.commit(dir);
    for (const [from, to] of ["lines lines.lf", "wide wide.utf16", "id id.id"].map((pair) => pair.split(" "))) {
      moveOnDisk(dir, from!, to!);
    }
    cases.puts(dir, {
      "lines.lf": text("lines").replaceAll("\n", "\r\n"),
      "id.id": `${text("id")}$Id: 0123456789012345678901234567890123456789 $\n`,
    });
    writeFileSync(`${dir}/wide.utf16`, `${text("wide")}more\n`, "utf16le");
    expect(await renamed(dir)).toBe(" R id.id|id| R lines.lf|lines| R wide.utf16|wide");

    cases.git(dir, "config", "filter.gone.clean", "tr X x");
    moveOnDisk(dir, "over", "over.drv");
    cases.puts(dir, { "over.drv": text("over").toUpperCase().replaceAll("X", "x") + text("over") });
    const untold = new GitRepository({ root: dir, env: cases.env, filters: false });
    expect(await untold.changes({ renames: true }), "no program may tell").toBeNull();
    expect(await renamed(dir)).toContain(" R over.drv|over");
  });

  it.skipIf(isWindows)("pairs a symlink by its target, an executable file, a FIFO as an empty file", async () => {
    const dir = cases.repo({ a: text("a"), empty: "" });
    symlinkSync("target", `${dir}/l`);
    cases.commit(dir);
    moveOnDisk(dir, "a", "a2");
    chmodSync(`${dir}/a2`, 0o755);
    moveOnDisk(dir, "l", "l2");
    moveOnDisk(dir, "empty", "fifo");
    rmSync(`${dir}/fifo`);
    execFileSync("mkfifo", [`${dir}/fifo`]);
    expect(await renamed(dir)).toBe(" R a2|a| R fifo|empty| R l2|l");
    rmSync(`${dir}/fifo`);
    cases.git(dir, "add", "-A");
    expect(await renamed(dir)).toBe("R  a2|a|D  empty|R  l2|l");
    rmSync(`${dir}/l2`);
    symlinkSync("target2", `${dir}/l2`);
    cases.git(dir, "add", "-A");
    expect(await renamed(dir), "another target").toBe("R  a2|a|D  empty|D  l|A  l2");
  });
});
