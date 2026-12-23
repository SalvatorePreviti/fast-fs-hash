import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";

import type { GitRepository, GitSearchLinesOptions, GitSearchOptions } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { gitRepositoryEnv } from "../../packages/fast-fs-hash/src/git/git-env";
import { BOTH_FORMATS, GitCases } from "./_git-cases";
import type { Files } from "./_git-import";

const cases = new GitCases("git-search");
const isWindows = process.platform === "win32";
const isRoot = process.getuid?.() === 0;
const isMac = process.platform === "darwin";
const isGlibc = process.platform === "linux" && JSON.stringify(process.report.getReport()).includes('"glibcVersionR');

afterAll(() => cases.clean());

const namesIn = (names: Buffer | null): string[] | null => names?.toString().split("\0").slice(0, -1) ?? null;

/** What git grep prints in `dir`, asked for names or lines by `form`; null where it fails. */
function gitPrints(
  dir: string,
  form: readonly string[],
  texts: readonly string[],
  options: GitSearchOptions,
): Buffer | null {
  const revision = options.revision;
  const { code, out } = cases.askSync(dir, [
    "grep",
    ...form,
    "-z",
    "-F",
    ...(options.index === true ? ["--cached"] : []),
    ...(options.untracked === true ? ["--untracked"] : []),
    ...(options.words === true ? ["-w"] : []),
    ...(options.ignoreCase === true ? ["-i"] : []),
    ...(options.binary === false ? ["-I"] : []),
    ...(options.allTexts === true ? ["--all-match"] : []),
    ...texts.flatMap((text) => ["-e", text]),
    ...(revision === undefined ? [] : [revision]),
    "--",
    ...(options.pathspecs ?? []),
  ]);
  if (code > 1 || revision === undefined) {
    return code > 1 ? null : out;
  }
  // git names a commit's file `HEAD:name`
  const end = form.includes("-n") ? "\n" : "\0";
  const records = out.toString("latin1").split(end);
  return Buffer.from(records.map((record) => record.slice(revision.length + 1)).join(end), "latin1");
}

/** What git grep names in `dir`; null where it fails. */
const gitSays = (dir: string, texts: readonly string[], options: GitSearchOptions): string[] | null =>
  namesIn(gitPrints(dir, ["-l"], texts, options));

/** Expects git's bytes, or fails by the first row that differs: vitest takes minutes to diff all of a large file's. */
function expectRows(got: Buffer | null, says: Buffer | null, about: string): void {
  if (got === null || says === null ? got !== says : !got.equals(says)) {
    const [ours, gits] = [got, says].map((rows) => rows?.toString("latin1").split("\n") ?? ["null"]);
    const at = ours.findIndex((row, i) => row !== gits[i]);
    const shown = [ours, gits].map((rows) => JSON.stringify(rows.at(at)?.slice(0, 200)));
    expect.fail(`${about}: row ${at} is ${shown[0]}, git's ${shown[1]}`);
  }
}

/** Expects git's lines of both methods, and gives them, each NUL a `|`. */
async function expectLines(
  dir: string,
  texts: string | readonly string[],
  options: GitSearchLinesOptions = {},
): Promise<string[] | null> {
  const says = gitPrints(dir, ["-n"], [texts].flat(), { ...options, binary: false });
  using repository = cases.repository(dir);
  const about = `lines of ${JSON.stringify([texts, options])}`;
  expectRows(await repository.searchLines(texts, options), says, about);
  expectRows(repository.searchLinesSync(texts, options), says, about);
  return says?.toString().replaceAll("\0", "|").split("\n").slice(0, -1) ?? null;
}

/** Expects git's names of both methods, and gives them; its lines too. */
async function expectSearch(
  dir: string,
  texts: string | readonly string[],
  options: GitSearchOptions = {},
): Promise<string[] | null> {
  const says = gitSays(dir, [texts].flat(), options);
  using repository = cases.repository(dir);
  const about = JSON.stringify([texts, options]);
  expect(namesIn(await repository.search(texts, options)), about).toEqual(says);
  expect(namesIn(repository.searchSync(texts, options)), about).toEqual(says);
  const { binary: _, ...lines } = options;
  await expectLines(dir, texts, lines);
  return says;
}

/** Makes `files` older than the index, so that their stats alone tell they are as it has them. */
function age(dir: string, files: Files): void {
  for (const name of Object.keys(files)) {
    utimesSync(`${dir}/${name}`, 1_600_000_000, 1_600_000_000);
  }
  cases.git(dir, "update-index", "-q", "--really-refresh");
}

/** A repository of `files`, each of the stat its index has. */
function aged(files: Files, ...options: string[]): string {
  const dir = cases.repo(files, ...options);
  age(dir, files);
  return dir;
}

const TEXTS: Files = {
  accent: "x\u{e9}foo bar\n",
  binary: "needle foo\0",
  crlf: "one\r\ntwo\r\n",
  dot: "foo.",
  dots: ".foo.x\n",
  empty: "",
  "in/deep/twice": "afoo foo\n",
  "in/upper": "FOO Needle\n",
  line: "\n",
  part: "a_foo foo1 xfoo\n",
};

describe("GitRepository.search", () => {
  describe.each(BOTH_FORMATS)("in %s", (_, init) => {
    it("names what git grep does, by each option, in the work tree, the index and with the untracked files", async () => {
      const dir = cases.kept(() => {
        const made = aged(TEXTS, ...init);
        cases.puts(made, {
          ".gitignore": "*.log\n",
          "a.log": "foo",
          "in/new": "a foo",
          "0": "Foo",
          dot: "changed foo",
        });
        return made;
      });
      expect(await expectSearch(dir, "foo")).toEqual(["accent", "binary", "dot", "dots", "in/deep/twice", "part"]);
      expect(await expectSearch(dir, "foo", { words: true })).toEqual([
        "accent",
        "binary",
        "dot",
        "dots",
        "in/deep/twice",
      ]);
      expect(await expectSearch(dir, "fOo", { words: true, ignoreCase: true, binary: false })).toEqual([
        "accent",
        "dot",
        "dots",
        "in/deep/twice",
        "in/upper",
      ]);
      expect(await expectSearch(dir, ["changed", "two"], { index: true })).toEqual(["crlf"]);
      expect(await expectSearch(dir, ["changed", "two"])).toEqual(["crlf", "dot"]);
      expect(await expectSearch(dir, "foo", { untracked: true })).toEqual([
        "accent",
        "binary",
        "dot",
        "dots",
        "in/deep/twice",
        "in/new",
        "part",
      ]);
    });
  });

  it("takes a text's ends, its lines and an empty one as git does", async () => {
    const dir = cases.kept(() => aged(TEXTS));
    for (const text of [".foo", "foo.", "oo b", "e\r", "two\none", "zz\n", "", "\u{e9}", "zz"]) {
      await expectSearch(dir, text);
      await expectSearch(dir, text, { words: true });
    }
    expect(await expectSearch(dir, "")).not.toContain("empty");
    using repository = cases.repository(dir);
    expect(namesIn(await repository.search([`${"zz\n".repeat(200_000)}two`]))).toEqual(["crlf"]);
    expect(await expectSearch(dir, ["zz", "needle"], { ignoreCase: true })).toEqual(["binary", "in/upper"]);
  });

  it("finds a text at each place of one longer than the block compared at once, and no other", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [
        String(1000 + i),
        "nEedle_".repeat(30).slice(0, i) + (i % 2 === 0 ? " Needle." : " Neddle.") + "-".repeat(i % 70),
      ]),
    );
    const dir = cases.kept(() => aged(files));
    using repository = cases.repository(dir);
    const named = (holds: (text: string) => boolean) => Object.keys(files).filter((name) => holds(String(files[name])));
    expect(namesIn(await repository.search("Needle"))).toEqual(named((text) => text.includes("Needle")));
    expect(namesIn(await repository.search("needle", { ignoreCase: true }))).toEqual(
      named((text) => /needle/i.test(text)),
    );
    expect(namesIn(await repository.search("needle", { ignoreCase: true, words: true }))).toEqual(
      named((text) => /\bneedle\b/i.test(text)),
    );
  });

  it("finds a text cut between two pieces of a large file, and judges its ends there", async () => {
    const PIECE = 256 * 1024;
    const around = (at: number, text: string) => "-".repeat(at) + text + "-".repeat(PIECE);
    const files: Record<string, string> = {
      whole: around(10, "a needle b"),
      end: "-".repeat(PIECE * 2 - 6) + "needle",
      last: "-".repeat(PIECE + 100) + "needle",
    };
    for (const back of [0, 1, 3, 5, 6, 7, 8]) {
      files[`cut${back}`] = around(PIECE - back, "needle");
      files[`before${back}`] = around(PIECE - back, "xneedle");
      files[`after${back}`] = around(PIECE - back, "needlex");
    }
    const dir = cases.kept(() => {
      const made = cases.repo({ kept: "needle" });
      cases.puts(made, files);
      return made;
    });
    expect(await expectSearch(dir, "needle", { untracked: true })).toHaveLength(Object.keys(files).length + 1);
    const words = await expectSearch(dir, ["needle", "zz"], { untracked: true, words: true, binary: false });
    expect(words).toHaveLength(Object.keys(files).length + 1 - 14);
  });

  it("judges a file by its own bytes where git converts its line ends, not by its blob's", async () => {
    // past the first 8000 bytes on the disk alone: git takes the file for text, its blob for binary
    const text = `${"a\r\n".repeat(3000)}\0${"needle\r\n".repeat(20_000)}`;
    const files = { ".gitattributes": "* text eol=crlf\n", large: text, small: text.slice(0, 20_000) };
    const dir = cases.kept(() => {
      const made = cases.init();
      cases.puts(made, files);
      cases.commit(made);
      cases.git(made, "repack", "-adfq", "--window=0");
      age(made, files);
      return made;
    });
    expect(await expectSearch(dir, "needle", { binary: false })).toEqual(["large", "small"]);
    expect(await expectSearch(dir, "needle", { binary: false, index: true })).toEqual([]);
  });

  it("reads blobs of every size whole, a binary one by its start", async () => {
    const long = "text line\n".repeat(20_000);
    const dir = cases.kept(() =>
      aged({ long: `${long}needle`, bin: `\0${long}needle`, late: `${"x".repeat(9000)}\0needle` }),
    );
    expect(await expectSearch(dir, "needle")).toEqual(["bin", "late", "long"]);
    expect(await expectSearch(dir, "needle", { binary: false })).toEqual(["late", "long"]);
    expect(await expectSearch(dir, "needle", { binary: false, index: true })).toEqual(["late", "long"]);
  });

  it("searches the blob of a file whose stat is the index's, without opening it", async () => {
    const dir = aged({ same: "needle one", moved: "needle two" });
    cases.git(dir, "config", "core.trustCtime", "false");
    writeFileSync(`${dir}/same`, "nothing at"); // as long, in place
    writeFileSync(`${dir}/moved`, "nothing at");
    utimesSync(`${dir}/same`, 1_600_000_000, 1_600_000_000);
    using repository = cases.repository(dir);
    expect(namesIn(await repository.search("needle"))).toEqual(["same"]);
    expect(namesIn(await repository.search("needle", { untracked: true }))).toEqual(["same"]);
    utimesSync(`${dir}/.git/index`, 1_600_000_000, 1_600_000_000); // as old as the file: it may have changed since
    expect(namesIn(await repository.search("needle"))).toEqual([]);
  });

  it("reads the file of a blob no pack has, whichever comes first", async () => {
    const files = { loose: "needle a", packed: "needle b" };
    const dir = cases.looseRepo(files);
    cases.gitIn(dir, `${cases.git(dir, "rev-parse", ":packed")}\n`, "pack-objects", "-q", ".git/objects/pack/pack");
    cases.git(dir, "config", "core.trustCtime", "false");
    age(dir, files);
    for (const name of Object.keys(files)) {
      writeFileSync(`${dir}/${name}`, "nothing!"); // as long, in place
      utimesSync(`${dir}/${name}`, 1_600_000_000, 1_600_000_000);
    }
    using repository = cases.repository(dir);
    expect(namesIn(await repository.search("needle"))).toEqual(["packed"]);
    expect(namesIn(await repository.search("needle", { index: true }))).toEqual(["loose", "packed"]);
  });

  it("reads from the disk a file git converts", async () => {
    const files = { "a.crlf": "one\r\nend\r\n", "b.rot": "abc needle", "c.id": "$Id$ needle", "d.txt": "one\n" };
    const dir = cases.kept(() => {
      const made = cases.repo({ ".gitattributes": "*.crlf text eol=crlf\n*.rot filter=rot\n*.id ident\n" });
      cases.git(made, "config", "filter.rot.clean", "tr a-y b-z");
      cases.puts(made, files);
      cases.commit(made);
      rmSync(`${made}/c.id`);
      cases.git(made, "checkout", "--", "c.id");
      age(made, files);
      return made;
    });
    expect(await expectSearch(dir, "\r")).toEqual(["a.crlf"]);
    expect(await expectSearch(dir, "\r", { index: true })).toEqual([]);
    expect(await expectSearch(dir, "abc")).toEqual(["b.rot"]);
    expect(await expectSearch(dir, "bcd", { index: true })).toEqual(["b.rot"]);
    expect(await expectSearch(dir, "$Id: ")).toEqual(["c.id"]);
  });

  it("follows what the index marks, and names a tracked file an ignore rule matches", async () => {
    const files = {
      added: "",
      assumed: "needle",
      gone: "needle",
      ignored: "needle",
      skipped: "needle",
      tracked: "needle",
    };
    const dir = cases.kept(() => {
      const made = aged(files);
      cases.git(made, "update-index", "--assume-unchanged", "assumed");
      cases.git(made, "update-index", "--skip-worktree", "skipped");
      cases.git(made, "rm", "-q", "--cached", "added");
      cases.puts(made, { added: "needle", assumed: "changed", ".gitignore": "ignored\n", new: "needle changed" });
      cases.git(made, "add", "-N", "added");
      rmSync(`${made}/gone`);
      return made;
    });
    expect(await expectSearch(dir, "needle")).toEqual(["added", "assumed", "ignored", "tracked"]);
    expect(await expectSearch(dir, "changed")).toEqual([]);
    expect(await expectSearch(dir, "needle", { index: true })).toEqual([
      "assumed",
      "gone",
      "ignored",
      "skipped",
      "tracked",
    ]);
    // git walks the disk there: it leaves out the ignored one, and takes the marked ones as they are
    using repository = cases.repository(dir);
    const needles = await repository.search("needle", { untracked: true });
    expect(namesIn(needles)).toEqual(["added", "assumed", "ignored", "new", "tracked"]);
    expect(namesIn(await repository.search("changed", { untracked: true }))).toEqual(["new"]);
  });

  it("searches an unmerged file once, on the disk alone", async () => {
    const dir = cases.kept(() => {
      const made = cases.repo({ f: "base" });
      const id = cases.blob(made, "needle");
      const stages = [1, 2, 3].map((stage) => `100644 ${id} ${stage}\tf\0`).join("");
      cases.gitIn(made, `0 ${"0".repeat(id.length)}\tf\0${stages}`, "update-index", "-z", "--index-info");
      return made;
    });
    expect(await expectSearch(dir, "base")).toEqual(["f"]);
    expect(await expectSearch(dir, "needle")).toEqual([]);
    expect(await expectSearch(dir, "needle", { index: true })).toEqual([]);
    expect(await expectSearch(dir, "base", { untracked: true })).toEqual(["f"]);
  });

  it.skipIf(isWindows)("passes over a link, a folder in a file's place and a file it may not read", async () => {
    const dir = aged({ closed: "needle", folder: "needle", link: "needle", real: "needle" });
    symlinkSync("real", `${dir}/tracked-link`);
    cases.git(dir, "add", "tracked-link");
    symlinkSync("real", `${dir}/new-link`);
    rmSync(`${dir}/folder`);
    mkdirSync(`${dir}/folder`);
    rmSync(`${dir}/link`);
    symlinkSync("real", `${dir}/link`);
    writeFileSync(`${dir}/closed`, "another needle");
    chmodSync(`${dir}/closed`, 0o000);
    const names = isRoot ? ["closed", "real"] : ["real"];
    expect(await expectSearch(dir, "needle")).toEqual(names);
    expect(await expectSearch(dir, "needle", { untracked: true })).toEqual(names);
    expect(await expectSearch(dir, "real", { index: true })).toEqual([]);
  });

  it.skipIf(isWindows)(
    "searches a file behind a folder that is now a link by its path, but beside the untracked files",
    async () => {
      const files = {
        "a/b/changed": "none",
        "a/b/gone": "needle",
        "a/b/leaf": "needle",
        "a/f": "needle",
        top: "needle",
      };
      const dir = aged({ ...files, ".gitignore": "ignored\n" });
      renameSync(`${dir}/a`, `${dir}/moved`);
      symlinkSync("moved", `${dir}/a`);
      writeFileSync(`${dir}/moved/b/changed`, "a needle now");
      rmSync(`${dir}/moved/b/gone`);
      rmSync(`${dir}/moved/b/leaf`);
      symlinkSync("../f", `${dir}/moved/b/leaf`);
      for (const binary of [true, false]) {
        expect(await expectSearch(dir, "needle", { binary })).toEqual(["a/b/changed", "a/f", "top"]);
        expect(await expectSearch(dir, "needle", { binary, untracked: true })).toEqual([
          "moved/b/changed",
          "moved/f",
          "top",
        ]);
      }
    },
  );

  it("takes for binary what the diff attribute says", async () => {
    const dir = cases.kept(() => {
      const made = aged({
        ".gitattributes": "*.no -diff\n*.yes diff\n*.b diff=b\n*.t diff=t\n*.m binary\n",
        "f.b": "needle",
        "f.m": "needle",
        "f.no": "needle",
        "f.t": "\0needle",
        "f.yes": "\0needle",
        "g.yes": "\0other",
        plain: "\0needle",
      });
      cases.git(made, "config", "diff.b.binary", "true");
      cases.git(made, "config", "diff.t.binary", "false");
      return made;
    });
    expect(await expectSearch(dir, "needle", { binary: false })).toEqual(["f.t", "f.yes"]);
    expect(await expectSearch(dir, "needle", { binary: false, index: true })).toEqual(["f.t", "f.yes"]);
    expect(await expectSearch(dir, "needle")).toHaveLength(6);
  });

  it("asks what folders and pathspecs name, of the untracked files too", async () => {
    const dir = cases.kept(() => {
      const made = aged({ "a/f.ts": "needle", "a/g.md": "needle", "b/f.ts": "needle", "f.ts": "needle" });
      cases.puts(made, { "a/new.md": "needle", "a/new.ts": "needle", "c/new.ts": "needle" });
      return made;
    });
    expect(await expectSearch(dir, "needle", { pathspecs: ["*.ts", ":!b"] })).toEqual(["a/f.ts", "f.ts"]);
    expect(await expectSearch(dir, "needle", { pathspecs: [":(glob)*/*.ts"], untracked: true })).toEqual([
      "a/f.ts",
      "a/new.ts",
      "b/f.ts",
      "c/new.ts",
    ]);
    using repository = cases.repository(dir);
    expect(namesIn(await repository.search("needle", { folders: ["a"], untracked: true }))).toEqual([
      "a/f.ts",
      "a/g.md",
      "a/new.md",
      "a/new.ts",
    ]);
    expect(namesIn(await repository.search("needle", { folders: [] }))).toEqual([]);
    expect(await repository.search("needle", { folders: [".."] })).toBeNull();
  });

  it("takes pathspecs by the attributes on the disk, then the index's but for a commit", async () => {
    const dir = aged({
      ".gitattributes": "*.ts doc kind=x\n*.md -doc\n",
      "a.ts": "needle",
      "b.md": "needle",
      c: "needle",
      "in/d.ts": "needle",
    });
    cases.puts(dir, { new: "needle", "new.ts": "needle" });
    using repository = cases.repository(dir);
    const doc = { pathspecs: [":(attr:doc)"] };
    const commit = { ...doc, revision: "HEAD" };
    expect(await expectSearch(dir, "needle", doc)).toEqual(["a.ts", "in/d.ts"]);
    // git grep takes each folder, a tracked one too, for an untracked one, and asks the folder's own attributes
    expect(gitSays(dir, ["needle"], { ...doc, untracked: true })).toEqual(["a.ts", "new.ts"]);
    expect.soft(await repository.search("needle", { ...doc, untracked: true })).toBeNull();
    expect(await expectSearch(dir, "needle", { pathspecs: ["*", ":(exclude,attr:kind=x)"] })).toEqual(["b.md", "c"]);
    expect(await expectSearch(dir, "needle", commit)).toEqual(["a.ts", "in/d.ts"]);
    writeFileSync(`${dir}/.gitattributes`, "c doc\n");
    for (const options of [doc, { ...doc, index: true }, commit]) {
      expect(await expectSearch(dir, "needle", options)).toEqual(["c"]);
    }
    rmSync(`${dir}/.gitattributes`);
    expect(await expectSearch(dir, "needle", doc)).toEqual(["a.ts", "in/d.ts"]);
    expect(await expectSearch(dir, "needle", { ...doc, index: true })).toEqual(["a.ts", "in/d.ts"]);
    expect.soft(repository.searchLinesSync("needle", { ...doc, untracked: true })).toBeNull(); // git: none
    expect(await expectSearch(dir, "needle", commit)).toEqual([]);
    cases.puts(dir, { ".gitattributes": "a.ts doc\n", "../elsewhere/f": "" });
    const root = `${dir}/../elsewhere`;
    using outside = cases.repository(root, { ...cases.env, GIT_DIR: `${dir}/.git`, GIT_WORK_TREE: dir });
    expect(namesIn(outside.searchSync("needle", doc))).toEqual(["a.ts"]);
    expect(outside.searchSync("needle", commit)).toBeNull(); // git reads no attribute of the work tree there
    using refused = cases.repository(dir, { ...cases.env, GIT_ATTR_SOURCE: "gone" });
    expect(refused.searchSync("needle", doc)).toBeNull();
  });

  it("searches a commit where there is no work tree: in a bare repository, and from inside a git directory", async () => {
    const { bare, own } = cases.kept(() => {
      const dir = aged({ ".gitattributes": "*.no -diff\n", "a.no": "needle", b: "\0needle", "in/c.ts": "x\nneedle\n" });
      const bare = `${dir}.git`;
      cases.git(dir, "clone", "-q", "--bare", ".", bare);
      cases.puts(bare, { "info/attributes": "b diff\n*.ts doc\n" });
      cases.puts(`${dir}/.git`, { "info/attributes": "b diff\n*.ts doc\n" });
      return { bare, own: `${dir}/.git` };
    });
    for (const dir of [bare, own]) {
      expect(await expectSearch(dir, "needle", { revision: "HEAD" })).toEqual(["a.no", "b", "in/c.ts"]);
      expect(await expectLines(dir, "needle", { revision: "main" })).toEqual([
        "a.no|1|needle",
        "b|1||needle",
        "in/c.ts|2|needle",
      ]);
      for (const pathspecs of [["*.ts"], [":(attr:doc)"]]) {
        expect(await expectSearch(dir, "needle", { revision: "HEAD", pathspecs })).toEqual(["in/c.ts"]);
      }
      expect(await expectSearch(dir, "needle")).toBeNull();
    }
  });

  describe("in any case of a text past ASCII", () => {
    const UTF8 = isMac ? "en_US.UTF-8" : "C.UTF-8";
    const LATIN = Array.from({ length: 96 }, (_, i) => String.fromCodePoint(0xa0 + i));
    const ELSEWHERE = ["\u{b5}", "\u{c5}", "\u{df}", "\u{e5}", "\u{ff}"]; // one of its cases is in another block
    const made = () =>
      cases.shared("letters", () => {
        const dir = cases.repo({ latin: LATIN.map((letter) => `${letter}\n`).join("") });
        writeFileSync(
          `${dir}/words`,
          Buffer.from(
            "caf\xc3\xa9\nCAF\xc3\x89\nx\xc3\x89x\n\xff\xc3\x89\n\xc3\n\xce\xa3\n\xc3\xa9[\n\xc3\x89{\n",
            "latin1",
          ),
        );
        cases.git(dir, "add", "words");
        return dir;
      });
    const asked = (locale: string | undefined) =>
      cases.repository(made(), { ...cases.env, LC_ALL: locale, LC_CTYPE: undefined, LANG: undefined });

    it.runIf(isMac || isGlibc).each([UTF8, "C"])("gives git's lines in the locale %s", async (locale) => {
      using repository = asked(locale);
      for (const words of [false, true]) {
        // The helper has git's own LC_ALL be C: an alias of the shell sets another
        const alias = `alias.spoken=!LC_ALL=${locale} git grep -n -z -I -F -i ${words ? "-w" : ""}`;
        for (const text of [
          "\u{e9}",
          "Caf\u{c9}",
          "\u{c9}",
          "\u{d7}",
          "\u{f7}",
          "\u{ab}",
          "\u{de}",
          "f\u{e9}",
          "\u{e9}[",
        ]) {
          const said = cases.askSync(made(), ["-c", alias, "spoken", "-e", text]);
          expect(said.code).toBeLessThan(2);
          expectRows(await repository.searchLines(text, { ignoreCase: true, words }), said.out, `${text} ${words}`);
        }
      }
      const found = await repository.searchLineRecords(["caf\u{e9}"], { ignoreCase: true });
      expect(found?.map(({ line }) => line)).toEqual(locale === "C" ? [1] : [1, 2]);
    });

    it.runIf(isMac || isGlibc)("folds each letter of Latin-1 whose cases are both there, and no other sign", () => {
      using repository = asked(UTF8);
      using inC = asked("C");
      for (const letter of LATIN) {
        const lines = (one: GitRepository) =>
          one.searchLineRecordsSync(letter, { ignoreCase: true, pathspecs: ["latin"] })?.map(({ text }) => text) ??
          null;
        const same = LATIN.filter((other) => other.toLowerCase() === letter.toLowerCase());
        expect([letter, lines(repository)]).toEqual([letter, ELSEWHERE.includes(letter) ? null : same]);
        expect([letter, lines(inC)]).toEqual([letter, [letter]]);
      }
      expect(repository.searchSync("\u{3c3}", { ignoreCase: true })).toBeNull();
      expect(repository.searchSync(["x", "\u{3c3}"], { ignoreCase: true })).toBeNull();
      expect(namesIn(repository.searchSync("\u{3a3}"))).toEqual(["words"]);
    });

    it("answers where no locale there is is named as git's C has it with glibc alone", () => {
      for (const locale of [undefined, "no_SUCH"]) {
        using repository = asked(locale);
        const lines = repository.searchLineRecordsSync("caf\u{e9}", { ignoreCase: true });
        expect(lines).toEqual(isGlibc ? [{ path: "words", line: 1, text: "caf\u{e9}" }] : null);
      }
    });
  });

  it("gives as records the lines git prints, a name with a line end whole", async () => {
    const odd = isWindows ? "new line" : "new\nline\n";
    const dir = cases.kept(() =>
      cases.repo({
        ".gitattributes": "*.yes diff\n",
        "in/f": "one\nneedle \u{e9}\r\n\nneedle needle",
        [odd]: "needle\nneedle\n",
        "w.yes": "a\0needle\0b\n",
      }),
    );
    await expectLines(dir, "needle");
    using repository = cases.repository(dir);
    const records = [
      { path: "in/f", line: 2, text: "needle \u{e9}\r" },
      { path: "in/f", line: 4, text: "needle needle" },
      { path: odd, line: 1, text: "needle" },
      { path: odd, line: 2, text: "needle" },
      { path: "w.yes", line: 1, text: "a\0needle\0b" },
    ];
    expect(await repository.searchLineRecords("needle")).toEqual(records);
    expect(repository.searchLineRecordsSync("needle")).toEqual(records);
    expect(repository.searchLineRecordsSync("needle", { pathspecs: ["w.yes"] })).toEqual(records.slice(4));
    expect(await repository.searchLineRecords("none")).toEqual([]);
    const reason = new Error("enough");
    await expect(repository.searchLineRecords("needle", { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });

  it("answers in a sparse index, of the folders on disk or of all", async () => {
    const dir = cases.kept(() => {
      const made = aged({ "in/f": "needle", "out/deep/f": "needle", top: "needle" });
      cases.git(made, "sparse-checkout", "set", "--cone", "--sparse-index", "in");
      return made;
    });
    expect(await expectSearch(dir, "needle")).toEqual(["in/f", "top"]);
    expect(await expectSearch(dir, "needle", { index: true })).toEqual(["in/f", "out/deep/f", "top"]);
  });

  it("has no answer where git searches a submodule too", async () => {
    /** With a submodule `sub` of no files on disk. */
    const linked = (): string => {
      const made = aged({ f: "needle", "g/f": "needle" });
      const id = cases.git(made, "rev-parse", "HEAD");
      cases.gitIn(made, `160000 ${id}\tsub\0`, "update-index", "-z", "--index-info");
      mkdirSync(`${made}/sub`);
      return made;
    };
    const dir = cases.kept(linked);
    expect(await expectSearch(dir, "needle")).toEqual(["f", "g/f"]);
    expect(await expectSearch(dir, "needle", { untracked: true })).toEqual(["f", "g/f"]);
    using recursing = cases.repository(dir, {
      ...cases.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "submodule.recurse",
      GIT_CONFIG_VALUE_0: "true",
    });
    expect(await recursing.search("needle")).toBeNull();
    expect(namesIn(await recursing.search("needle", { folders: ["g"] }))).toEqual(["g/f"]);
    const out = cases.kept(() => {
      const made = linked();
      cases.git(made, "init", "-q", "sub");
      cases.puts(made, { "sub/new": "needle" });
      return made;
    });
    expect(await expectSearch(out, "needle", { untracked: true })).toEqual(["f", "g/f"]);
  });

  it("has no answer where only git can tell, or git refuses", async () => {
    const dir = aged({ f: "needle \u{e9}" });
    using repository = cases.repository(dir);
    expect(gitSays(dir, ["needle"], { index: true, untracked: true })).toBeNull();
    expect(await repository.search("needle", { index: true, untracked: true })).toBeNull();
    cases.git(dir, "config", "status.showUntrackedFiles", "maybe"); // git grep does not read it
    expect(await expectSearch(dir, "needle", { untracked: true })).toEqual(["f"]);
    cases.git(dir, "config", "diff.autoRefreshIndex", "maybe"); // nor what git diff alone reads
    writeFileSync(`${dir}/.git/config`, "[diff]\n\torderFile\n", { flag: "a" });
    for (const index of [false, true]) {
      expect(await expectSearch(dir, "needle", { binary: false, index })).toEqual(["f"]);
    }
    cases.git(dir, "config", "core.autocrlf", "maybe");
    expect(await expectSearch(dir, "needle")).toBeNull();
    cases.git(dir, "config", "--unset", "core.autocrlf");
    cases.git(dir, "config", "core.trustctime", "maybe");
    expect(await expectSearch(dir, "needle")).toBeNull();
    cases.git(dir, "config", "--unset", "core.trustctime");
    cases.git(dir, "config", "core.bare", "true");
    expect(gitSays(dir, ["needle"], {})).toBeNull();
    using bare = cases.repository(dir);
    expect(await bare.search("needle")).toBeNull();
    expect(await bare.search("needle", { index: true })).toBeNull();
    expect(await expectSearch(dir, "needle", { revision: "HEAD" })).toEqual(["f"]);
  });

  it("throws where an object the index names is gone or no blob, but in a partial clone, which may fetch it", async () => {
    const dir = cases.looseRepo({ empty: "", f: "needle", gone: "needle too" });
    const lose = (id: string) => rmSync(`${dir}/.git/objects/${id.slice(0, 2)}/${id.slice(2)}`);
    const empty = cases.git(dir, "rev-parse", ":empty");
    lose(empty); // its id gives its content: git grep names nothing in it either, though it says it cannot read it
    const commit = cases.git(dir, "rev-parse", "HEAD");
    const object = cases.git(dir, "rev-parse", ":gone");
    lose(object);
    using repository = cases.repository(dir);
    expect(namesIn(await repository.search("needle"))).toEqual(["f", "gone"]);
    expect(await expectSearch(dir, "needle", { index: true, folders: ["empty", "f"] })).toEqual(["f"]);
    const lost = expect.objectContaining({ code: "EDAMAGED", object });
    await expect(repository.search("needle", { index: true })).rejects.toThrow(lost);
    expect(() => repository.searchSync("needle", { index: true })).toThrow(lost);
    await expect(repository.search("needle", { index: true, binary: false })).rejects.toThrow(lost);
    cases.git(dir, "update-index", "--cacheinfo", `100644,${commit},gone`);
    await expect(repository.search("needle", { index: true })).rejects.toThrow(
      expect.objectContaining({ code: "EDAMAGED", object: commit }),
    );
    cases.git(dir, "update-index", "--cacheinfo", `100644,${object},gone`);
    cases.git(dir, "config", "remote.origin.promisor", "true");
    expect(await repository.search("needle", { index: true })).toBeNull();
    cases.puts(dir, { [`.git/refs/replace/${empty}`]: `${object}\n` }); // by one that is gone
    using replaced = cases.repository(dir);
    expect(await replaced.search("needle", { index: true, folders: ["empty"] })).toBeNull();
  });

  it("refuses texts of a wrong type, or none", async () => {
    using repository = cases.repository(cases.kept(() => aged({ f: "needle" })));
    // @ts-expect-error deliberate wrong type
    const wrong: string[][] = [[], undefined, 1, ["a", 1], { length: 1, 0: "a" }];
    for (const texts of wrong) {
      await expect(repository.search(texts)).rejects.toThrow(TypeError);
      expect(() => repository.searchSync(texts)).toThrow(TypeError);
    }
    await expect(repository.search("a", { folders: ["a"], pathspecs: ["a"] })).rejects.toThrow("not both");
  });

  it("stops the native search by its byte", async () => {
    const native = binding.gitRepositoryCreate(aged({ f: "needle" }), gitRepositoryEnv(cases.env), true, false);
    const ask = (stop: number) =>
      [
        ["needle"],
        false,
        false,
        false,
        false,
        true,
        undefined,
        undefined,
        new Uint8Array([stop]),
        false,
        false,
        undefined,
      ] as const;
    expect(namesIn(await binding.gitSearch(native, ...ask(0)))).toEqual(["f"]);
    expect(await binding.gitSearch(native, ...ask(1))).toBeNull();
    expect(binding.gitSearchSync(native, ...ask(1))).toBeNull();
    binding.gitRepositoryDispose(native);
  });

  it("gives each line that holds one of the texts once, with its number", async () => {
    const dir = cases.kept(() =>
      aged({
        "a/both": "foo bar foo\n\nbar\nnone\nfoo",
        b: "foo\r\nx\r\nbar\r\n",
        binary: "foo\0\n",
        blank: "\n\n",
        empty: "",
        late: `${"x\n".repeat(4500)}a\0foo\n`,
        words: "foobar\nbar_ bar\nFoo\n",
      }),
    );
    expect(await expectLines(dir, ["bar", "foo"])).toEqual([
      "a/both|1|foo bar foo",
      "a/both|3|bar",
      "a/both|5|foo",
      "b|1|foo\r",
      "b|3|bar\r",
      "late|4501|a|foo",
      "words|1|foobar",
      "words|2|bar_ bar",
    ]);
    expect(await expectLines(dir, ["foo", "bar"], { index: true, words: true, ignoreCase: true })).toEqual([
      "a/both|1|foo bar foo",
      "a/both|3|bar",
      "a/both|5|foo",
      "b|1|foo\r",
      "b|3|bar\r",
      "late|4501|a|foo",
      "words|2|bar_ bar",
      "words|3|Foo",
    ]);
    expect(await expectLines(dir, "", { pathspecs: ["a", "b", "blank", "empty"] })).toEqual([
      "a/both|1|foo bar foo",
      "a/both|2|",
      "a/both|3|bar",
      "a/both|4|none",
      "a/both|5|foo",
      "b|1|foo\r",
      "b|2|x\r",
      "b|3|bar\r",
      "blank|1|",
      "blank|2|",
    ]);
    expect(await expectLines(dir, "nowhere")).toEqual([]);
    expect(await expectLines(dir, "foo", { index: true, untracked: true })).toBeNull();
  });

  it("gives git's lines of files of every shape, for texts that meet and overlap", async () => {
    let seed = 20261223;
    const next = (below: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 16) % below;
    };
    const files = Object.fromEntries(
      Array.from({ length: 150 }, (_, i) => [
        String(1000 + i),
        Array.from({ length: next(180) }, () => "aabAB_ .\n\r\n"[next(11)]).join(""),
      ]),
    );
    const dir = cases.kept(() => {
      const made = aged(files);
      cases.puts(made, { new: "ab\naab" });
      return made;
    });
    for (const texts of [["ab"], ["a", "ab"], ["aa", "b_", "."], ["B", ""], ["ba ", "\r"], ["a\nb"]]) {
      for (const words of [false, true]) {
        for (const ignoreCase of [false, true]) {
          await expectLines(dir, texts, { words, ignoreCase, untracked: true });
          await expectSearch(dir, texts, { words, ignoreCase, untracked: true, allTexts: true });
        }
      }
    }
  });

  it("numbers the lines of a large file on the disk, one cut between two pieces or longer than one whole", async () => {
    const PIECE = 256 * 1024;
    const files: Record<string, string> = {
      long: `needle\n${"-".repeat(PIECE * 3)}needle${"-".repeat(PIECE)}\nx\nneedle\n`,
      open: `${"x\n".repeat(PIECE)}${"-".repeat(PIECE * 2)}needle`,
      nul: `${"needle\n".repeat(80_000)}\0needle\n${"needle\n".repeat(10)}`,
      zeros: `${"\0".repeat(PIECE * 2)}\nneedle\n`,
    };
    for (const back of [0, 1, 2, 5, 6, 7, 8]) {
      files[`cut${back}`] =
        `${"-\n".repeat((PIECE - 8) / 2)}${"-".repeat(8 - back)}needle\nneedle\n${"-\n".repeat(PIECE)}needle`;
    }
    const dir = cases.kept(() => {
      const made = cases.repo({ kept: "needle" });
      cases.puts(made, files);
      return made;
    });
    const lines = await expectLines(dir, "needle", { untracked: true });
    expect(lines).toHaveLength(1 + 3 + 1 + 80_011 + 7 * 3);
    expect(lines?.at(-1)?.slice(0, 7)).toBe("open|26");
    await expectLines(dir, ["needle", "x"], { untracked: true, words: true });
  });

  it("takes with `allTexts` the files that hold each text on some line, and gives every line that holds one", async () => {
    const PIECE = 256 * 1024;
    const dir = cases.kept(() => {
      const made = aged({
        apart: "one\nx\ntwo\none\n",
        binary: "one\0two",
        first: "one\none\n",
        second: "two",
        together: "two one",
        within: "ones\nTwo\n",
      });
      cases.puts(made, {
        far: `one\n${"-\n".repeat(PIECE)}two`,
        farther: `two\n${"-\n".repeat(PIECE)}one\n${"-\n".repeat(PIECE)}`,
        lacks: `one\n${"-\n".repeat(PIECE)}one`,
        opens: `one\n${"-\n".repeat((PIECE - 8) / 2)}two ${"-".repeat(50)}\nend\n`, // its line cut between two pieces
      });
      return made;
    });
    const all = { allTexts: true, untracked: true };
    expect(await expectSearch(dir, ["one", "two"], all)).toEqual([
      "apart",
      "binary",
      "far",
      "farther",
      "opens",
      "together",
    ]);
    expect(await expectSearch(dir, "one\ntwo", { allTexts: true, index: true })).toEqual([
      "apart",
      "binary",
      "together",
    ]);
    expect(await expectSearch(dir, ["ONE", "two"], { ...all, ignoreCase: true, binary: false })).toEqual([
      "apart",
      "far",
      "farther",
      "opens",
      "together",
      "within",
    ]);
    expect(await expectSearch(dir, ["one", "one"], { allTexts: true })).toHaveLength(5);
    expect(await expectSearch(dir, ["one", "zz"], all)).toEqual([]);
    for (const words of [false, true]) {
      expect(await expectLines(dir, ["one", "two"], { ...all, words })).toEqual([
        "apart|1|one",
        "apart|3|two",
        "apart|4|one",
        "far|1|one",
        "far|262146|two",
        "farther|1|two",
        "farther|262146|one",
        "opens|1|one",
        `opens|131070|two ${"-".repeat(50)}`,
        "together|1|two one",
      ]);
    }
  });

  it.each(BOTH_FORMATS)(
    "searches what a commit has in %s, whatever the index and the disk have since",
    async (_, init) => {
      const dir = cases.kept(() => {
        const made = aged(
          {
            "app/[id]/a.ts": "needle",
            "app/[id]/b.md": "needle",
            "app/x.ts": "needle",
            bin: "\0needle",
            changed: "x\na needle b\nneedles\n",
            "f.no": "needle",
            gone: "needle",
            two: "needle\nthread\n",
          },
          ...init,
        );
        const id = cases.git(made, "rev-parse", "HEAD");
        const link = cases.blob(made, "needle");
        cases.gitIn(made, `160000 ${id}\tsub\x00120000 ${link}\tlink\0`, "update-index", "-z", "--index-info");
        cases.git(made, "commit", "-q", "-m", "links");
        cases.git(made, "tag", "-a", "-m", "tag", "v1");
        cases.puts(made, { changed: "later needle", later: "needle" });
        cases.git(made, "add", "changed", "later");
        cases.git(made, "commit", "-q", "-m", "later");
        cases.git(made, "rm", "-q", "-f", "gone");
        cases.puts(made, { ".gitattributes": "*.no -diff\n", changed: "none", new: "needle", staged: "needle" });
        cases.git(made, "add", "staged");
        return made;
      });
      const first = ["app/[id]/a.ts", "app/[id]/b.md", "app/x.ts", "bin", "changed", "f.no", "gone", "two"];
      for (const revision of ["HEAD~1", "v1", cases.git(dir, "rev-parse", "HEAD~1")]) {
        expect(await expectSearch(dir, "needle", { revision })).toEqual(first);
      }
      expect(await expectSearch(dir, "needle", { revision: "HEAD" })).toEqual([...first.slice(0, 7), "later", "two"]);
      const names = await expectSearch(dir, "needle", { revision: "HEAD~1", binary: false });
      expect(names).toEqual(first.filter((name) => name !== "bin" && name !== "f.no"));
      expect(await expectSearch(dir, ["needle", "thread"], { revision: "HEAD", allTexts: true })).toEqual(["two"]);
      expect(await expectLines(dir, "needle", { revision: "v1", words: true, pathspecs: ["changed"] })).toEqual([
        "changed|2|a needle b",
      ]);
      for (const pathspecs of [
        ["app/[id]/*.ts"],
        ["*.ts", ":!app/x.ts"],
        ["app/"],
        [":(glob)*/*.ts"],
        ["gone", "sub"],
      ]) {
        await expectSearch(dir, "needle", { revision: "HEAD~1", pathspecs });
      }
      using repository = cases.repository(dir);
      const own = { revision: "HEAD~1", folders: ["app/[id]", "gone"] };
      expect(namesIn(await repository.search("needle", own))).toEqual(["app/[id]/a.ts", "app/[id]/b.md", "gone"]);
    },
  );

  it("judges a commit's files by the attributes on the disk alone, and reads no index for it", async () => {
    const attributes = "*.no -diff\n*.yes diff\n";
    const dir = aged({ ".gitattributes": attributes, "a.no": "needle", "b.yes": "\0needle", "in/f": "needle" });
    const own = { revision: "HEAD", binary: false };
    expect(await expectSearch(dir, "needle", own)).toEqual(["b.yes", "in/f"]);
    using below = cases.repository(`${dir}/in`);
    expect(namesIn(await below.search("needle", own))).toEqual(["b.yes", "in/f"]);
    rmSync(`${dir}/.gitattributes`);
    expect(await expectSearch(dir, "needle", own)).toEqual(["a.no", "in/f"]);
    expect(await expectSearch(dir, "needle", { binary: false })).toEqual(["b.yes", "in/f"]); // by the index's copy
    writeFileSync(`${dir}/.git/index`, "damaged");
    expect(await expectSearch(dir, "needle", own)).toEqual(["a.no", "in/f"]);
    expect(await expectSearch(dir, "needle", { revision: "HEAD" })).toEqual(["a.no", "b.yes", "in/f"]);
    using repository = cases.repository(dir);
    await expect(repository.search("needle")).rejects.toThrow(expect.objectContaining({ code: "EDAMAGED" }));
  });

  it("has no answer for a revision that is no commit's, nor beside the index or the untracked files", async () => {
    const dir = cases.kept(() => aged({ f: "needle" }));
    for (const revision of ["nope", "", "0".repeat(40)]) {
      expect(await expectSearch(dir, "needle", { revision }), revision).toBeNull();
    }
    expect(await expectSearch(dir, "needle", { revision: "HEAD", index: true })).toBeNull();
    expect(await expectSearch(dir, "needle", { revision: "HEAD", untracked: true })).toBeNull();
    using repository = cases.repository(dir);
    for (const revision of ["HEAD^{tree}", "HEAD:f"]) {
      expect(await repository.search("needle", { revision }), revision).toBeNull(); // git's answer has other attributes
    }
    using unborn = cases.repository(cases.kept(() => cases.init()));
    expect(await unborn.search("needle", { revision: "HEAD" })).toBeNull();
    for (const revision of [5, null, ["HEAD"]]) {
      // @ts-expect-error deliberate wrong type
      const wrong: string = revision;
      await expect(repository.search("needle", { revision: wrong })).rejects.toThrow(TypeError);
      expect(() => repository.searchLinesSync("needle", { revision: wrong })).toThrow(TypeError);
    }
  });

  it("throws where a blob or a tree of the commit is gone, whatever the disk has", async () => {
    const dir = cases.looseRepo({ "in/f": "needle", top: "needle" });
    using repository = cases.repository(dir);
    const ids = ["HEAD:in/f", "HEAD:in"].map((name) => cases.git(dir, "rev-parse", name));
    for (const object of ids) {
      rmSync(`${dir}/.git/objects/${object.slice(0, 2)}/${object.slice(2)}`);
      const lost = expect.objectContaining({ code: "EDAMAGED", object });
      await expect(repository.search("needle", { revision: "HEAD" })).rejects.toThrow(lost);
      expect(() => repository.searchLinesSync("needle", { revision: "HEAD" })).toThrow(lost);
    }
    expect(namesIn(await repository.search("needle"))).toEqual(["in/f", "top"]);
  });

  it("rejects with its signal's reason, aborted before or meanwhile", async () => {
    using repository = cases.repository(cases.kept(() => aged(TEXTS)));
    const reason = new Error("enough");
    await expect(repository.search("foo", { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(() => repository.searchSync("foo", { signal: AbortSignal.abort(reason) })).toThrow(reason);
    const controller = new AbortController();
    const search = repository.search("foo", { signal: controller.signal });
    controller.abort(reason);
    await expect(search).rejects.toBe(reason);
    expect(namesIn(await repository.search("one", { signal: new AbortController().signal }))).toEqual(["crlf"]);
    await expect(repository.searchLines("foo", { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(() => repository.searchLinesSync("foo", { signal: AbortSignal.abort(reason) })).toThrow(reason);
  });
});
