import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";

import type { GitSearchOptions } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { gitRepositoryEnv } from "../../packages/fast-fs-hash/src/git/git-env";
import { BOTH_FORMATS, GitCases } from "./_git-cases";
import type { Files } from "./_git-import";

const cases = new GitCases("git-search");
const isWindows = process.platform === "win32";
const isRoot = process.getuid?.() === 0;

afterAll(() => cases.clean());

const namesIn = (names: Buffer | null): string[] | null => names?.toString().split("\0").slice(0, -1) ?? null;

/** What git grep names in `dir`; null where it fails. */
function gitSays(dir: string, texts: readonly string[], options: GitSearchOptions): string[] | null {
  const { code, out } = cases.askSync(dir, [
    "grep",
    "-l",
    "-z",
    "-F",
    ...(options.index === true ? ["--cached"] : []),
    ...(options.untracked === true ? ["--untracked"] : []),
    ...(options.words === true ? ["-w"] : []),
    ...(options.ignoreCase === true ? ["-i"] : []),
    ...(options.binary === false ? ["-I"] : []),
    ...texts.flatMap((text) => ["-e", text]),
    "--",
    ...(options.pathspecs ?? []),
  ]);
  return code > 1 ? null : namesIn(out);
}

/** Expects git's answer of both methods, and gives it. */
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
    expect(await repository.search("needle", { pathspecs: [":(attr:x)"] })).toBeNull();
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
    expect(await repository.search("\u{c9}", { ignoreCase: true })).toBeNull();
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
      [["needle"], false, false, false, false, true, undefined, undefined, new Uint8Array([stop])] as const;
    expect(namesIn(await binding.gitSearch(native, ...ask(0)))).toEqual(["f"]);
    expect(await binding.gitSearch(native, ...ask(1))).toBeNull();
    expect(binding.gitSearchSync(native, ...ask(1))).toBeNull();
    binding.gitRepositoryDispose(native);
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
  });
});
