import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { relative } from "node:path";

import { GitRepository } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { BOTH_FORMATS, GitCases } from "./_git-cases";

const isWindows = process.platform === "win32";

const cases = new GitCases("git-cases-blob-ids");

afterAll(() => cases.clean());

const CRLF = "a\r\nb\r\n";
const LF = "a\nb\n";

// What a file is converted by, line ends, encodings and idents, git-cases-conversion asks of blobIds() too
describe("GitRepository.blobIds", () => {
  it.each(BOTH_FORMATS)("gives what git hash-object prints, in the paths' order, in %s", async (_name, init) => {
    const root = cases.init(...init);
    cases.puts(root, {
      ".gitattributes": "*.txt text\n*.id ident\n",
      "a b/é.txt": CRLF,
      raw: CRLF,
      empty: "",
      "empty.txt": "",
      "x.id": `$${"Id"}: 1 $\n`,
      "one-read": "x".repeat(65_536),
      "two-reads": "x".repeat(65_537),
      large: Buffer.alloc(3_000_000, "0123456\r\n"),
      "large.txt": Buffer.alloc(3_000_000, "0123456\r\n"),
    });
    const objects = () => readdirSync(`${root}/.git/objects`, { recursive: true }).length;
    const before = objects();
    const names = [
      "raw",
      "a b/é.txt",
      "raw",
      "empty",
      "empty.txt",
      "x.id",
      "one-read",
      "two-reads",
      "large",
      "large.txt",
    ];
    const ids = await cases.expectBlobIds(root, names);
    expect(objects()).toBe(before);
    const long = "0123456\r\n".repeat(333_334).slice(0, 3_000_000);
    const texts = [CRLF, LF, CRLF, "", "", `$${"Id"}$\n`, "x".repeat(65_536), "x".repeat(65_537), long];
    expect(ids).toEqual([...texts, long.replaceAll("\r\n", "\n")].map((text) => cases.blob(root, text)));
    expect(await cases.repository(root).blobIds([])).toEqual([]);
  });

  it("gives null for a path git fails at, and the others' ids beside it", async () => {
    const root = cases.keptRepo({ a: "a\n", "d/f": "f\n" }, (root) => {
      cases.git(root, "init", "-q", "sub");
      cases.puts(root, { "sub/f": "f\n" });
    });
    const names = ["a", "d", "gone", "sub", "d/gone", "a/x", "gone/x", "a/", "d/f", "."];
    const ids = await cases.expectBlobIds(root, names);
    expect(ids.map((id) => id !== null)).toEqual(names.map((name) => name === "a" || name === "d/f"));
  });

  it.skipIf(isWindows || process.getuid?.() === 0)("gives null for a file it may not read", async () => {
    const root = cases.keptRepo({ a: "a\n", b: "b\n" }, (root) => chmodSync(`${root}/a`, 0));
    expect(await cases.expectBlobIds(root, ["a", "b"])).toEqual([null, expect.any(String)]);
  });

  it.skipIf(isWindows)("gives a link the id of the file it leads to, converted by the link's own name", async () => {
    const root = cases.init();
    cases.puts(root, {
      ".gitattributes": "*.txt text\n",
      "d/.gitattributes": "f text\n",
      "d/f": CRLF,
      "d/raw": CRLF,
      "f.txt": CRLF,
      raw: CRLF,
    });
    cases.puts(cases.dir, { "beside/raw": CRLF, "beside/long": "x\r\n".repeat(50_000) });
    for (const [name, to] of Object.entries({
      "l.txt": "raw",
      l: "f.txt",
      twice: "l.txt",
      "out.txt": "../beside/raw",
      "long.txt": "../beside/long",
      by: "d",
      gone: "nothing",
      self: "self",
    })) {
      symlinkSync(to, `${root}/${name}`);
    }
    const names = ["l.txt", "l", "twice", "out.txt", "long.txt", "by/f", "by/raw", "by", "gone", "self"];
    const ids = await cases.expectBlobIds(root, names);
    const [lf, crlf] = [cases.blob(root, LF), cases.blob(root, CRLF)];
    const long = cases.blob(root, "x\n".repeat(50_000));
    expect(ids).toEqual([lf, crlf, crlf, lf, long, lf, crlf, null, null, null]);
  });

  it("does not read the index, as git: neither for the CRLFs it holds, nor its .gitattributes, nor a damaged one", async () => {
    const root = cases.repo({ auto: CRLF, raw: CRLF, ".gitattributes": "" });
    cases.puts(root, { ".gitattributes": "auto text=auto\n" });
    expect(await cases.expectBlobIds(root, ["auto", "raw"])).toEqual([cases.blob(root, LF), cases.blob(root, CRLF)]);
    cases.puts(root, { ".gitattributes": "raw text\n" });
    cases.git(root, "add", ".gitattributes");
    unlinkSync(`${root}/.gitattributes`);
    expect(await cases.expectBlobIds(root, ["raw"])).toEqual([cases.blob(root, CRLF)]);
    writeFileSync(`${root}/.git/index`, "no index");
    expect(await cases.expectBlobIds(root, ["raw"])).toEqual([cases.blob(root, CRLF)]);
  });

  it("takes a submodule's file as the outer repository's, by the .gitattributes on its way", async () => {
    const { root, lf, crlf } = cases.kept(() => {
      const root = cases.init();
      cases.git(root, "init", "-q", "sub");
      cases.puts(root, {
        ".gitattributes": "*.txt text\n",
        "sub/.gitattributes": "f text\n",
        "sub/.git/info/attributes": "raw text\n",
        "sub/f": CRLF,
        "sub/raw": CRLF,
        "sub/a.txt": CRLF,
      });
      const [lf, crlf] = [cases.blob(root, LF), cases.blob(root, CRLF)];
      return { root, lf, crlf };
    });
    expect(await cases.expectBlobIds(root, ["sub/f", "sub/raw", "sub/a.txt"])).toEqual([lf, crlf, lf]);
  });

  it("takes a path relative to the working directory, and by a link to the top; none is outside the work tree", async () => {
    const { root, id, outside } = cases.kept(() => {
      const root = cases.repo({ "d/f": "f\n" });
      symlinkSync(root, `${root}-by`, "junction");
      symlinkSync(`${root}/d`, `${root}-in`, "junction");
      cases.puts(cases.dir, { outside: "f\n" });
      const id = cases.blob(root, "f\n");
      return { root, id, outside: `${cases.dir}/outside` };
    });
    expect(existsSync(outside)).toBe(true);
    const paths = [relative(process.cwd(), `${root}/d/f`), `${root}-by/d/f`, `${root}/d/../d/f`];
    const none = [root, `${root}-in/f`, outside, `${root}/../outside`, ""];
    expect(await cases.repository(`${root}/d`).blobIds([...none, ...paths])).toEqual([
      ...none.map(() => null),
      ...paths.map(() => id),
    ]);
  });

  it("gives null for a path that holds a NUL, not the id of the file it is cut to", async () => {
    const { root, paths, id } = cases.kept(() => {
      const root = cases.repo({ a: "a\n" });
      const paths = [`${root}/a\0b`, `${root}/a\0`, `${root}/a`, `${root}\0/a`];
      const id = cases.blob(root, "a\n");
      return { root, paths, id };
    });
    expect(await cases.repository(root).blobIds(paths)).toEqual([null, null, id, null]);
  });

  it.skipIf(isWindows)("gives null for a device a link leads to", async () => {
    const root = cases.kept(() => {
      const root = cases.init();
      symlinkSync("/dev/null", `${root}/null`);
      return root;
    });
    expect(await cases.repository(root).blobIds([`${root}/null`])).toEqual([null]);
  });

  it("converts by the attributes of the tree GIT_ATTR_SOURCE names", async () => {
    const root = cases.repo({ a: CRLF, b: CRLF, ".gitattributes": "a text\n" });
    cases.puts(root, { ".gitattributes": "b text\n" });
    const ids = await cases.expectBlobIds(root, ["a", "b"], { ...cases.env, GIT_ATTR_SOURCE: "HEAD" });
    expect(ids).toEqual([cases.blob(root, LF), cases.blob(root, CRLF)]);
  });

  it("rejects, and throws in the Sync twin, where the tree the attributes are read from is damaged", async () => {
    const { root, object } = cases.kept(() => {
      const root = cases.looseRepo({ a: CRLF, ".gitattributes": "a text\n" });
      const object = cases.git(root, "rev-parse", "HEAD:.gitattributes");
      rmSync(`${root}/.git/objects/${object.slice(0, 2)}/${object.slice(2)}`);
      return { root, object };
    });
    const repository = cases.repository(root, { ...cases.env, GIT_ATTR_SOURCE: "HEAD" });
    const damaged = expect.objectContaining({ code: "EDAMAGED", object });
    await expect(repository.blobIds([`${root}/a`])).rejects.toThrow(damaged);
    expect(() => repository.blobIdsSync([`${root}/a`])).toThrow(damaged);
  });

  it("gives null for every path of a bare repository and where there is none", async () => {
    const { bare, above } = cases.kept(() => {
      const bare = cases.init("--bare");
      cases.puts(bare, { f: "f\n" });
      cases.puts(cases.dir, { "none/f": "f\n" });
      return { bare, above: cases.dir };
    });
    const env = { ...cases.env, GIT_CEILING_DIRECTORIES: above };
    for (const root of [bare, `${above}/none`]) {
      expect(existsSync(`${root}/f`)).toBe(true);
      expect(await cases.repository(root, env).blobIds([`${root}/f`, `${root}/g`])).toEqual([null, null]);
    }
  });

  it("gives null for every file where git fails on a value of the config it rests on, and heeds no other", async () => {
    const root = cases.repo({ a: CRLF, ".gitattributes": "a text\n" });
    const config = readFileSync(`${root}/.git/config`, "utf8");
    for (const [setting, answers] of [
      ["[core]\n\tautocrlf = maybe\n", false],
      ["[core]\n\tbigFileThreshold = many\n", false],
      ['[filter "other"]\n\trequired = maybe\n', false],
      ["[core]\n\tsafecrlf = true\n", true],
      ["[core]\n\tbigFileThreshold = 1\n", true],
    ] as const) {
      writeFileSync(`${root}/.git/config`, config + setting);
      const [id] = await cases.expectBlobIds(root, ["a"]);
      expect(id !== null, setting).toBe(answers);
    }
  });

  describe.skipIf(isWindows)("under a filter", () => {
    const filtered = (filters: Readonly<Record<string, string>>) => {
      const root = cases.init();
      const names = [...new Set(Object.keys(filters).map((key) => key.split(".")[0]!))];
      cases.puts(root, {
        ".gitattributes": names.map((name) => `*.${name} filter=${name}\n`).join(""),
        ...Object.fromEntries(names.map((name) => [`d/x.${name}`, "abc\n"])),
        plain: "abc\n",
      });
      for (const [key, value] of Object.entries(filters)) {
        cases.git(root, "config", `filter.${key}`, value);
      }
      return { root, names: [...names.map((name) => `d/x.${name}`), "plain"] };
    };

    it("gives the id of what its program makes; of one that fails, the file's own, or null where it is required", async () => {
      const { root, names, made } = cases.kept(() => {
        const { root, names } = filtered({
          "up.clean": "tr a-z A-Z",
          "named.clean": "echo %f",
          "fails.clean": "false",
          "must.clean": "false",
          "must.required": "true",
          "lacks.required": "true",
          "empty.clean": "",
        });
        const own = cases.blob(root, "abc\n");
        const made = [cases.blob(root, "ABC\n"), cases.blob(root, "d/x.named\n"), own, null, null, own, own];
        return { root, names, made };
      });
      expect(await cases.expectBlobIds(root, names)).toEqual(made);
    });

    it("starts no program with `filters: false`: null for what only one tells", async () => {
      const { root, names } = filtered({ "log.clean": "touch started; cat", "empty.clean": "" });
      const repository = new GitRepository({ root, env: cases.env, filters: false });
      const paths = names.map((name) => `${root}/${name}`);
      const own = cases.blob(root, "abc\n");
      expect(await repository.blobIds(paths)).toEqual([null, own, own]);
      expect(repository.blobIdsSync(paths)).toEqual([null, own, own]);
      expect(existsSync(`${root}/started`)).toBe(false);
      expect(await cases.repository(root).blobIds(paths)).toEqual([own, own, own]);
      expect(existsSync(`${root}/started`)).toBe(true);
    });

    it("asks for the programs' environment before it reads a file, once an object, and only where one is named", async () => {
      const folders = Array.from({ length: 200 }, (_, i) => `d${i}/f`);
      const root = filtered({ "up.clean": "tr a-z A-Z" }).root;
      cases.puts(root, Object.fromEntries(folders.map((name) => [name, "abc\n"])));
      const paths = [...folders, "d/x.up"].map((name) => `${root}/${name}`);
      let asked = 0;
      const env = Object.defineProperty({ ...cases.env }, "ASKED", {
        enumerable: true,
        get: () => String(++asked),
      });
      const repository = new GitRepository({ root, env, filters: true });
      const reads = () => {
        const before = binding.gitReadsForTests();
        const ids = repository.blobIdsSync(paths);
        return { ids, count: binding.gitReadsForTests() - before };
      };
      const [first, kept] = [reads(), reads()];
      const own = cases.blob(root, "abc\n");
      expect(first.ids).toEqual([...folders.map(() => own), cases.blob(root, "ABC\n")]);
      expect(kept.ids).toEqual(first.ids);
      // Each folder's .gitattributes is asked for as its file is hashed; the count is 64 off at most
      expect(kept.count).toBeGreaterThan(folders.length - 64);
      expect(first.count - kept.count).toBeLessThan(folders.length / 2);
      expect(asked).toBe(1);
      cases.git(root, "config", "--unset", "filter.up.clean");
      const plain = new GitRepository({ root, env, filters: true });
      expect(plain.blobIdsSync(paths)).toEqual(paths.map(() => own));
      expect(asked).toBe(1);
    });

    it("reads a file again that changed meanwhile, a link's too, and gives null where it changes each time", async () => {
      const root = filtered({
        "once.clean": "cat; test -e once || { touch once; echo d >> d/x.once; }",
        "ever.clean": "cat; echo d >> d/x.ever",
      }).root;
      mkdirSync(`${root}/by`);
      symlinkSync("../d/x.once", `${root}/by/l.once`);
      const ask = (name: string) => cases.repository(root).blobIds([`${root}/${name}`, `${root}/plain`]);
      const [own, more] = [cases.blob(root, "abc\n"), cases.blob(root, "abc\nd\n")];
      expect(await ask("d/x.once")).toEqual([more, own]);
      cases.puts(root, { "d/x.once": "abc\n" });
      rmSync(`${root}/once`);
      expect(await ask("by/l.once")).toEqual([more, own]);
      expect(await ask("d/x.ever")).toEqual([null, own]);
    });
  });
});
