import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { GitNewIndexEntry } from "fast-fs-hash";
import { GitRepository } from "fast-fs-hash";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS } from "./_git-cases";
import { readGit, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const ROOT = tmpRoot("git-write-index");
const isWindows = process.platform === "win32";
const FILE = 0o100644;
const RUNS = 0o100755;
const LINK = 0o120000;
const MODULE = 0o160000;

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe.each(BOTH_FORMATS)("GitRepository.writeIndex in %s", (_, init) => {
  const hash = init.includes("--object-format=sha256") ? "sha256" : "sha1";
  const commitId = "1".repeat(hash === "sha256" ? 64 : 40);
  let root = "";
  let index = "";
  let repository: GitRepository;
  let made = 0;

  beforeEach(() => {
    root = join(ROOT, `${hash}-${made++}`);
    index = join(root, ".git", "index");
    mkdirSync(root, { recursive: true });
    runGit(root, ["init", "-q", ...init]);
    repository = new GitRepository({ root });
  });

  const blob = (text: string): string => repository.writeObjectsSync([{ type: "blob", data: Buffer.from(text) }])![0]!;

  /** Puts a file on disk and its blob in the repository. */
  const put = (path: string, text: string, mode = FILE): GitNewIndexEntry => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    if (mode === LINK) {
      symlinkSync(text, file);
    } else {
      writeFileSync(file, text);
      chmodSync(file, mode & 0o777);
    }
    return { path, mode, id: blob(text) };
  };

  /** A file, a program, one in folders, an empty one, a link and a submodule not checked out. */
  const everyKind = (): GitNewIndexEntry[] => {
    mkdirSync(join(root, "module"));
    return [
      put("run.sh", "#!/bin/sh\n", isWindows ? FILE : RUNS),
      put("in/deep/b.txt", "b\n"),
      put("in-a", "before in/ in git's order\n"),
      put("a.txt", "one\n"),
      put("empty", ""),
      ...(isWindows ? [] : [put("link", "a.txt", LINK)]),
      { path: "module", mode: MODULE, id: commitId },
    ];
  };

  const env = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    // A machine may name nobody
    GIT_AUTHOR_NAME: "a",
    GIT_AUTHOR_EMAIL: "a@b.c",
    GIT_COMMITTER_NAME: "a",
    GIT_COMMITTER_EMAIL: "a@b.c",
  };

  const git = (...args: string[]) => readGit(root, args, { env }).toString();

  /** What git says of the index as it is: none of these refreshes it on disk, and the first two trust it unread. */
  const said = () => ({
    files: git("diff-files", "--raw"),
    head: git("diff-index", "--raw", "HEAD"),
    status: git("status", "--porcelain=v2"),
    entries: git("ls-files", "-s", "-t"),
    stats: git("ls-files", "--debug"),
    fsck: git("fsck", "--strict", "--no-dangling"),
  });

  /** The same of the index git makes of `tree`, in place of the one there. */
  const saidOfGits = (tree: string) => {
    rmSync(index, { force: true });
    runGit(root, ["read-tree", tree]);
    readGit(root, ["update-index", "-q", "--refresh"]);
    return said();
  };

  const commit = (message: string): string => {
    const tree = git("write-tree").trim();
    runGit(root, ["update-ref", "HEAD", git("commit-tree", tree, "-m", message).trim()]);
    return tree;
  };

  it("writes from entries in any order, or a tree, the index git makes: clean at once, with each file's stat", async () => {
    const entries = everyKind();
    expect(repository.writeIndexSync(entries)).toBe(true);
    const tree = commit("one");
    const byEntries = said();
    expect(byEntries).toMatchObject({ files: "", head: "", status: "", fsck: "" });
    rmSync(index);
    expect(await repository.writeIndex(tree)).toBe(true);
    expect(said()).toEqual(byEntries);
    rmSync(index);
    expect(repository.writeIndexSync(git("rev-parse", "HEAD").trim())).toBe(true);
    expect(said()).toEqual(byEntries);
    const names = readdirSync(join(root, ".git"));
    expect(saidOfGits(tree)).toEqual(byEntries);
    expect(names).toEqual(readdirSync(join(root, ".git")));
  });

  it("tells a file changed, gone, of another kind or behind a link, and one staged alone, as git's own index", () => {
    const entries = [...everyKind(), put("gone", "gone\n"), put("folder", "a file\n"), put("away/c", "c\n")];
    repository.writeIndexSync(entries);
    commit("one");
    rmSync(index);
    writeFileSync(join(root, "a.txt"), "two\n");
    rmSync(join(root, "gone"));
    rmSync(join(root, "folder"));
    mkdirSync(join(root, "folder"));
    if (!isWindows) {
      chmodSync(join(root, "in-a"), 0o755);
      rmSync(join(root, "away"), { recursive: true });
      mkdirSync(join(root, "elsewhere"));
      writeFileSync(join(root, "elsewhere", "c"), "c\n");
      symlinkSync("elsewhere", join(root, "away"));
    }
    repository.writeIndexSync([...entries, { path: "staged", mode: FILE, id: blob("staged\n") }]);
    const ours = said();
    expect(ours.files).toMatch(/ M\ta\.txt\n(.*\n)*.* D\tgone\n/);
    expect(ours.status).toMatch(/^1 AD .* staged$/m); // diff-index passes over one staged and gone
    const gits = saidOfGits(git("write-tree").trim());
    expect({ ...ours, stats: "" }).toEqual({ ...gits, stats: "" });
  });

  it("is written anew for each commit once the caller removed it, in a GitRepository kept open", () => {
    const entries = new Map<string, GitNewIndexEntry>();
    for (const [path, text] of [
      ["a", "1\n"],
      ["b", "1\n"],
      ["a", "2\n"],
      ["in/c", "1\n"],
      ["a", "1\n"],
    ] as const) {
      entries.set(path, put(path, text));
      rmSync(index, { force: true });
      expect(repository.writeIndexSync([...entries.values()])).toBe(true);
      expect(repository.trackedSync()?.toString()).toBe([...entries.keys()].map((name) => `${name}\0`).join(""));
      expect(repository.changesSync({ untracked: "no" })?.toString()).toBe(
        git("status", "--porcelain", "-z", "--no-renames", "-uno"),
      );
      commit(path);
      expect(repository.changesSync()?.length).toBe(0);
      expect(repository.statusSync([join(root, path)])).toEqual(["clean"]);
      expect(git("diff-files") + git("diff-index", "HEAD") + git("status", "--porcelain")).toBe("");
    }
  });

  it("takes the blobs and trees of a pack, whole or a delta of another, and still no other object as a blob", () => {
    const text = Array.from({ length: 200 }, (_line, i) => `line ${i} ${i * 7919}\n`).join("");
    const datas = [text, `${text}more\n`].map((data) => ({ type: "blob" as const, data: Buffer.from(data) }));
    const ids = repository.writeObjectsSync(datas)!;
    const files = (last: string): GitNewIndexEntry[] =>
      Array.from({ length: 40 }, (_file, i) => ({ path: `in/${i + 10}`, mode: FILE, id: i === 39 ? last : ids[0]! }));
    const trees = ids.map((id) => {
      rmSync(index, { force: true });
      expect(repository.writeIndexSync(files(id))).toBe(true);
      return commit(id);
    });
    const inner = trees.map((tree) => git("rev-parse", `${tree}:in`).trim());
    runGit(root, ["update-ref", "refs/heads/first", git("commit-tree", trees[0]!, "-m", "first").trim()]);
    for (const byOffset of ["true", "false"]) {
      runGit(root, ["-c", `repack.useDeltaBaseOffset=${byOffset}`, "repack", "-adfq"]);
      const packs = join(root, ".git", "objects", "pack");
      const pack = readdirSync(packs).find((name) => name.endsWith(".idx"))!;
      const deltas =
        git("verify-pack", "-v", join(packs, pack)).match(/^\w+ (blob|tree) +\d+ \d+ \d+ \d+ \w+$/gm) ?? [];
      expect(deltas.map((line) => line.split(" ")[1]).sort()).toEqual(["blob", "tree"]);
      const packed = new GitRepository({ root });
      for (const [at, id] of ids.entries()) {
        for (const from of [files(id), trees[at]!]) {
          rmSync(index, { force: true });
          expect(packed.writeIndexSync(from)).toBe(true);
          expect(git("write-tree").trim()).toBe(trees[at]);
        }
      }
      rmSync(index);
      for (const id of [...inner, git("rev-parse", "first").trim()]) {
        expect(() => packed.writeIndexSync([{ path: "a", mode: FILE, id }])).toThrow("whose blob is not in");
      }
    }
    // Of a replaced blob, what git reads in its place tells, once the packs are listed for the entry before it
    const other = blob("replaced\n");
    for (const [id, by, taken] of [
      [other, ids[0]!, true],
      [other, ids[1]!, true],
      [ids[0]!, inner[0]!, false],
    ] as const) {
      runGit(root, ["replace", "-f", id, by]);
      const entries = [
        { path: "a", mode: FILE, id: ids[1]! },
        { path: "z", mode: FILE, id },
      ];
      const write = () => new GitRepository({ root }).writeIndexSync(entries);
      if (taken) {
        expect(write()).toBe(true);
        rmSync(index);
      } else {
        expect(write).toThrow("whose blob is not in the repository: 'z'");
      }
    }
  });

  it.each([
    { "index.version": "4", "core.sharedRepository": "0640" },
    { "feature.manyFiles": "true", "core.sharedRepository": "everybody" },
  ])("is in the version and of the mode git's is: %o", (config) => {
    for (const [key, value] of Object.entries(config)) {
      runGit(root, ["config", key, value]);
    }
    const made = () => ({
      version: readFileSync(index).readUInt32BE(4),
      mode: (statSync(index).mode & 0o777).toString(8),
      entries: git("ls-files", "-s"),
      files: git("diff-files", "--raw"),
    });
    expect(repository.writeIndexSync(everyKind())).toBe(true);
    const ours = made();
    const tree = git("write-tree").trim();
    rmSync(index);
    runGit(root, ["read-tree", tree]);
    runGit(root, ["update-index", "-q", "--refresh"]);
    expect(ours).toEqual(made());
    expect(ours.version).toBe(4);
  });

  it("never replaces an index, nor one git is writing", () => {
    const entries = [put("a", "a\n")];
    writeFileSync(`${index}.lock`, "git's");
    const exists = (path: string) =>
      expect.objectContaining({ code: "EEXIST", message: expect.stringContaining(path) });
    expect(() => repository.writeIndexSync(entries)).toThrow(exists("index.lock"));
    expect(readFileSync(`${index}.lock`, "utf8")).toBe("git's");
    expect(existsSync(index)).toBe(false);
    rmSync(`${index}.lock`);
    runGit(root, ["add", "a"]);
    const before = readFileSync(index);
    expect(() => repository.writeIndexSync([])).toThrow(exists("index'"));
    expect(readFileSync(index).equals(before)).toBe(true);
    expect(existsSync(`${index}.lock`)).toBe(false);
  });

  it("has git read a file again that may change with its time kept", () => {
    const entry = put("a", "one\n");
    const second = Math.floor(Date.now() / 1000);
    utimesSync(join(root, "a"), second, second); // as a volume of whole seconds keeps it
    repository.writeIndexSync([entry]);
    expect(statSync(index).mtimeMs).toBeLessThanOrEqual(second * 1000);
    expect(process.platform === "win32" || (statSync(index).mode & 0o111) === 0).toBe(true);
    expect(git("diff-files")).toBe("");
    writeFileSync(join(root, "a"), "two\n");
    utimesSync(join(root, "a"), second, second);
    expect(git("diff-files", "--name-only")).toBe("a\n");
  });

  it("finds a file git converts unchanged, by the attributes of the disk or of the index", () => {
    runGit(root, ["config", "core.autocrlf", "input"]);
    const lines = { ...put("lines", "a\r\nb\r\n"), id: blob("a\nb\n") };
    const kept = put("kept", "a\r\nb\r\n"); // CRLF in the index: git leaves it so
    const ident = { ...put("in/ident", "$Id: 1 $\n"), id: blob("$Id$\n") };
    const rules = put("in/.gitattributes", "ident ident\n");
    rmSync(join(root, "in/.gitattributes"));
    repository.writeIndexSync([lines, kept, ident, rules]);
    const tree = commit("one");
    const ours = said();
    expect(git("diff-files", "--name-only")).toBe("in/.gitattributes\n");
    expect(saidOfGits(tree)).toEqual(ours);
  });

  it.skipIf(isWindows)("takes the links git's index takes, one a file on disk where core.symlinks is false", () => {
    const links = [".gitignore", "in/.gitattributes", ".mailmap", "link"].map((path) => put(path, "a.txt", LINK));
    repository.writeIndexSync(links);
    const tree = commit("links");
    const ours = said();
    expect(ours.files + ours.head).toBe("");
    expect(saidOfGits(tree)).toEqual(ours);
    runGit(root, ["config", "core.symlinks", "false"]);
    rmSync(join(root, "link"));
    writeFileSync(join(root, "link"), "a.txt");
    rmSync(index);
    repository.writeIndexSync(tree);
    expect(git("diff-files", "--name-only")).toBe("");
  });

  it("refuses what git does, nothing written", async () => {
    const id = blob("a\n");
    const file = (path: string, more: Partial<GitNewIndexEntry> = {}) => ({ path, mode: FILE, id, ...more });
    const [tree] = repository.writeObjectsSync([{ type: "tree", data: Buffer.alloc(0) }])!;
    const bad: [why: string, from: string | GitNewIndexEntry[]][] = [
      ["no tree", ""],
      ["no tree", "HEAD"],
      ["no tree", id],
      ["no tree", commitId],
      ["an empty path", [file("")]],
      ["empty part", [file("/a")]],
      ["empty part", [file("a/")]],
      ["empty part", [file("a//b")]],
      ["'..'", [file("a/../b")]],
      [".git", [file("a/.GIT/b")]],
      ["a link named", [file("a/.gitmodules", { mode: LINK })]],
      ["two entries", [file("b"), file("a"), file("b", { mode: RUNS })]],
      ["has a folder: 'a/b'", [file("a/b"), file("a/b-c"), file("a/b/c/d")]],
      ["a mode", [file("a", { mode: 0o100664 })]],
      ["a mode", [file("a", { mode: 0o40000 })]],
      ["a mode", [file("a", { mode: Number.NaN })]],
      ["a mode", [file("a", { mode: 2 ** 33 + FILE })]],
      ["the null id", [file("a", { mode: MODULE, id: "0".repeat(id.length) })]],
      ["an id", [file("a", { id: id.slice(1) })]],
      ["an id", [file("a", { id: "" })]],
      ["whose blob is not in", [file("a", { id: commitId })]],
      ["whose blob is not in", [file("a", { id: tree! })]],
      ["without a NUL", [file("a\0b")]],
      ["without a NUL", [file("a", { id: `${id}\0` })]],
      ["without a tab", [file("a", { id: `${id}\tb/c` })]],
    ];
    const names = readdirSync(join(root, ".git"));
    for (const [why, from] of bad) {
      expect(() => repository.writeIndexSync(from), why).toThrow(TypeError);
      expect(() => repository.writeIndexSync(from)).toThrow(why);
    }
    await expect(repository.writeIndex(commitId)).rejects.toThrow(TypeError);
    expect(readdirSync(join(root, ".git"))).toEqual(names);
    expect(repository.writeIndexSync([])).toBe(true);
    expect(git("ls-files") + git("fsck", "--no-dangling")).toBe("");
  });

  it("refuses a tree with folders deeper than core.maxTreeDepth lets git read, nothing written", () => {
    repository.writeIndexSync([put("x/y/z/f", "deep\n")]);
    const tree = commit("deep");
    rmSync(index);
    runGit(root, ["config", "core.maxTreeDepth", "1"]);
    const deep = new GitRepository({ root });
    expect(() => deep.writeIndexSync(tree)).toThrow(TypeError);
    expect(() => deep.writeIndexSync(tree)).toThrow("a folder deeper than git reads");
    expect(existsSync(index)).toBe(false);
  });

  it("answers null, nothing written, where a partial clone may fetch the blob of an entry", async () => {
    const entry = put("a.txt", "one\n");
    repository.writeIndexSync([entry]);
    const tree = commit("one");
    runGit(root, ["config", "uploadpack.allowFilter", "true"]);
    const clone = `${root}-blobs`;
    runGit(root, ["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${root}`, clone]);
    const told: string[] = [];
    const partial = new GitRepository({ root: clone, onNull: (...all) => told.push(all.join(": ")) });
    const names = readdirSync(join(clone, ".git"));
    expect(partial.writeIndexSync(tree)).toBeNull();
    expect(await partial.writeIndex([entry])).toBeNull();
    expect(told).toEqual(["writeIndex: object of a.txt", "writeIndex: object of a.txt"]);
    expect(() => partial.writeIndexSync([{ ...entry, id: tree }])).toThrow("whose blob is not in");
    expect(readdirSync(join(clone, ".git"))).toEqual(names);
  });

  it("answers null, nothing written, where a partial clone may fetch the tree, or one of a folder in it", async () => {
    repository.writeIndexSync([put("a.txt", "one\n"), put("in/b.txt", "b\n")]);
    const tree = commit("one");
    runGit(root, ["tag", "-a", "-m", "tagged", "tagged"], { env });
    runGit(root, ["config", "uploadpack.allowFilter", "true"]);
    for (const depth of [0, 1]) {
      const clone = `${root}-tree${depth}`;
      runGit(root, ["clone", "-q", "--no-checkout", `--filter=tree:${depth}`, `file://${root}`, clone]);
      const told: string[] = [];
      const partial = new GitRepository({ root: clone, onNull: (...all) => told.push(all.join(": ")) });
      const names = readdirSync(join(clone, ".git"));
      for (const id of [git("rev-parse", "HEAD").trim(), git("rev-parse", "tagged").trim(), tree]) {
        expect(partial.writeIndexSync(id), `tree:${depth} ${id}`).toBeNull();
        expect(await partial.writeIndex(id), `tree:${depth} ${id}`).toBeNull();
        const why = `writeIndex: object of ${depth === 0 ? id : "in/"}`;
        expect(told.splice(0)).toEqual([why, why]);
      }
      const [file] = partial.writeObjectsSync([{ type: "blob", data: Buffer.from("here\n") }])!;
      for (const id of ["HEAD", file!]) {
        expect(() => partial.writeIndexSync(id), id).toThrow("no tree of the repository");
      }
      expect(readdirSync(join(clone, ".git"))).toEqual(names);
    }
  });
});

it("writes where GIT_INDEX_FILE says; answers null outside a repository and without a work tree", () => {
  const folder = join(ROOT, "none");
  mkdirSync(folder, { recursive: true });
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: ROOT };
  const told: string[] = [];
  const onNull = (...all: string[]) => told.push(all.join(": "));
  expect(new GitRepository({ root: folder, env, onNull }).writeIndexSync([])).toBeNull();
  runGit(folder, ["init", "-q", "--bare", "bare"]);
  expect(new GitRepository({ root: join(folder, "bare"), env, onNull }).writeIndexSync([])).toBeNull();
  expect(told).toEqual([
    "writeIndex: repository not found, or a file of it too large",
    "writeIndex: repository without a work tree",
  ]);
  runGit(folder, ["init", "-q", "tree"]);
  const root = join(folder, "tree");
  const other = new GitRepository({ root, env: { ...env, GIT_INDEX_FILE: join(folder, "other") } });
  expect(other.writeIndexSync([])).toBe(true);
  expect([existsSync(join(folder, "other")), existsSync(join(root, ".git", "index"))]).toEqual([true, false]);
});
