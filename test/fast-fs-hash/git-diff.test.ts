import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { deflateSync } from "node:zlib";

import type { GitDiffFormat, GitDiffOptions } from "fast-fs-hash";
import { GitRepository, GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { diffArgs, GitCases, INDEX } from "./_git-cases";
import { numbers } from "./_git-untracked-tree";
import { gitIs } from "./_git-version";
import { isKept, madeIn } from "./_kept";
import { askGit, runGit } from "./_run-git";

const cases = new GitCases("git-diff");
const ENV: GitCases["env"] = cases.env;

const isWindows = process.platform === "win32";
const isRoot = process.getuid?.() === 0; // reads what its mode forbids

afterAll(() => cases.clean());

const isBuilding = () => madeIn("") !== "";

/** What git prints; where nothing may change, what it said there in an earlier run. */
function git(cwd: string, args: string[], input?: string | Buffer, env = ENV): Buffer {
  if (isBuilding() || !isKept(cwd)) {
    return runGit(cwd, args, { env, input });
  }
  const { code, out, said } = cases.askSync(cwd, args, env, input?.toString("latin1"));
  if (code !== 0) {
    throw new Error(`git ${args.join(" ")}: exit ${code}: ${said}`);
  }
  return out;
}

const line = (cwd: string, ...args: string[]) => git(cwd, args).toString().trim();

const init = (...args: string[]): string => cases.init(...args);

/** What a path holds: its mode and content, a gitlink's being the commit. */
type Files = Map<string, [mode: string, content: string]>;

const quoted = (name: string) => name.replace(/["\\]/g, "\\$&");

/** Commits each of `states` on the one before, through one git, into one pack; their ids. */
function commit(dir: string, states: readonly Files[], branch = "main"): string[] {
  const parts: string[] = [];
  let before: Files = new Map();
  for (const [i, state] of states.entries()) {
    parts.push(`commit refs/heads/${branch}\nmark :${i + 1}\ncommitter t <t@t> ${1700000000 + i} +0000\ndata 1\nc\n`);
    for (const name of before.keys()) {
      if (!state.has(name)) {
        parts.push(`D "${quoted(name)}"\n`);
      }
    }
    for (const [name, [mode, content]] of state) {
      const old = before.get(name);
      if (old?.[0] === mode && old[1] === content) {
        continue;
      }
      parts.push(
        mode === "160000"
          ? `M 160000 ${content} "${quoted(name)}"\n`
          : `M ${mode} inline "${quoted(name)}"\ndata ${Buffer.byteLength(content)}\n${content}\n`,
      );
    }
    parts.push("\n");
    before = state;
  }
  const marks = join(dir, "marks");
  const args = ["-c", "fastimport.unpackLimit=1", "fast-import", "--quiet", "--force", `--export-marks=${marks}`];
  git(dir, args, parts.join(""));
  return readFileSync(marks, "utf8")
    .trim()
    .split("\n")
    .map((text) => text.slice(1).split(" "))
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map((mark) => mark[1]!);
}

/** The ids of two states committed. */
function two(dir: string, states: readonly Files[]): { from: string; to: string } {
  const ids = commit(dir, states);
  return { from: ids[0]!, to: ids[1]! };
}

const shown = (bytes: Buffer | null) => bytes?.toString("latin1").replaceAll("\0", "\n");

/** Checks the call against git; git's answer, a field a line. */
function same(dir: string, options: GitDiffOptions, env = ENV): string {
  const expected = shown(git(dir, diffArgs(options), undefined, env))!;
  expect(
    shown(new GitRepository({ ...options, root: dir, env }).diffSync({ ...options })),
    JSON.stringify(options),
  ).toBe(expected);
  return expected;
}

const LINK = "120000";
const FILE = "100644";
const TOOL = "100755";
const GITLINK = "160000";
const COMPOSED = "caf\u{e9}";
const DECOMPOSED = "cafe\u{301}";
const HAN = "\u{65e5}\u{672c}";

/** Two trees apart by each kind of change, with names that order apart as files and as folders. */
function kinds(idSize = 40): [Files, Files] {
  const commitId = (digit: string) => digit.repeat(idSize);
  const from: Files = new Map([
    ["a", [FILE, "a\n"]],
    ["a.b", [FILE, "a.b\n"]],
    ["becomes-folder", [FILE, "file\n"]],
    ["becomes-file/x", [FILE, "x\n"]],
    ["becomes-file/y/z", [FILE, "z\n"]],
    ["becomes-link", [FILE, "target"]],
    ["deep/1/2/3/4/changed", [FILE, "1\n"]],
    ["deep/1/2/3/4/kept", [FILE, "kept\n"]],
    ["deep/1/2/same", [FILE, "same\n"]],
    ["empty", [FILE, ""]],
    ["gone/only", [FILE, "only\n"]],
    ["kept/x", [FILE, "x\n"]],
    ["link", [LINK, "a"]],
    ["sub", [GITLINK, commitId("1")]],
    ["sub-gone", [GITLINK, commitId("2")]],
    ["sub-to-file", [GITLINK, commitId("3")]],
    ["tool", [FILE, "#!/bin/sh\n"]],
    [`${COMPOSED}/${HAN}`, [FILE, "1\n"]],
    [`${DECOMPOSED}/x`, [FILE, "1\n"]],
    ['with space/"quote"\ttab', [FILE, "1\n"]],
  ]);
  const to: Files = new Map(from);
  for (const name of ["a", "becomes-folder", "becomes-file/x", "becomes-file/y/z", "gone/only", "sub-gone"]) {
    to.delete(name);
  }
  const changes: [string, [string, string]][] = [
    ["a/b", [FILE, "a/b\n"]],
    ["a-b", [FILE, "a-b\n"]],
    ["a0", [FILE, "a0\n"]],
    ["becomes-folder/x/y", [FILE, "y\n"]],
    ["becomes-file", [FILE, "file\n"]],
    ["becomes-link", [LINK, "target"]],
    ["deep/1/2/3/4/changed", [FILE, "2\n"]],
    ["link", [LINK, "a.b"]],
    ["new/1/2/3", [FILE, "3\n"]],
    ["sub", [GITLINK, commitId("4")]],
    ["sub-new", [GITLINK, commitId("5")]],
    ["sub-to-file", [FILE, "file\n"]],
    ["tool", [TOOL, "#!/bin/sh\n"]],
    [`${COMPOSED}/${HAN}`, [FILE, "2\n"]],
    [`${DECOMPOSED}/x`, [FILE, "2\n"]],
    ['with space/"quote"\ttab', [FILE, "2\n"]],
  ];
  for (const [name, entry] of changes) {
    to.set(name, entry);
  }
  return [from, to];
}

const FORMATS: GitDiffFormat[] = ["raw", "name-only", "name-status", "numstat", "raw-numstat"];

/** A history whose trees and files are each a small change of the one before: git stores them as chains of deltas. */
function history(seed: number, commits: number, count = 120): Files[] {
  const pick = numbers(seed);
  const names = Array.from({ length: count }, (_, i) => `d${i % 5}/e${i % 13}/file-${i}.txt`);
  const lines = () => Array.from({ length: 60 }, () => `line ${pick(1000)}\n`).join("");
  let files: Files = new Map(names.map((name) => [name, [FILE, lines()]]));
  return Array.from({ length: commits }, () => {
    files = new Map(files);
    for (let i = 0; i < 4; ++i) {
      const name = names[pick(names.length)]!;
      const old = files.get(name)?.[1];
      if (old === undefined) {
        files.set(name, [FILE, `again ${pick(1000)}\n`]);
      } else if (pick(6) === 0) {
        files.delete(name);
      } else {
        const edited = `${old.replace(/line \d+/, `line ${pick(1000)}`)}more ${pick(99)}\n`;
        files.set(name, [pick(9) === 0 ? TOOL : FILE, edited]);
      }
    }
    return files;
  });
}

/** Every fifth pair some steps apart, both ways. */
function pairs(ids: readonly string[]): [string, string][] {
  return [1, 7, ids.length - 1].flatMap((apart) =>
    ids.slice(apart).flatMap((id, i): [string, string][] =>
      i % 5 === 0
        ? [
            [ids[i]!, id],
            [id, ids[i]!],
          ]
        : [],
    ),
  );
}

const packsOf = (dir: string) => join(dir, ".git/objects/pack");
const packs = (dir: string) => readdirSync(packsOf(dir)).filter((name) => name.endsWith(".pack"));

/** A repository with two commits of {@link kinds}, which its rows only read, and no index. */
const ofKinds = () =>
  cases.shared("kinds", () => {
    const dir = init();
    return { dir, ...two(dir, kinds()) };
  });

/** {@link ofKinds} with the first commit in the index. */
const withIndex = () =>
  cases.shared("kinds, indexed", () => {
    const dir = init();
    const { from, to } = two(dir, kinds());
    git(dir, ["read-tree", from]);
    return { dir, from, to };
  });

describe("GitRepository.diff: two trees", () => {
  it.each(FORMATS)("lists each kind of change as git diff --%s does", (format) => {
    const { dir, from, to } = ofKinds();
    expect(same(dir, { from, to, format })).toContain("sub-gone");
    same(dir, { from: to, to: from, format });
    expect(same(dir, { from, to: from, format })).toBe("");
  });

  it("takes a commit, a tag of a tag and a tree, in either case", () => {
    const { dir, to, tree } = cases.kept(() => {
      const dir = init();
      const { from, to } = two(dir, kinds());
      git(dir, ["tag", "-a", "-m", "t", "one", to]);
      git(dir, ["tag", "-a", "-m", "t", "two", "one"]);
      const tree = line(dir, "rev-parse", `${from}^{tree}`);
      return { dir, to, tree };
    });
    const listed = same(dir, { from: tree, to: line(dir, "rev-parse", "two") });
    expect(listed).not.toBe("");
    expect(shown(new GitRepository({ root: dir, env: ENV }).diffSync({ from: tree.toUpperCase(), to }))).toBe(listed);
  });

  it("compares with the empty tree, which no repository stores", () => {
    const { dir, from } = ofKinds();
    const empty = git(dir, ["hash-object", "-t", "tree", "--stdin"], "").toString().trim();
    expect(same(dir, { from: empty, to: from, format: "name-only" }).split("\n")).toHaveLength(21);
    same(dir, { from, to: empty });
  });

  it("filters as git diff --diff-filter does", () => {
    const { dir, from, to } = ofKinds();
    for (const filter of ["A", "D", "M", "T", "AM", "ad", "t", "T*", "U*", "U", "CRXB"]) {
      same(dir, { from, to, filter });
    }
  });

  it.each([
    [["a"]],
    [["a/"]],
    [["a/b"]],
    [["a.b/"]],
    [["becomes-file"]],
    [["becomes-file/y/"]],
    [["deep/1/2/3/4/changed"]],
    [["deep/1", "deep/1/2", "link"]],
    [["sub", "sub-gone/", "tool/"]],
    [["nothing", "dee", "deep/1/2/3/4/changed/x"]],
    [[COMPOSED, "with space"]],
  ])("lists only what lies in %j", (folders) => {
    const { dir, from, to } = ofKinds();
    same(dir, { from, to, folders });
    same(dir, { from: to, to: from, folders });
  });

  it("lists nothing in no folder, and refuses what is no literal name from the top", () => {
    const { dir, from, to } = ofKinds();
    expect(new GitRepository({ root: dir, env: ENV }).diffSync({ from, to, folders: [] })).toEqual(Buffer.alloc(0));
    for (const name of ["", "/", "/a", "/a/./b", "..", "a/../../a"]) {
      expect(new GitRepository({ root: dir, env: ENV }).diffSync({ from, to, folders: [name] }), name).toBeNull();
    }
  });

  it("reads modes as git does, whatever else their writer set", () => {
    const { dir, file, group, program } = cases.kept(() => {
      const dir = init();
      const blob = git(dir, ["hash-object", "-w", "--stdin"], "x").toString().trim();
      const tree = (mode: string) => {
        const bytes = Buffer.concat([Buffer.from(`${mode} x\0`), Buffer.from(blob, "hex")]);
        return git(dir, ["hash-object", "-w", "-t", "tree", "--literally", "--stdin"], bytes).toString().trim();
      };
      return { dir, file: tree("100644"), group: tree("100664"), program: tree("100775") };
    });
    expect(same(dir, { from: group, to: file })).toBe("");
    expect(same(dir, { from: group, to: program })).toContain("100755");
  });

  it("lists a submodule whatever its ignore setting says, as the command documented does", () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = init();
      const modules = '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n';
      const state = (digit: string): Files =>
        new Map([
          [".gitmodules", [FILE, modules]],
          ["sub", [GITLINK, digit.repeat(40)]],
        ]);
      const { from, to } = two(dir, [state("1"), state("2")]);
      writeFileSync(join(dir, ".gitmodules"), modules);
      git(dir, ["read-tree", to]);
      return { dir, from, to };
    });
    expect(line(dir, "diff", "--name-only", from, to)).toBe("");
    expect(same(dir, { from, to, format: "name-only" })).toBe("sub\n");
    expect(same(dir, { from, to: INDEX, format: "name-only" })).toBe("sub\n");
  });

  it("answers the same through the pool", async () => {
    const { dir, from, to } = ofKinds();
    const options = { root: dir, env: ENV, from, to, renames: true };
    expect(await new GitRepository(options).diff(options)).toEqual(new GitRepository(options).diffSync(options));
    await expect(new GitRepository({ ...options }).diff({ ...options, filter: "Q" })).rejects.toThrow(TypeError);
  });
});

describe("GitRepository.diff: where objects are", () => {
  const states = history(1, 40);

  function check(dir: string, ids: readonly string[], env = ENV): void {
    for (const [from, to] of pairs(ids)) {
      expect(same(dir, { from, to }, env)).not.toBe("");
    }
  }

  it("in loose files", () => {
    const { dir, ids } = cases.kept(() => {
      const dir = init();
      const ids = commit(dir, history(1, 8, 20));
      const bytes = packs(dir).map((name) => readFileSync(join(packsOf(dir), name)));
      rmSync(packsOf(dir), { recursive: true });
      mkdirSync(packsOf(dir));
      for (const pack of bytes) {
        git(dir, ["unpack-objects", "-q"], pack);
      }
      return { dir, ids };
    });
    expect(packs(dir)).toEqual([]);
    check(dir, ids);
  });

  it.each([
    ["offset deltas", "true"],
    ["deltas that name their base", "false"],
  ])("in one pack of deep chains of %s", (_, byOffset) => {
    const { dir, ids, depths } = cases.kept(() => {
      const dir = init();
      const ids = commit(dir, states);
      git(dir, ["-c", `repack.useDeltaBaseOffset=${byOffset}`, "repack", "-adfq", "--depth=100", "--window=100"]);
      const depths = line(dir, "verify-pack", "-v", join(packsOf(dir), packs(dir)[0]!.replace(".pack", ".idx")));
      return { dir, ids, depths };
    });
    expect(depths).toMatch(/chain length = 1\d: /);
    check(dir, ids);
  });

  it.each([false, true])("in many packs and loose files, a multi-pack-index over some: %s", (multi) => {
    const { dir, ids, before } = cases.kept(() => {
      const dir = init();
      const ids: string[] = [];
      for (let i = 0; i < states.length; i += 8) {
        ids.push(...commit(dir, states.slice(i, i + 8), `b${i}`));
        if (i === 24 && multi) {
          git(dir, ["multi-pack-index", "write"]);
        }
      }
      const before = packs(dir).length;
      writeFileSync(join(dir, "loose"), "loose\n");
      runGit(dir, ["add", "loose"], { env: ENV, loose: true });
      ids.push(line(dir, "write-tree"));
      return { dir, ids, before };
    });
    expect(before).toBe(5);
    expect(existsSync(join(packsOf(dir), "multi-pack-index"))).toBe(multi);
    expect(packs(dir)).toHaveLength(5);
    check(dir, ids);
  });

  it("in a pack whose index keeps offsets in 64 bits", () => {
    const { dir, ids, index, before } = cases.kept(() => {
      const dir = init();
      const ids = commit(dir, states);
      const name = packs(dir)[0]!;
      const index = join(packsOf(dir), name.replace(".pack", ".idx"));
      const before = readFileSync(index).length;
      rmSync(index, { force: true });
      git(dir, ["index-pack", "--index-version=2,0x40", join(packsOf(dir), name)]);
      return { dir, ids, index, before };
    });
    expect(readFileSync(index).length).toBeGreaterThan(before);
    check(dir, ids);
  });

  it("in packs a repack replaces meanwhile: the answer or none", async () => {
    const { dir, ids } = cases.copied(
      cases.kept(() => {
        const dir = init();
        return { dir, ids: commit(dir, states) };
      }),
    );
    const options = { root: dir, env: ENV, from: ids[0]!, to: ids.at(-1)! };
    const expected = new GitRepository(options).diffSync(options);
    let told = 0;
    for (let i = 0; i < 4; ++i) {
      let runs = true;
      const ended = askGit(dir, ["repack", "-adfq", `--depth=${10 + i}`], { env: ENV }).finally(() => {
        runs = false;
      });
      while (runs) {
        const answer = await new GitRepository(options).diff(options);
        if (answer !== null) {
          expect(answer).toEqual(expected);
          ++told;
        }
      }
      await ended;
    }
    expect(told).toBeGreaterThan(0);
    expect(await new GitRepository(options).diff(options)).toEqual(expected);
  });

  it("in alternates, named by a file or by the environment", () => {
    const { objects, ids, named, through, none } = cases.kept(() => {
      const origin = init();
      const ids = commit(origin, states);
      const objects = join(origin, ".git/objects");
      const named = init();
      writeFileSync(join(named, ".git/objects/info/alternates"), `# a comment\n\n${objects}\n`);
      const through = init();
      const relative = `../../../${named.split(/[\\/]/).pop()}/.git/objects\n`;
      writeFileSync(join(through, ".git/objects/info/alternates"), relative);
      return { objects, ids, named, through, none: init() };
    });
    const few = ids.slice(0, 9);
    check(named, ids);
    check(through, few);
    expect(new GitRepository({ root: none, env: ENV }).diffSync({ from: ids[0]!, to: ids[1] })).toBeNull();
    check(none, few, { ...ENV, GIT_ALTERNATE_OBJECT_DIRECTORIES: ["/nowhere", objects].join(delimiter) });
    check(none, few, { ...ENV, GIT_OBJECT_DIRECTORY: objects });
  });

  it("in a SHA-256 repository", () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = init("--object-format=sha256");
      const { from, to } = two(dir, kinds(64));
      git(dir, ["read-tree", from]);
      return { dir, from, to };
    });
    expect(from).toHaveLength(64);
    same(dir, { from, to });
    same(dir, { from, to, renames: true });
    same(dir, { from, to, renames: true, format: "raw-numstat" });
    same(dir, { from: to, to: INDEX });
    const empty = git(dir, ["hash-object", "-t", "tree", "--stdin"], "").toString().trim();
    same(dir, { from: empty, to });
    const indexed = cases.nextOf(dir, (now) => {
      git(now, ["multi-pack-index", "write"]);
      return now;
    });
    same(indexed, { from, to });
    expect(new GitRepository({ root: indexed, env: ENV }).shortIdSync(to)).toBe(
      line(indexed, "rev-parse", "--short", to),
    );
  });

  it("in a linked worktree, a submodule, a bare repository and below a work tree's top", () => {
    const { dir, from, to, worktree, sub, one, other, bare, ordered } = cases.kept(() => {
      const dir = init();
      const { from, to } = two(dir, kinds());
      git(dir, ["read-tree", from]);
      const worktree = join(cases.dir, "worktree");
      git(dir, ["worktree", "add", "-q", "--detach", "--no-checkout", worktree, from]);
      git(worktree, ["read-tree", to]);
      mkdirSync(join(dir, "some/folder"), { recursive: true });

      const above = init();
      const files = init();
      const states: Files[] = [new Map([["x", [FILE, "1"]]]), new Map([["x", [FILE, "2"]]])];
      const { from: one, to: other } = two(files, states);
      git(above, ["submodule", "add", "-q", files, "sub"]);
      const sub = join(above, "sub");

      const [bare, ordered] = ["bare.git", "ordered.git"].map((name) => {
        const clone = join(cases.dir, name);
        git(dir, ["clone", "-q", "--bare", dir, clone]);
        return clone;
      });
      git(ordered!, ["config", "diff.orderFile", "ord"]); // from the folder git is started in
      writeFileSync(join(ordered!, "ord"), "tool\nsub*\n");
      return { dir, from, to, worktree, sub, one, other, bare: bare!, ordered: ordered! };
    });
    expect(same(worktree, { from, to: INDEX })).not.toBe("");
    expect(same(dir, { from, to: INDEX })).toBe("");
    same(worktree, { from, to });

    expect(readFileSync(join(sub, ".git"), "utf8")).toMatch(/^gitdir: /);
    expect(same(sub, { from: one, to: other })).not.toBe("");
    expect(same(sub, { from: one, to: INDEX })).not.toBe("");

    expect(same(bare, { from, to: INDEX })).not.toBe("");
    expect(same(ordered, { from, to })).not.toBe(same(bare, { from, to }));

    const inside = new GitRepository({ root: join(dir, "some/folder"), env: ENV }).diffSync({ from, to });
    expect(shown(inside)).toBe(same(dir, { from, to }));
  });
});

describe("GitRepository.diff: a tree and the index", () => {
  const forms: [string, string[], string[]][] = [
    ["of version 2", [], ["update-index", "--index-version=2"]],
    ["of version 3", [], ["update-index", "--skip-worktree", "link"]],
    ["of version 4", [], ["update-index", "--index-version=4"]],
    ["split in two", [], ["update-index", "--split-index"]],
  ];

  it.each(forms)("an index %s", (_, config, args) => {
    const { dir, from, to } = cases.nextOf(ofKinds(), ({ dir, from, to }) => {
      git(dir, ["read-tree", from]);
      git(dir, [...config, ...args]);
      return { dir, from, to };
    });
    same(dir, { from, to: INDEX });
    same(dir, { from: to, to: INDEX });
    same(dir, { from: to, to: INDEX, renames: true });
    for (const folders of [["deep"], ["a"], ["becomes-file/y", "tool"]]) {
      same(dir, { from: to, to: INDEX, folders });
    }
    const changed = cases.nextOf(dir, (now) => {
      const blob = git(now, ["hash-object", "-w", "--stdin"], "new\n").toString().trim();
      const info = [
        `100644 ${blob}\tdeep/1/2/3/4/changed`,
        `100644 ${blob}\tzz/new`,
        `0 ${"0".repeat(40)}\tdeep/1/2/same`,
      ];
      git(now, [...config, "update-index", "--index-info"], `${info.join("\n")}\n`);
      return now;
    });
    expect(same(changed, { from, to: INDEX })).toContain("zz/new");
    same(changed, { from: to, to: INDEX });
  });

  it("an index none has written, as empty, and one that does not parse throws GitRepositoryDamagedError", () => {
    const none = ofKinds();
    const from = none.from;
    expect(existsSync(join(none.dir, ".git/index"))).toBe(false);
    expect(same(none.dir, { from, to: INDEX })).not.toBe("");
    const dir = cases.copied(none.dir);
    writeFileSync(join(dir, ".git/index"), "not an index");
    expect(() => new GitRepository({ root: dir, env: ENV }).diffSync({ from, to: INDEX })).toThrow(
      GitRepositoryDamagedError,
    );
  });

  it("the index GIT_INDEX_FILE names", () => {
    const other = (dir: string) => ({ ...ENV, GIT_INDEX_FILE: join(dir, "other-index") });
    const { dir, from, to } = cases.kept(() => {
      const dir = init();
      const { from, to } = two(dir, kinds());
      git(dir, ["read-tree", to], undefined, other(dir));
      return { dir, from, to };
    });
    const env = other(dir);
    expect(same(dir, { from, to: INDEX }, env)).toBe(same(dir, { from, to }));
  });

  it("the index GIT_INDEX_FILE names from the work tree's top, wherever it is asked", () => {
    const { dir, from } = cases.kept(() => {
      const dir = init();
      const { from, to } = two(dir, kinds());
      git(dir, ["read-tree", to]);
      mkdirSync(join(dir, "some/folder"), { recursive: true });
      return { dir, from };
    });
    for (const name of [".git/index", "absent"]) {
      const env = { ...ENV, GIT_INDEX_FILE: name };
      const expected = same(dir, { from, to: INDEX }, env);
      expect(expected).not.toBe("");
      expect(shown(new GitRepository({ root: join(dir, "some/folder"), env }).diffSync({ from, to: INDEX }))).toBe(
        expected,
      );
    }
  });

  it.skipIf(process.platform === "win32")("no index git can look for, as below a linked worktree's .git file", () => {
    const { from, worktree } = cases.kept(() => {
      const dir = init();
      const from = commit(dir, kinds())[0]!;
      const worktree = join(cases.dir, "worktree");
      git(dir, ["worktree", "add", "-q", "--detach", "--no-checkout", worktree, from]);
      return { from, worktree };
    });
    const env = { ...ENV, GIT_INDEX_FILE: ".git/index" };
    expect(cases.askSync(worktree, diffArgs({ from, to: INDEX }), env).code).not.toBe(0);
    expect(new GitRepository({ root: worktree, env }).diffSync({ from, to: INDEX })).toBeNull();
  });

  it("folders the index knows to be unchanged, without reading them", () => {
    const names = ["b", "aa", "z", "ab", "a", "ccc", "a-long-name", "zz", "b0"];
    const { dir, from } = cases.kept(() => {
      const dir = init();
      const state = (content: string): Files => {
        const files: Files = new Map([["m/x", [FILE, content]]]);
        for (const name of names) {
          files.set(`${name}/x`, [FILE, name]);
        }
        return files;
      };
      const { from, to } = two(dir, [state("1"), state("2")]);
      const held = join(dir, ".git/objects/pack");
      const pack = readFileSync(
        join(
          held,
          readdirSync(held).find((name) => name.endsWith(".pack"))!,
        ),
      );
      rmSync(held, { recursive: true });
      mkdirSync(held);
      git(dir, ["unpack-objects", "-q"], pack);
      git(dir, ["read-tree", to]);
      return { dir, from };
    });
    const expected = same(dir, { from, to: INDEX });
    const unread = cases.nextOf(dir, (now) => {
      for (const name of names) {
        const id = line(now, "rev-parse", `${from}:${name}`);
        rmSync(join(now, ".git/objects", id.slice(0, 2), id.slice(2)), { force: true });
      }
      return now;
    });
    expect(shown(new GitRepository({ root: unread, env: ENV }).diffSync({ from, to: INDEX }))).toBe(expected);
  });

  it("conflicts, and files only meant to be added", () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = init();
      const { from, to } = two(dir, kinds());
      git(dir, ["read-tree", from]);
      const blob = line(dir, "rev-parse", `${from}:a`);
      const stages = (name: string, ...which: number[]) => which.map((stage) => `100644 ${blob} ${stage}\t${name}`);
      const info = [
        `0 ${"0".repeat(40)}\ta.b`,
        ...stages("a.b", 1, 2, 3),
        ...stages("deep/1/2/new", 2, 3),
        ...stages("zz", 1),
      ];
      git(dir, ["update-index", "--index-info"], `${info.join("\n")}\n`);
      mkdirSync(join(dir, "intended"));
      writeFileSync(join(dir, "intended/x"), "x");
      writeFileSync(join(dir, "becomes-folder"), "x");
      git(dir, ["rm", "-q", "-f", "--cached", "becomes-folder"]);
      writeFileSync(join(dir, "deem"), "x"); // next comes a folder the index has no tree for
      git(dir, ["add", "-N", "intended/x", "becomes-folder", "deem"]);
      return { dir, from, to };
    });
    const listed = same(dir, { from, to: INDEX });
    expect(listed.match(/ U$/gm)).toHaveLength(3);
    expect(listed).not.toContain("intended");
    for (const format of FORMATS) {
      same(dir, { from: to, to: INDEX, format });
    }
    same(dir, { from: to, to: INDEX, renames: true });
    same(dir, { from, to: INDEX, filter: "U" });
    same(dir, { from, to: INDEX, filter: "u" });
  });

  it.runIf(gitIs(37))("a sparse index", () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = init();
      const { from, to } = two(dir, kinds());
      git(dir, ["update-ref", "refs/heads/main", from]);
      git(dir, ["sparse-checkout", "set", "--cone", "--sparse-index", "deep/1"]);
      git(dir, ["reset", "-q", "--hard", from]);
      return { dir, from, to };
    });
    expect(line(dir, "ls-files", "-s", "--sparse")).toMatch(/^040000 .*\/$/m);
    expect(same(dir, { from, to: INDEX })).toBe("");
    same(dir, { from: to, to: INDEX, folders: ["deep", "a"] });
    // The index holds `from`; git itself aborts on a file that became a folder of a sparse index.
    for (const folders of [undefined, ["becomes-file/y"]]) {
      const answer = new GitRepository({ root: dir, env: ENV }).diffSync({ from: to, to: INDEX, folders });
      expect(shown(answer)).toBe(same(dir, { from: to, to: from, folders }));
    }
  });

  it("an index whose cached folders count other entries, entry by entry", () => {
    const { dir, to } = cases.copied(withIndex());
    const file = join(dir, ".git/index");
    const bytes = readFileSync(file);
    const at = bytes.indexOf("TREE");
    expect(at).toBeGreaterThan(0);
    const expected = same(withIndex().dir, { from: to, to: INDEX });
    const text = bytes.toString("latin1", at);
    const other = text.replace(/(?<=\0)\d(?= \d\n)/g, "9");
    expect(other).not.toBe(text);
    writeFileSync(file, Buffer.concat([bytes.subarray(0, at), Buffer.from(other, "latin1")]));
    expect(shown(new GitRepository({ root: dir, env: ENV }).diffSync({ from: to, to: INDEX }))).toBe(expected);
  });
});

describe("GitRepository.diff: renames", () => {
  /** Two trees with files moved, edited, copied, doubled and dropped, in a few sizes and kinds of content. */
  function moved(seed: number): [Files, Files] {
    const pick = numbers(seed);
    const word = () =>
      pick(400)
        .toString(36)
        .repeat(1 + pick(4));
    const text = (end = "\n") => Array.from({ length: pick(30) }, () => `${word()} ${word()}${end}`).join("");
    const kindsOfText = [
      () => text(),
      () => text() + word(),
      () => text("\r\n"),
      () => `${text("\r\n")}\0${text("\r\n")}`,
      () => "",
      () => word().repeat(pick(60)),
      () => "same\n",
    ];
    const bases = ["index.ts", "a.ts", "b.ts", "c", "README"];
    const name = () => `${["", "x/", "y/", "y/z/"][pick(4)]}${pick(3) === 0 ? bases[pick(5)] : `f${pick(40)}`}`;
    const edit = (content: string) => {
      const lines = content.split("\n");
      for (let i = pick(4) * pick(6); i > 0; --i) {
        lines.splice(pick(lines.length), pick(2), word());
      }
      return lines.join("\n");
    };
    const from: Files = new Map();
    for (let i = 5 + pick(25); i > 0; --i) {
      const content = kindsOfText[pick(kindsOfText.length)]!();
      from.set(name(), pick(12) === 0 ? [LINK, word()] : [pick(8) === 0 ? TOOL : FILE, content]);
    }
    const to: Files = new Map();
    for (const [old, [mode, content]] of from) {
      const kept = pick(3) === 0 ? old : name();
      if (pick(6) !== 0) {
        const still = mode === LINK;
        to.set(kept, [still || pick(10) !== 0 ? mode : TOOL, still || pick(3) === 0 ? content : edit(content)]);
      }
      if (pick(8) === 0) {
        to.set(name(), [mode, content]);
      }
    }
    return [from, to];
  }

  it.runIf(gitIs(44))("pairs and scores files as git diff -M does, over random trees", () => {
    const { dir, ids } = cases.kept(() => {
      const dir = init();
      const ids = commit(dir, Array.from({ length: 150 }, (_, seed) => moved(seed)).flat());
      return { dir, ids };
    });
    let whole = 0;
    let scored = 0;
    for (let i = 0; i < ids.length; i += 2) {
      const listed = same(dir, { from: ids[i]!, to: ids[i + 1], renames: true, format: "name-status" });
      whole += listed.match(/^R100$/gm)?.length ?? 0;
      scored += listed.match(/^R0\d\d$/gm)?.length ?? 0;
    }
    expect(whole).toBeGreaterThan(100);
    expect(scored).toBeGreaterThan(100);
  });

  it("gives the old side's mode and id, and filters by the new status", () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = init();
      const body = "one\ntwo\nthree\nfour\nfive\n";
      const states: Files[] = [
        new Map([
          ["old/name", [FILE, body]],
          ["gone", [FILE, "gone\n"]],
        ]),
        new Map([["new/other", [TOOL, `${body}six\n`]]]),
      ];
      return { dir, ...two(dir, states) };
    });
    expect(same(dir, { from, to, renames: true })).toMatch(/^:100644 100755 .* R0\d\d\nold\/name\nnew\/other$/m);
    same(dir, { from, to, renames: true, filter: "R" });
    same(dir, { from, to, renames: true, filter: "r" });
    same(dir, { from, to, renames: true, format: "name-only" });
    same(dir, { from, to, renames: true, folders: ["new"] });
  });

  const numbered = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => `a line of some length, number ${from + i}\n`).join("");

  it.each([
    [
      "a file alone in having its name, before a closer one",
      ["old/util.ts"],
      numbered(0, 100),
      numbered(0, 85),
      "x/a.ts",
    ],
    [
      "of two sources as close, the one of the same name",
      ["a/x.ts", "b/util.ts"],
      numbered(0, 100),
      numbered(0, 60),
      "",
    ],
  ])("takes %s", (_, sources, old, edited, closer) => {
    const { dir, from, to } = cases.kept(() => {
      const dir = init();
      const after: Files = new Map([["new/util.ts", [FILE, edited]]]);
      if (closer !== "") {
        after.set(closer, [FILE, numbered(0, 99)]);
      }
      return { dir, ...two(dir, [new Map(sources.map((name) => [name, [FILE, old]])), after]) };
    });
    const listed = same(dir, { from, to, renames: true, format: "name-status" });
    expect(listed).toContain(`${sources.at(-1)}\nnew/util.ts\n`);
  });

  it("reads files stored as a delta of more than 64 KB copied", () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = init();
      const { from, to } = two(dir, [
        new Map([["old", [FILE, numbered(0, 9000)]]]),
        new Map([["new", [FILE, `${numbered(0, 4000)}between\n${numbered(4000, 9000)}`]]]),
      ]);
      git(dir, ["repack", "-adfq"]);
      return { dir, from, to };
    });
    expect(line(dir, "cat-file", "--batch-all-objects", "--batch-check=%(deltabase)")).toMatch(/[1-9a-f]/);
    expect(same(dir, { from, to, renames: true })).toMatch(/ R0\d\d$/m);
  });

  it.each([0, 1, 9])("leaves a file unread whose size alone excludes it, stored at level %i", (level) => {
    const { dir, from, to } = cases.kept(() => {
      const dir = init();
      const huge = "ab".repeat(20);
      const bytes = Buffer.concat([Buffer.from(`blob ${600 * 2 ** 20}\0`), Buffer.alloc(1 << 18, "x")]);
      mkdirSync(join(dir, ".git/objects/ab"));
      writeFileSync(join(dir, ".git/objects/ab", huge.slice(2)), deflateSync(bytes, { level }));
      const tree = (name: string, content: string, ...more: string[]) => {
        const id = git(dir, ["hash-object", "-w", "--stdin"], content).toString().trim();
        return git(dir, ["mktree", "--missing"], [`100644 blob ${id}\t${name}`, ...more].join("\n"))
          .toString()
          .trim();
      };
      const from = tree("old", numbered(0, 200), `100644 blob ${huge}\thuge`);
      const to = tree("new", numbered(0, 190));
      return { dir, from, to };
    });
    for (const ids of [
      { from, to },
      { from: to, to: from },
    ]) {
      expect(same(dir, { ...ids, renames: true })).toMatch(/ R\d+$/m);
    }
  });

  const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
  const crlf: Files[] = [
    new Map([["a.txt", [FILE, lines.join("\r\n")]]]),
    new Map([["b.txt", [FILE, lines.join("\n")]]]),
  ];

  it("takes a file with CRLF line ends for what its attributes say", async () => {
    const { dir, from, to } = cases.copied(
      cases.kept(() => {
        const dir = init();
        return { dir, ...two(dir, crlf) };
      }),
    );
    const write = (rules: string) => writeFileSync(join(dir, ".gitattributes"), rules);
    /** The score git gives, and GitRepository, in the copy as it is. */
    const scoreOf = (env = ENV) =>
      cases.keepAnswers(async () => /R\d+/.exec(same(dir, { from, to, renames: true }, env))?.[0]);
    const scores: (string | undefined)[] = [];
    for (const rules of ["", "*.txt diff\n", "*.txt -diff\n", "a.txt binary\n"]) {
      write(rules);
      scores.push(await scoreOf());
    }
    expect(scores[0]).toBe(scores[1]);
    expect(scores[2]).not.toBe(scores[0]);
    write("");
    writeFileSync(join(dir, "global"), "*.txt -diff\n");
    const set = (key: string, value: string) => ({
      ...ENV,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: key,
      GIT_CONFIG_VALUE_0: value,
    });
    const scored = new GitRepository({ root: dir, env: set("core.attributesFile", join(dir, "global")) });
    expect(/R\d+/.exec(scored.diffSync({ from, to, renames: true })!.toString())?.[0]).toBe(scores[2]);
    for (const key of ["attr.tree", "Attr.Tree"]) {
      // read from a tree, or from the work tree where the name leads to none
      write("*.txt -diff\n");
      expect(await scoreOf(set(key, "/x")), key).toBe(scores[2]);
      expect(await scoreOf(set(key, from)), key).toBe(scores[0]);
      write("");
    }
    // a driver, by the name git check-attr prints for an attribute set, unset or not there too: its content tells,
    // unless diff.<driver>.binary says
    for (const driver of ["mine", "set", "unset", "unspecified"]) {
      write(`*.txt diff=${driver}\n`);
      expect(await scoreOf(), driver).toBe(scores[0]);
      expect(await scoreOf(set(`diff.${driver}.binary`, "true")), driver).toBe(scores[2]);
    }
  });

  it.runIf(gitIs(37))("reads the attributes of a folder a sparse index collapses", () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = init();
      const state = (name: string, end: string): Files =>
        new Map([
          ["in/x", [FILE, "x"]],
          [`out/${name}`, [FILE, lines.join(end)]],
        ]);
      const { from, to } = two(dir, [state("a.txt", "\r\n"), state("b.txt", "\n")]);
      git(dir, ["reset", "-q", "--hard"]);
      git(dir, ["sparse-checkout", "set", "--cone", "--sparse-index", "in"]);
      return { dir, from, to };
    });
    expect(line(dir, "ls-files", "-s", "--sparse")).toMatch(/^040000 .*\tout\/$/m);
    expect(same(dir, { from, to, renames: true })).toMatch(/ R\d+$/m);
    const whole = cases.nextOf(dir, (now) => {
      git(now, ["sparse-checkout", "disable"]);
      return now;
    });
    expect(same(whole, { from, to, renames: true })).toMatch(/ R\d+$/m);
  });

  it("reads the attributes of the index GIT_INDEX_FILE names", () => {
    const named = (dir: string) => ({ ...ENV, GIT_INDEX_FILE: join(dir, "named") });
    const add = (dir: string, env: typeof ENV) => {
      const id = git(dir, ["hash-object", "-w", "--stdin"], "*.txt -diff\n").toString().trim();
      git(dir, ["update-index", "--index-info"], `100644 ${id}\t.gitattributes\n`, env);
    };
    const { inIndex, inNamed, from, to } = cases.kept(() => {
      const [inIndex, inNamed] = [false, true].map((isNamed) => {
        const dir = init();
        const { from, to } = two(dir, crlf);
        git(dir, ["read-tree", to]);
        git(dir, ["read-tree", to], undefined, named(dir));
        add(dir, isNamed ? named(dir) : ENV);
        return { dir, from, to };
      });
      return { inIndex: inIndex!.dir, inNamed: inNamed!.dir, from: inIndex!.from, to: inIndex!.to };
    });
    expect(same(inIndex, { from, to: INDEX, renames: true }, named(inIndex))).toMatch(/ R\d+$/m);
    expect(same(inIndex, { from, to: INDEX, renames: true })).not.toMatch(/ R\d+$/m);
    expect(same(inNamed, { from, to: INDEX, renames: true }, named(inNamed))).not.toMatch(/ R\d+$/m);
    // git reads no index between two revisions
    expect(same(inNamed, { from, to, renames: true }, named(inNamed))).toMatch(/ R\d+$/m);
  });
});

describe("GitRepository.diff: where only git can tell", () => {
  const states = history(2, 12);

  type Made = { readonly dir: string; readonly from: string; readonly to: string };

  /** A repository of {@link states}, which its rows only read. */
  const made = (...args: string[]): Made =>
    cases.shared(["states", ...args].join(" "), () => {
      const dir = init(...args);
      const ids = commit(dir, states);
      return { dir, from: ids[0]!, to: ids.at(-1)! };
    });

  /** What is answered for its first and last commit under `more` environment. */
  const asking =
    ({ dir, from, to }: Made) =>
    (more: Record<string, string | undefined> = {}) =>
      new GitRepository({ root: dir, env: { ...ENV, ...more } }).diffSync({ from, to });

  /** {@link made}, the objects in one pack with a multi-pack-index. */
  const packed = () =>
    cases.shared("states, packed", () => {
      const dir = init();
      const ids = commit(dir, states);
      git(dir, ["repack", "-adfq"]);
      git(dir, ["multi-pack-index", "write"]);
      const index = packs(dir)[0]!.replace(/\.pack$/, ".idx");
      const listed = line(dir, "verify-pack", "-v", join(packsOf(dir), index));
      return { dir, from: ids[0]!, to: ids.at(-1)!, listed };
    });

  /** Replaces the last commit's tree by the one before's. */
  const replaceMain = (dir: string) =>
    git(dir, ["replace", "main", line(dir, "commit-tree", "main~1^{tree}", "-p", "main~1", "-m", "r")]);

  it("answers whatever the environment says of replaced objects, with none", () => {
    for (const args of [[], ...(gitIs(45) ? [["--ref-format=reftable"]] : [])]) {
      const { dir, from, to } = made(...args);
      const plain = { ...ENV, GIT_NO_REPLACE_OBJECTS: "1" };
      expect(same(dir, { from, to }, plain)).not.toBe("");
      expect(same(dir, { from, to }, { ...plain, GIT_REPLACE_REF_BASE: "refs/other/" })).not.toBe("");
    }
  });

  it("a name of nothing, an id of no tree or of no object", () => {
    const { dir, from, to, blob } = cases.kept(() => {
      const dir = init();
      const { from, to } = two(dir, kinds());
      const blob = line(dir, "rev-parse", `${from}:a.b`);
      return { dir, from, to, blob };
    });
    for (const id of ["nowhere", "", "1111", `${from} `, blob, "1".repeat(40), "1".repeat(64)]) {
      expect(new GitRepository({ root: dir, env: ENV }).diffSync({ from: id, to }), id).toBeNull();
      expect(new GitRepository({ root: dir, env: ENV }).diffSync({ from, to: id }), id).toBeNull();
    }
  });

  it("a path in more folders than git reads, 2048", () => {
    const { dir, from } = cases.kept(() => {
      const dir = init();
      const commit = "commit refs/heads/deep\ncommitter t <t@t> 1 +0000\ndata 1\nd\n";
      git(dir, ["fast-import", "--quiet"], `${commit}M 100644 inline ${"d/".repeat(2049)}f\ndata 1\nx\n`);
      const from = git(dir, ["mktree"], "").toString().trim();
      return { dir, from };
    });
    expect(same(dir, { from, to: line(dir, "rev-parse", "deep:d") })).toContain("d/".repeat(2048));
    const to = line(dir, "rev-parse", "deep");
    expect(() => same(dir, { from, to })).toThrow("exit 128:");
    expect(new GitRepository({ root: dir, env: ENV }).diffSync({ from, to })).toBeNull();
  });

  it("no repository, but the one the environment names", () => {
    const dir = made().dir;
    const ask = asking(made());
    const plain = ask();
    expect(plain).not.toBeNull();
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES"]) {
      expect(ask({ [name]: join(dir, ".git") }), name).toEqual(plain);
    }
    expect(ask({ GIT_DIR: join(dir, "absent") })).toBeNull();
    const id = "1".repeat(40);
    expect(new GitRepository({ root: join(cases.dir, "absent"), env: ENV }).diffSync({ from: id, to: id })).toBeNull();
  });

  it.each([
    ["a version git does not know yet", "core.repositoryFormatVersion", "2"],
    ["an extension git does not know yet", "extensions.future", "true"],
    ["another hash", "extensions.objectFormat", "sha512"],
  ])("%s", (_, key, value) => {
    const copy = cases.copied(made());
    const ask = asking(copy);
    const set = (name: string, to: string) => {
      const [section, last] = name.split(".");
      appendFileSync(join(copy.dir, ".git/config"), `[${section}]\n\t${last} = ${to}\n`);
    };
    set("core.repositoryFormatVersion", "1");
    expect(ask()).not.toBeNull();
    set(key, value);
    expect(ask()).toBeNull();
  });

  it("but for objects replaced by a loose ref or a packed one, the file sorted or not", async () => {
    const range = { from: "main~1", to: "main" };
    const own = { ...ENV, GIT_NO_REPLACE_OBJECTS: "1" };
    const unreplaced = cases.nextOf(made().dir, (dir) => {
      for (let i = 0; i < 30; ++i) {
        git(dir, ["update-ref", `refs/${i % 2 === 0 ? "heads" : "tags"}/r${i}`, "main"]);
      }
      git(dir, ["tag", "-a", "-m", "t", "annotated", "main"]);
      git(dir, ["pack-refs", "--all"]);
      return dir;
    });
    const plain = same(unreplaced, range);
    const loose = cases.nextOf(unreplaced, (dir) => {
      replaceMain(dir);
      return dir;
    });
    expect(same(loose, range)).toBe("");
    const dir = cases.copied(
      cases.nextOf(loose, (now) => {
        git(now, ["pack-refs", "--all"]);
        rmSync(join(now, ".git/refs/replace"), { recursive: true, force: true });
        return now;
      }),
    );
    const file = join(dir, ".git/packed-refs");
    const refs = readFileSync(file, "utf8");
    expect(refs).toContain("refs/replace/");
    const listed = (env = ENV) => cases.keepAnswers(async () => same(dir, range, env));
    expect(await listed()).toBe("");
    expect(await listed(own)).toBe(plain);
    writeFileSync(file, refs.replace(" sorted", ""));
    expect(await listed()).toBe("");
    writeFileSync(file, refs.replace(/^.* refs\/replace\/.*\n/m, ""));
    expect(await listed()).toBe(plain);
  });

  it.runIf(gitIs(45))("a reftable that is gone, not objects replaced by a ref in one", () => {
    const range = { from: "main~1", to: "main" };
    const plain = same(made("--ref-format=reftable").dir, range);
    const replaced = cases.next(made("--ref-format=reftable"), (now) => {
      replaceMain(now.dir);
    });
    expect(same(replaced.dir, range)).toBe("");
    expect(same(replaced.dir, range, { ...ENV, GIT_NO_REPLACE_OBJECTS: "1" })).toBe(plain);
    const back = cases.next(replaced, (now) => {
      git(now.dir, ["replace", "-d", line(now.dir, "rev-parse", "main")]);
    });
    expect(same(back.dir, range)).toBe(plain);
    const gone = cases.copied(back);
    writeFileSync(join(gone.dir, ".git/reftable/tables.list"), "gone.ref\n");
    const ask = asking(gone);
    expect(ask()).toBeNull();
    expect(ask({ GIT_NO_REPLACE_OBJECTS: "1" })).not.toBeNull();
  });

  it("a partial clone without the objects", () => {
    const { clone, ids } = cases.nextOf(made(), (now) => {
      git(now.dir, ["config", "uploadpack.allowFilter", "true"]);
      const clone = join(cases.dir, "partial");
      git(now.dir, ["clone", "-q", "--bare", "--filter=tree:0", `file://${now.dir}`, clone]);
      return { clone, ids: line(clone, "rev-list", "main").split("\n") };
    });
    expect(new GitRepository({ root: clone, env: ENV }).diffSync({ from: ids[0]!, to: ids.at(-1) })).toBeNull();
  });

  it("but not two commits a shallow clone holds", () => {
    const { clone, ids } = cases.nextOf(made(), (now) => {
      const clone = join(cases.dir, "shallow");
      git(now.dir, ["clone", "-q", "--bare", "--depth=3", `file://${now.dir}`, clone]);
      return { clone, ids: line(clone, "rev-list", "main").split("\n") };
    });
    expect(ids).toHaveLength(3);
    expect(same(clone, { from: ids[0]!, to: ids[2] })).not.toBe("");
  });

  it("but not a multi-pack-index of another version, as the packs have their own indexes", () => {
    const expected = asking(made())();
    const copy = cases.copied(packed());
    const ask = asking(copy);
    const file = join(copy.dir, ".git/objects/pack/multi-pack-index");
    const bytes = readFileSync(file);
    expect(ask()).toEqual(expected);
    for (const [at, value] of [
      [4, 9], // its version
      [5, 9], // its hash
      [7, 1], // the files it builds on
    ] as const) {
      const other = Buffer.from(bytes);
      other[at] = value;
      rmSync(file, { force: true });
      writeFileSync(file, other);
      expect(ask()).toEqual(expected);
    }
  });

  it.each([".pack", ".idx"])("a %s of another version", (end) => {
    const copy = cases.copied(made());
    const ask = asking(copy);
    const folder = packsOf(copy.dir);
    const file = join(
      folder,
      readdirSync(folder).find((name) => name.endsWith(end))!,
    );
    const bytes = readFileSync(file);
    bytes[7] = 9;
    rmSync(file, { force: true });
    writeFileSync(file, bytes);
    expect(ask()).toBeNull();
  });

  it("an index of another version, or with an extension its reader must know", async () => {
    const { dir, to } = cases.copied(withIndex());
    const file = join(dir, ".git/index");
    const bytes = readFileSync(file);
    const ask = () => new GitRepository({ root: dir, env: ENV }).diffSync({ from: to, to: INDEX });
    const expected = ask();
    expect(expected).not.toBeNull();
    const version = Buffer.from(bytes);
    version[7] = 5;
    writeFileSync(file, version);
    expect(ask()).toBeNull();
    const extended = (id: string) =>
      Buffer.concat([bytes.subarray(0, -20), Buffer.from(`${id}\0\0\0\0`), bytes.subarray(-20)]);
    writeFileSync(file, extended("futu"));
    expect(ask()).toBeNull();
    writeFileSync(file, extended("FUTU"));
    expect(ask()).toEqual(expected);
    const tree = bytes.indexOf("TREE");
    const twice = bytes.subarray(tree, tree + 8 + bytes.readUInt32BE(tree + 4));
    writeFileSync(file, Buffer.concat([bytes.subarray(0, -20), twice, bytes.subarray(-20)]));
    expect(ask()).toEqual(expected);
    const said = await cases.keepAnswers(async () => git(dir, diffArgs({ from: to, to: INDEX })));
    expect(shown(expected)).toBe(shown(said));
  });

  it("a pack whose entries do not inflate: GitRepositoryDamagedError naming the pack", () => {
    const copy = cases.copied(packed());
    const ask = asking(copy);
    const pack = join(packsOf(copy.dir), packs(copy.dir)[0]!);
    // <id> <type> <size> <size in the pack> <offset> ...: each entry ends in its zlib stream's checksum
    const entries = copy.listed
      .split("\n")
      .filter((line) => /^[0-9a-f]{40,64} /.test(line))
      .map((line) => line.split(" ").filter(Boolean).map(Number));
    const bytes = readFileSync(pack);
    for (const [, , , size, offset] of entries) {
      bytes.fill(0, offset! + size! - 4, offset! + size!);
    }
    rmSync(pack, { force: true });
    writeFileSync(pack, bytes);
    expect(ask).toThrow(expect.objectContaining({ code: "EDAMAGED", path: pack }));
  });

  // A damaged .idx or multi-pack-index has no one decided answer yet (its objects as gone, or the error): no crash
  it("damaged pack indexes: an answer, none or GitRepositoryDamagedError, never a crash", () => {
    const copy = cases.copied(packed());
    const ask = asking(copy);
    const folder = packsOf(copy.dir);
    const pick = numbers(3);
    let refused = 0;
    for (const name of readdirSync(folder).filter((each) => /\.idx$|^multi/.test(each))) {
      const file = join(folder, name);
      const bytes = readFileSync(file);
      rmSync(file, { force: true });
      for (let i = 0; i < 60; ++i) {
        const other = Buffer.from(bytes);
        for (let k = pick(6); k >= 0; --k) {
          other[pick(pick(2) === 0 ? Math.min(other.length, 1200) : other.length)] = pick(256);
        }
        writeFileSync(file, i % 4 === 0 ? other.subarray(0, pick(other.length)) : other);
        try {
          refused += ask() === null ? 1 : 0;
        } catch (error) {
          expect(error).toBeInstanceOf(GitRepositoryDamagedError); // a file git did not write so
          refused += 1;
        }
      }
      writeFileSync(file, bytes);
    }
    expect(refused).toBeGreaterThan(20);
    expect(ask()).not.toBeNull();
  });

  it("a tree that holds itself", () => {
    const { dir, id, empty } = cases.kept(() => {
      const dir = init();
      const id = "ab".repeat(20);
      const empty = git(dir, ["hash-object", "-w", "-t", "tree", "--stdin"], "").toString().trim();
      const bytes = Buffer.concat([Buffer.from("40000 d\0"), Buffer.from(id, "hex")]);
      const real = git(dir, ["hash-object", "-w", "-t", "tree", "--literally", "--stdin"], bytes).toString().trim();
      const objects = join(dir, ".git/objects");
      mkdirSync(join(objects, id.slice(0, 2)), { recursive: true });
      cpSync(join(objects, real.slice(0, 2), real.slice(2)), join(objects, id.slice(0, 2), id.slice(2)));
      return { dir, id, empty };
    });
    expect(new GitRepository({ root: dir, env: ENV }).diffSync({ from: id, to: empty })).toBeNull();
  });

  it("a letter or a format git has not, or a `to` neither text, { index: true } nor null, is an error", () => {
    const dir = made().dir;
    const options = { root: dir, env: ENV, from: "1".repeat(40), to: "1".repeat(40) };
    expect(() => new GitRepository({ ...options }).diffSync({ ...options, filter: "Q" })).toThrow(TypeError);
    expect(() => new GitRepository({ ...options }).diffSync({ ...options, format: JSON.parse('"stat"') })).toThrow(
      TypeError,
    );
    for (const to of ["5", "{}", "false"]) {
      expect(() => new GitRepository({ ...options }).diffSync({ ...options, to: JSON.parse(to) }), to).toThrow(
        TypeError,
      );
    }
    const atWorkTree = { ...options, from: line(dir, "rev-parse", "main") };
    expect(new GitRepository({ ...atWorkTree }).diffSync({ ...atWorkTree, to: JSON.parse("null") })).toEqual(
      new GitRepository({ ...atWorkTree }).diffSync({ ...atWorkTree, to: undefined }),
    );
  });
});

describe("GitRepository.shortId", () => {
  const short = (dir: string, id: string, ...args: string[]) => line(dir, ...args, "rev-parse", "--short", id);

  /** Those of `ids`, sorted, that share their first four digits with another. */
  const startAlike = (ids: readonly string[]) =>
    ids.filter((id, i) => [ids[i - 1], ids[i + 1]].some((next) => next?.startsWith(id.slice(0, 4))));

  it("gives the digits git rev-parse --short does", async () => {
    const { dir, ids } = cases.kept(() => {
      const dir = init();
      const ids = commit(dir, history(4, 30));
      return { dir, ids };
    });
    for (const id of [...ids, "1".repeat(40)]) {
      expect(new GitRepository({ root: dir, env: ENV }).shortIdSync(id)).toBe(short(dir, id));
    }
    expect(await new GitRepository({ root: dir, env: ENV }).shortId(ids[0]!.toUpperCase())).toBe(short(dir, ids[0]!));
    for (const length of [1, 4, 5, 12, 40, 99, 2 ** 32, Number.POSITIVE_INFINITY]) {
      const expected = line(dir, "rev-parse", `--short=${Math.min(length, 99)}`, ids[0]!);
      expect(new GitRepository({ root: dir, env: ENV }).shortIdSync(ids[0]!, { length })).toBe(expected);
    }
  });

  // Earlier versions count the loose ones too
  it.skipIf(!gitIs(56))(
    "counts the packed objects alone, whatever is loose, where one more takes a digit more",
    async () => {
      const pack = (dir: string, from: number, to: number) => {
        const texts = Array.from(
          { length: to - from },
          (_, i) => `blob\ndata ${String(from + i).length}\n${from + i}\n`,
        );
        git(dir, ["-c", "fastimport.unpackLimit=0", "fast-import", "--quiet"], texts.join(""));
      };
      const { dir, id } = cases.kept(() => {
        const dir = init();
        pack(dir, 0, 16383);
        mkdirSync(join(dir, ".git/objects/17"), { recursive: true });
        return { dir, id: git(dir, ["hash-object", "--stdin"], "7").toString().trim() };
      });
      const lengths: number[] = [];
      const check = async (root: string) => {
        const repository = new GitRepository({ root, env: ENV });
        const expected = short(root, id);
        expect(repository.shortIdSync(id)).toBe(expected);
        expect(await repository.shortId(id)).toBe(expected);
        lengths.push(expected.length);
      };
      await check(dir);
      const loose = cases.nextOf(dir, (now) => {
        // git takes the names alone for a count
        for (let i = 0; i < 4; ++i) {
          writeFileSync(join(now, ".git/objects/17", i.toString(16).padStart(38, "0")), "");
        }
        return now;
      });
      await check(loose);
      const more = cases.nextOf(loose, (now) => {
        pack(now, 16383, 16384);
        return now;
      });
      await check(more);
      expect(lengths).toEqual([7, 7, 8]);
    },
  );

  it("counts each object once: in alternates named twice, and beside an index with no pack", () => {
    const { origin, id, clone } = cases.kept(() => {
      const origin = init();
      const blobs = Array.from({ length: 8300 }, (_, i) => `blob\ndata ${String(i).length}\n${i}\n`);
      git(origin, ["-c", "fastimport.unpackLimit=1", "fast-import", "--quiet"], blobs.join(""));
      const id = git(origin, ["hash-object", "--stdin"], "7").toString().trim();
      const objects = join(origin, ".git/objects");
      const clone = init();
      writeFileSync(join(clone, ".git/objects/info/alternates"), `${objects}\n${objects}/\n${objects}/../objects\n`);
      return { origin, id, clone };
    });
    expect(short(origin, id)).toHaveLength(7);
    expect(new GitRepository({ root: clone, env: ENV }).shortIdSync(id)).toBe(short(clone, id));
    const doubled = cases.nextOf(origin, (now) => {
      const index = packs(now)[0]!.replace(/\.pack$/, ".idx");
      cpSync(join(packsOf(now), index), join(packsOf(now), `pack-${"1".repeat(40)}.idx`));
      return now;
    });
    expect(new GitRepository({ root: doubled, env: ENV }).shortIdSync(id)).toBe(short(doubled, id));
    const named = cases.nextOf(doubled, (now) => {
      writeFileSync(join(now, ".git/objects/info/alternates"), `${join(now, ".git/objects")}\n`);
      return now;
    });
    for (const env of [ENV, { ...ENV, GIT_OBJECT_DIRECTORY: `${join(named, ".git/objects")}/../objects` }]) {
      const expected = git(named, ["rev-parse", "--short", id], undefined, env).toString().trim();
      expect(new GitRepository({ root: named, env }).shortIdSync(id)).toBe(expected);
    }
  });

  it("gives more where objects start alike, in a pack, a multi-pack-index, an alternate or loose files", () => {
    const { origin, all } = cases.kept(() => {
      const origin = init();
      commit(origin, history(5, 60));
      const listed = line(origin, "rev-list", "--objects", "--all", "--no-object-names");
      return { origin, all: listed.split("\n").sort() };
    });
    const check = (dir: string, all: string[]) => {
      let more = 0;
      const each: (string | null)[] = [];
      for (const id of all) {
        const answer = new GitRepository({ root: dir, env: ENV }).shortIdSync(id, { length: 4 });
        more += answer!.length > 4 ? 1 : 0;
        expect(answer).toBe(line(dir, "rev-parse", "--short=4", id));
        each.push(answer);
      }
      expect(more).toBeGreaterThan(0);
      expect(new GitRepository({ root: dir, env: ENV }).shortIdsSync(all, { length: 4 })).toEqual(each);
    };
    const alike = startAlike(all);
    check(origin, alike);
    const clone = cases.nextOf(origin, (now) => {
      git(now, ["multi-pack-index", "write"]);
      const clone = init();
      writeFileSync(join(clone, ".git/objects/info/alternates"), `${join(now, ".git/objects")}\n`);
      return clone;
    });
    check(clone, alike);
    const texts = new Map(
      Array.from({ length: 1500 }, (_, i) => `${i}`).map((text) => [
        createHash("sha1").update(`blob ${text.length}\0${text}`).digest("hex"),
        text,
      ]),
    );
    const blobs = startAlike([...texts.keys()].sort()).map(
      (id) => `blob\ndata ${texts.get(id)!.length}\n${texts.get(id)}\n`,
    );
    const loose = cases.kept(() => {
      const dir = init();
      git(dir, ["fast-import", "--quiet"], blobs.join("")); // so few are unpacked
      return dir;
    });
    const ids = line(loose, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n");
    expect([ids.length, line(loose, "count-objects").split(" ")[0]]).toEqual([blobs.length, String(blobs.length)]);
    check(loose, ids);
  });

  it.each(["auto", "9", "no", "40", "4"])("reads core.abbrev %s, from the repository or the environment", (value) => {
    const { dir, id } = cases.kept(() => {
      const dir = init();
      return { dir, id: commit(dir, history(6, 3))[0]! };
    });
    const env = { ...ENV, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.abbrev", GIT_CONFIG_VALUE_0: value };
    expect(new GitRepository({ root: dir, env }).shortIdSync(id)).toBe(short(dir, id, "-c", `core.abbrev=${value}`));
    const configured = cases.nextOf(dir, (now) => {
      git(now, ["config", "core.abbrev", value]);
      return now;
    });
    expect(new GitRepository({ root: configured, env: ENV }).shortIdSync(id)).toBe(short(configured, id));
  });

  it("gives that of the id asked where objects are replaced", () => {
    const { dir, ids } = cases.kept(() => {
      const dir = init();
      const ids = commit(dir, history(6, 3));
      git(dir, ["replace", ids[0]!, ids[1]!]);
      return { dir, ids };
    });
    const repository = new GitRepository({ root: dir, env: ENV });
    expect(repository.shortIdSync(ids[0]!)).toBe(short(dir, ids[0]!));
    expect(repository.shortIdSync("HEAD")).toBe(short(dir, "HEAD"));
  });

  it("gives that of a name, by the refs the environment names too", async () => {
    const { dir, revisions, bare } = cases.kept(() => {
      const dir = init();
      const id = commit(dir, history(6, 3))[0]!;
      git(dir, ["tag", "-a", "v1", "-m", "v1", id]);
      const revisions = ["HEAD", "v1", "v1^{}", "main~1", "HEAD:", "gone", ""];
      const bare = init("--bare");
      return { dir, revisions, bare };
    });
    for (const env of [ENV, ...(gitIs(56) ? [{ ...ENV, GIT_REFERENCE_BACKEND: `files://${bare}` }] : [])]) {
      const expected = revisions.map((revision) => {
        const said = cases.askSync(dir, ["rev-parse", "--short", "--verify", "-q", revision], env);
        return said.out.toString().trim() || null;
      });
      const repository = new GitRepository({ root: dir, env });
      expect(revisions.map((revision) => repository.shortIdSync(revision))).toEqual(expected);
      expect(repository.shortIdsSync(revisions)).toEqual(expected);
      expect(await repository.shortIds([...revisions, ...revisions])).toEqual([...expected, ...expected]);
      expect(repository.shortIdsSync([])).toEqual([]);
    }
  });

  it.skipIf(isWindows || isRoot)("tells of a list which one hangs on a folder that cannot be read", () => {
    const { dir, ids } = cases.copied(
      cases.kept(() => {
        const dir = init();
        const ids = ["1", "2", "3"].map((text) => git(dir, ["hash-object", "-w", "--stdin"], text).toString().trim());
        return { dir, ids };
      }),
    );
    const folder = join(dir, ".git/objects", ids[1]!.slice(0, 2));
    chmodSync(folder, 0);
    const repository = new GitRepository({ root: dir, env: ENV });
    const told = [repository.shortIdsSync([...ids, ids[1]!]), repository.shortIdSync(ids[1]!)];
    chmodSync(folder, 0o755);
    expect(told).toEqual([[ids[0]!.slice(0, 7), undefined, ids[2]!.slice(0, 7), undefined], null]);
  });

  it.skipIf(isWindows || isRoot)("tells of each of a list what it does alone, one's object not to be opened", () => {
    const { dir, ids } = cases.copied(
      cases.kept(() => {
        const dir = init();
        const tree = git(dir, ["mktree"], "").toString().trim();
        const ids: string[] = [];
        for (const text of ["1", "2", "3"]) {
          ids.push(line(dir, "commit-tree", tree, "-m", text, ...ids.slice(-1).flatMap((id) => ["-p", id])));
        }
        git(dir, ["update-ref", "refs/heads/main", ids[2]!]);
        return { dir, ids };
      }),
    );
    const [first = "", second = "", head = ""] = ids;
    chmodSync(join(dir, ".git/objects", head.slice(0, 2), head.slice(2)), 0);
    const repository = new GitRepository({ root: dir, env: ENV });
    const told = new Map([
      ["HEAD~1", undefined], // the one that reads HEAD's commit
      [first, first],
      [second.slice(0, 10), second],
      ["1111111", null],
      ["HEAD", head],
    ]);
    for (const [name, id] of told) {
      const said = cases.askSync(dir, ["rev-parse", "--short", "--verify", "-q", name], ENV).out.toString().trim();
      expect([name, id?.slice(0, 7) ?? ""]).toEqual([name, said]);
      expect([name, repository.shortIdSync(name)]).toEqual([name, id?.slice(0, 7) ?? null]);
    }
    for (const names of [[...told.keys()], [...told.keys()].reverse()]) {
      const ids = names.map((name) => told.get(name));
      expect(repository.resolveSync(names)).toEqual(ids);
      expect(repository.shortIdsSync(names)).toEqual(ids.map((id) => id && id.slice(0, 7)));
      const read = ids.map((id) => (id === head ? undefined : id));
      expect(repository.readSync(names)!.map((object) => object && object.id)).toEqual(read);
    }
  });

  describe("in one repository", () => {
    const asked = () =>
      cases.shared("short ids", () => {
        const dir = init();
        return { dir, id: commit(dir, history(8, 3))[0]! };
      });

    it.each([
      [{ GIT_REPLACE_REF_BASE: "refs/other/" }],
      [{ GIT_REPLACE_REF_BASE: "refs/other/", GIT_NO_REPLACE_OBJECTS: "1" }],
      [{ GIT_ATTR_SOURCE: "HEAD" }],
      [{ GIT_BASENAME_FACTOR: "0.2" }],
    ])("gives the same in the environment %j", (set) => {
      const { dir, id } = asked();
      const env = { ...ENV, ...set };
      const expected = git(dir, ["rev-parse", "--short", id], undefined, env).toString().trim();
      expect(new GitRepository({ root: dir, env }).shortIdSync(id)).toBe(expected);
    });
  });

  it("gives null for no full id and for a core.abbrev git refuses", async () => {
    const { dir, id } = cases.copied(
      cases.kept(() => {
        const dir = init();
        return { dir, id: commit(dir, history(7, 3))[0]! };
      }),
    );
    const config = readFileSync(join(dir, ".git/config"), "utf8");
    const abbreviates = (value: string) =>
      writeFileSync(join(dir, ".git/config"), `${config}[core]\n\tabbrev = ${value}\n`);
    expect(new GitRepository({ root: dir, env: ENV }).shortIdSync(id.slice(1))).toBeNull();
    const refused = async (env: typeof ENV) =>
      cases.keepAnswers(async () => {
        for (const [length, arg] of [
          [undefined, "--short"],
          [12, "--short=12"],
        ] as const) {
          expect(cases.askSync(dir, ["rev-parse", arg, id], env).code, arg).not.toBe(0);
          expect(new GitRepository({ root: dir, env }).shortIdSync(id, { length }), arg).toBeNull();
          expect(new GitRepository({ root: dir, env }).shortIdsSync([id], { length }), arg).toBeNull();
        }
      });
    for (const value of ["2", "0", "08", "09", "x"]) {
      abbreviates(value);
      await refused(ENV);
    }
    // one git refuses before the one that counts
    abbreviates("10");
    const file = join(dir, "global");
    writeFileSync(file, "[core]\n\tabbrev = 2\n");
    await refused({ ...ENV, GIT_CONFIG_GLOBAL: file });
    const keys = { GIT_CONFIG_KEY_0: "core.abbrev", GIT_CONFIG_KEY_1: "core.abbrev" };
    await refused({ ...ENV, ...keys, GIT_CONFIG_COUNT: "2", GIT_CONFIG_VALUE_0: "2", GIT_CONFIG_VALUE_1: "10" });
  });
});
