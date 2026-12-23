/** GitRepository.mergeTree against git merge-tree --write-tree, which merges the commits of all rows in one process. */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { deflateSync } from "node:zlib";

import type { GitMergeTreeOptions } from "fast-fs-hash";
import { GitRepository, GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { BOTH_FORMATS, GitCases } from "./_git-cases";
import { dataOf, imported } from "./_git-import";
import { gitIs } from "./_git-version";
import type { Env } from "./_run-git";
import { askGitSync, readGit } from "./_run-git";

/** A file's text, or with its mode; of a submodule, its commit's id. */
type File = string | readonly [mode: string, content: string | Buffer];
type Tree = Readonly<Record<string, File>>;
type Merge = readonly [base: Tree, ours: Tree, theirs: Tree];

interface Told {
  readonly tree: string;
  readonly conflicts: string[];
}

const CASES = new GitCases("git-merge-tree");
const LINK = "120000";
const EXEC = "100755";
const MODULE = "160000";
const ID_A = "a".repeat(40);
const ID_B = "b".repeat(40);

const lines = (over: Readonly<Record<number, string>> = {}, name = "line"): string =>
  Array.from({ length: 12 }, (_, i) => `${over[i] ?? `${name} ${i}`}\n`).join("");
const TEXT = lines();
const OURS = lines({ 5: "ours" });
const THEIRS = lines({ 5: "theirs" });
const OTHER = lines({}, "other");
const NEARLY = lines({ 11: "end" });

const ANSWERED: Readonly<Record<string, Merge>> = {
  "files changed apart": [
    { a: "1", "d/b": "1", "d/e/c": "1" },
    { a: "2", "d/b": "1", "d/e/c": "1" },
    { a: "1", "d/b": "1", "d/e/c": "2" },
  ],
  "texts changed apart in one file": [{ "d/f": TEXT }, { "d/f": lines({ 1: "x" }) }, { "d/f": lines({ 9: "y" }) }],
  "a text in conflict": [{ "d/f": TEXT }, { "d/f": OURS }, { "d/f": THEIRS }],
  "conflicts in several folders": [
    { "a.b": TEXT, "a/f": TEXT, a0: TEXT },
    { "a.b": OURS, "a/f": OURS, a0: OURS },
    { "a.b": THEIRS, "a/f": THEIRS, a0: THEIRS },
  ],
  "our side as the base": [{ f: "1" }, { f: "1" }, { f: "2" }],
  "their side as the base": [{ f: "1" }, { f: "2" }, { f: "1" }],
  "both sides alike": [{ f: "1" }, { f: "2" }, { f: "2" }],
  "a folder added by each": [{ f: "1" }, { f: "1", "a/x": "1" }, { f: "1", "b/x": "2" }],
  "one folder added by both, with files of their own": [{ f: "1" }, { f: "1", "a/x": "1" }, { f: "1", "a/y": "2" }],
  "a folder deleted by one": [{ f: "1", "a/x": "1", "a/y": "1" }, { f: "1" }, { f: "2", "a/x": "1", "a/y": "1" }],
  "a folder emptied by the two together": [
    { f: "1", "a/b/x": "1", "a/b/y": "2" },
    { f: "1", "a/b/x": "1" },
    { f: "1", "a/b/y": "2" },
  ],
  "everything deleted by the two together": [{ x: "1", y: "2" }, { x: "1" }, { y: "2" }],
  "a folder changed alike by both, a file of it deleted": [
    { "d/f": TEXT, "d/g": "1", h: "1" },
    { "d/g": "1", n: OTHER, h: "1" },
    { "d/g": "1", h: "2" },
  ],
  "a file deleted by both": [{ f: "1", g: TEXT }, { f: "1", a: "2" }, { f: "3" }],
  "a folder deleted by both": [{ f: "1", "d/g": TEXT }, { f: "1", a: "2" }, { f: "3" }],
  "a mode changed by one, the text by the other": [{ f: TEXT }, { f: [EXEC, TEXT] }, { f: OURS }],
  "a mode changed by one with its text, the text by the other": [{ f: TEXT }, { f: OURS }, { f: [EXEC, THEIRS] }],
  "a mode changed by one, the bytes of a binary by the other": [{ f: "a\0" }, { f: [EXEC, "a\0"] }, { f: "b\0" }],
  "a mode changed by both, and their texts": [{ f: TEXT }, { f: [EXEC, OURS] }, { f: [EXEC, THEIRS] }],
  "a mode changed by one, one text on both": [{ f: TEXT }, { f: [EXEC, OURS] }, { f: OURS }],
  "a file we deleted and they changed": [
    { "d/f": TEXT, g: "1" },
    { g: "1", h: "2" },
    { "d/f": THEIRS, g: "1" },
  ],
  "a file we changed and they deleted": [
    { "d/f": TEXT, g: "1" },
    { "d/f": OURS, g: "1" },
    { g: "1", h: OTHER },
  ],
  "a symlink we deleted and they changed": [{ l: [LINK, "a"], g: "1" }, { g: "1" }, { l: [LINK, "b"], g: "1" }],
  "a file both added": [{ g: "1" }, { g: "1", f: OURS }, { g: "1", f: THEIRS }],
  "a file both added alike": [{ g: "1" }, { g: "2", f: TEXT }, { g: "1", f: TEXT }],
  "a file renamed by one, as it was on the other": [
    { f: TEXT, g: "1" },
    { "d/n": TEXT, g: "1" },
    { f: TEXT, g: "2" },
  ],
  "a symlink and a submodule changed by one": [
    { l: [LINK, "a"], m: [MODULE, ID_A], g: "1" },
    { l: [LINK, "b"], m: [MODULE, ID_B], g: "1" },
    { l: [LINK, "a"], m: [MODULE, ID_A], g: "2" },
  ],
  "a file made a folder by one": [
    { a: "1", g: "1" },
    { "a/b": "1", g: "1" },
    { a: "1", g: "2" },
  ],
  "a folder made a file by one": [
    { "a/b": "1", g: "1" },
    { a: "2", g: "1" },
    { "a/b": "1", g: "2" },
  ],
  "names that sort by a folder's slash": [
    { "a/x": "1", "a.b": "1", "a-b": "1" },
    { "a/x": "2", "a.b": "1", "a-b": "1", a0: "1" },
    { "a/x": "1", "a/y": "1", "a.b": "1", "a-b": "2", "a,b": "1" },
  ],
};

/** What git answers by more than a merge of texts, or cannot be told. */
const NULLS: Readonly<Record<string, Merge>> = {
  "a file renamed by us and changed by them": [{ f: TEXT }, { n: TEXT }, { f: THEIRS }],
  "a file renamed by them and changed by us": [{ f: TEXT }, { f: OURS }, { "d/n": NEARLY }],
  "a file renamed by one and deleted by the other": [{ f: TEXT, g: "1" }, { n: TEXT, g: "1" }, { g: "1" }],
  "a folder moved by one and deleted by the other": [{ "d/f": TEXT, g: "1" }, { "e/f": TEXT, g: "1" }, { g: "1" }],
  "a file renamed by one, its folder changed alike by both": [
    { "d/f": TEXT, "d/g": "1", h: "1" },
    { "d/g": "1", n: TEXT, h: "1" },
    { "d/g": "1", h: "2" },
  ],
  "a file renamed by one, a folder in its place on both": [
    { f: TEXT, h: "1" },
    { "f/in": "1", n: TEXT, h: "1" },
    { "f/in": "1", h: "2" },
  ],
  "a file renamed onto one the other added": [
    { f: TEXT, g: "1" },
    { n: NEARLY, g: "1" },
    { f: TEXT, n: OTHER, g: "1" },
  ],
  "a file added in a folder the other deleted": [
    { "d/f": TEXT, g: "1" },
    { g: "1" },
    { "d/f": TEXT, "d/n": "1", g: "1" },
  ],
  "a folder added in one the other deleted": [
    { "d/f": TEXT, g: "1" },
    { "d/f": TEXT, "d/e/n": "1", g: "1" },
    { g: "1" },
  ],
  "a file against a folder, both added": [{ g: "1" }, { g: "1", a: "1" }, { g: "1", "a/b": "1" }],
  "a file made a folder by one and changed by the other": [{ a: "1" }, { "a/b": "1" }, { a: "2" }],
  "a folder made a file by one and changed by the other": [{ "a/b": "1" }, { a: "1" }, { "a/b": "2" }],
  "a file made a symlink by one and changed by the other": [{ f: TEXT }, { f: [LINK, "a"] }, { f: THEIRS }],
  "a symlink changed by both": [{ l: [LINK, "a"] }, { l: [LINK, "b"] }, { l: [LINK, "c"] }],
  "a symlink added by both": [{ g: "1" }, { g: "1", l: [LINK, "b"] }, { g: "1", l: [LINK, "c"] }],
  "a submodule changed by both": [{ m: [MODULE, ID_A] }, { m: [MODULE, ID_B] }, { m: [MODULE, "c".repeat(40)] }],
  "a submodule changed by one and deleted by the other": [
    { m: [MODULE, ID_A], g: "1" },
    { m: [MODULE, ID_B], g: "1" },
    { g: "1" },
  ],
  "a file added by both, one of them a program": [{ g: "1" }, { g: "1", f: TEXT }, { g: "1", f: [EXEC, TEXT] }],
  "a binary file changed by both": [{ f: "a\0" }, { f: "b\0" }, { f: "c\0" }],
};

const quoted = (name: string): Buffer =>
  Buffer.from(`"${name.replace(/[^ -~]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`);

/** Commits the three trees of each of `merges`, both sides on their base; the commits' ids. A name's characters are
 *  its bytes. `loose`: each object a file of its own. */
function commits(
  dir: string,
  merges: readonly Merge[],
  loose = false,
): (readonly [base: string, ours: string, theirs: string])[] {
  const width = CASES.git(dir, "rev-parse", "--show-object-format") === "sha256" ? 64 : 40;
  const parts = merges.flatMap((merge, i) =>
    merge.flatMap((tree, side) => [
      side === 0 ? "reset refs/heads/rows\n\n" : "",
      `commit refs/heads/rows\nmark :${i * 3 + side + 1}\ncommitter a <a@b.c> 1700000000 +0000\ndata 0\n`,
      side === 0 ? "" : `from :${i * 3 + 1}\n`,
      "deleteall\n",
      ...Object.entries(tree).flatMap(([name, file]) => {
        const [mode, content] = typeof file === "string" ? ["100644", file] : file;
        return mode === MODULE
          ? [`M ${mode} ${String(content).padEnd(width, "0")} `, quoted(name), "\n"]
          : [`M ${mode} inline `, quoted(name), "\n", ...dataOf(content)];
      }),
      `\nget-mark :${i * 3 + side + 1}\n`,
    ]),
  );
  const ids = imported(dir, parts, { env: CASES.env, loose }, loose ? 1000 : 0);
  return merges.map((_, i) => [ids[i * 3]!, ids[i * 3 + 1]!, ids[i * 3 + 2]!]);
}

/** What git says of each two sides. */
function gits(
  dir: string,
  asked: readonly (readonly [ours: string, theirs: string])[],
  options: string[] = [],
): Told[] {
  const args = ["merge-tree", "--write-tree", "--stdin", "--name-only", "--no-messages", ...options];
  const input = asked.map((sides) => `${sides.join(" ")}\n`).join("");
  const parts = readGit(dir, args, { env: CASES.env, input }).toString("latin1").split("\0");
  let at = 0;
  return asked.map(() => {
    const end = parts.indexOf("", at + 2);
    const told = { tree: parts[at + 1]!, conflicts: parts.slice(at + 2, end) };
    at = end + 1;
    return told;
  });
}

/** What git says of one merge, by `args` in the environment `env`; null where it fails. */
function git(dir: string, args: readonly string[], env: Env = CASES.env): Told | null {
  const all = ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", ...args];
  const [tree, ...conflicts] = askGitSync(dir, all, { env }).out.toString().split("\0");
  return tree === "" ? null : { tree: tree!, conflicts: conflicts.slice(0, -1) };
}

const setting = (key: string, value: string): Env => ({
  ...CASES.env,
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: key,
  GIT_CONFIG_VALUE_0: value,
});

/** The files of the objects of `dir`, from their folder. */
const objectFiles = (dir: string): string[] => {
  const folder = join(dir, ".git", "objects");
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();
};

/** Always the same numbers below 1 for a seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 8) / 0x800000;
  };
}

/** A small tree and two changed copies of it. */
function randomMerge(next: () => number): Merge {
  const int = (below: number): number => Math.floor(next() * below);
  const name = (): string => ["", "d/", "d/e/", "k/"][int(4)]! + "abcdefgh"[int(8)]!;
  const content = (kind: string): string => Array.from({ length: 8 }, (_, i) => `${kind}${i}\n`).join("");
  const base = Object.fromEntries(Array.from({ length: 7 }, () => [name(), content(`w${int(9)} `)]));
  const edited = (): Tree => {
    const tree = new Map<string, File>(Object.entries(base));
    for (let i = 1 + int(4); i > 0; --i) {
      const names = [...tree.keys()];
      const one = names[int(names.length)] ?? "a";
      const was = tree.get(one) ?? "";
      const text = typeof was === "string" ? was : String(was[1]);
      const kind = int(10);
      if (kind < 5) {
        tree.set(one, text.replace(`${int(8)}\n`, `${int(3)} changed\n`));
      } else if (kind === 5) {
        tree.delete(one);
      } else if (kind === 6) {
        tree.set(one, [EXEC, text]);
      } else {
        const added = name();
        if (!names.some((other) => other.startsWith(`${added}/`))) {
          tree.set(added, content(`n${int(99)} `));
        }
      }
    }
    return Object.fromEntries(tree);
  };
  return [base, edited(), edited()];
}

describe.skipIf(!gitIs(45))("GitRepository.mergeTree", () => {
  afterAll(() => CASES.clean());

  describe.each(BOTH_FORMATS)("in %s", (_, init) => {
    const rows = Object.entries(ANSWERED);
    const nulls = Object.entries(NULLS);
    const next = random(507);
    const drawn = Array.from({ length: 150 }, () => randomMerge(next));
    let repository: GitRepository;
    let ids: ReturnType<typeof commits> = [];
    let plain: Told[] = [];
    let favored: Told[] = [];

    beforeAll(() => {
      const dir = CASES.repo({}, ...init);
      ids = commits(dir, [...rows.map(([, merge]) => merge), ...drawn, ...nulls.map(([, merge]) => merge)]);
      const asked = ids.map(([, ours, theirs]) => [ours, theirs] as const).slice(0, rows.length + drawn.length);
      plain = gits(dir, asked);
      favored = gits(dir, asked, ["-X", "theirs"]);
      repository = new GitRepository({ root: dir, env: CASES.env });
    });

    it.each(rows.map(([name], i) => [name, i] as const))("is git's: %s", async (_name, i) => {
      const [base, ours, theirs] = ids[i]!;
      expect(await repository.mergeTree(ours, theirs)).toEqual(plain[i]);
      expect(repository.mergeTreeSync(ours, theirs, { favor: "theirs" })).toEqual(favored[i]);
      expect(repository.mergeTreeSync(ours, theirs, { base })).toEqual(plain[i]);
    });

    it.each(nulls.map(([name], i) => [name, i] as const))("is null: %s", (_name, i) => {
      const [, ours, theirs] = ids[rows.length + drawn.length + i]!;
      expect(repository.mergeTreeSync(ours, theirs)).toBeNull();
      expect(repository.mergeTreeSync(ours, theirs, { favor: "theirs" })).toBeNull();
    });

    it("is git's or null for random trees", () => {
      const told = drawn.map((_merge, i) =>
        repository.mergeTreeSync(ids[rows.length + i]![1], ids[rows.length + i]![2]),
      );
      expect(told).toEqual(told.map((got, i) => got && plain[rows.length + i]));
      expect(told.filter((got) => got !== null).length).toBeGreaterThan(60);
      expect(told.filter((got) => got !== null && got.conflicts.length > 0).length).toBeGreaterThan(10);
    });

    it("writes the files git writes, where asked", () => {
      const [mine, gitsOwn] = [CASES.repo({}, ...init), CASES.repo({}, ...init)];
      const all = [...rows.map(([, merge]) => merge), ...drawn];
      expect(commits(mine, all)).toEqual(commits(gitsOwn, all));
      const before = objectFiles(mine);
      const writer = new GitRepository({ root: mine, env: CASES.env });
      const asked = ids.slice(0, all.length).map(([, ours, theirs]) => [ours, theirs] as const);
      const told = asked.map(([ours, theirs]) => writer.mergeTreeSync(ours, theirs, { write: true }));
      expect(told).toEqual(told.map((got, i) => got && plain[i]));
      const answered = asked.filter((_, i) => told[i] !== null);
      gits(gitsOwn, answered);
      expect(objectFiles(mine)).toEqual(objectFiles(gitsOwn));
      expect(objectFiles(mine).length).toBeGreaterThan(before.length + answered.length);
      expect(CASES.git(mine, "fsck", "--full", "--no-dangling")).toBe("");
    });
  });

  describe("of a repository with names, a config and attributes", () => {
    const composed = String.fromCharCode(0xe9);
    const decomposed = `e${String.fromCharCode(0x301)}`;
    let dir = "";
    let base = "";
    let ours = "";
    let theirs = "";
    let clean = "";

    beforeAll(() => {
      dir = CASES.repo({});
      const all: Merge[] = [
        [{ f: TEXT }, { f: OURS }, { f: THEIRS }],
        [{ f: TEXT }, { f: OURS }, { f: lines({ 0: "clean" }) }],
      ];
      const [marked, cleanly] = commits(dir, all);
      [base, ours, theirs] = marked!;
      clean = cleanly![2];
      const names = { o: ours, t: theirs, c: clean, "-dash": ours, [composed]: ours };
      const input = Object.entries(names).map(([name, id]) => `create refs/heads/${name} ${id}\n`);
      CASES.gitIn(dir, input.join(""), "update-ref", "--stdin");
    });

    const open = (env: Env = CASES.env, root = dir): GitRepository => new GitRepository({ root, env });

    it("labels the markers with the names as given, whatever they are", () => {
      for (const name of ["o", "o~0", "refs/heads/o", ours, ours.slice(0, 12), composed, decomposed]) {
        expect([name, open().mergeTreeSync(name, "t")]).toEqual([name, git(dir, [name, "t"])]);
      }
      expect(open().mergeTreeSync("-dash", "t")).toEqual(git(dir, ["--", "-dash", "t"]));
      expect(open().mergeTreeSync("o", "t")?.tree).not.toBe(open().mergeTreeSync("-dash", "t")?.tree);
    });

    it("takes trees where the base is given, and none where it is not", () => {
      const trees = [base, ours, theirs].map((commit) => CASES.git(dir, "rev-parse", `${commit}^{tree}`));
      const asked = [`--merge-base=${trees[0]}`, trees[1]!, trees[2]!];
      expect(open().mergeTreeSync(trees[1]!, trees[2]!, { base: trees[0] })).toEqual(git(dir, asked));
      expect(git(dir, asked)?.conflicts).toEqual(["f"]);
      expect(open().mergeTreeSync(trees[1]!, "t")).toBeNull();
      expect(git(dir, [trees[1]!, "t"])).toBeNull();
      expect(open().mergeTreeSync(CASES.git(dir, "rev-parse", "o:f"), "t", { base })).toBeNull();
    });

    it.each([
      ["merge.renames", "false"],
      ["merge.renames", "copies"],
      ["merge.directoryRenames", "true"],
      ["merge.conflictStyle", "merge"],
      ["merge.verbosity", "5"],
      ["diff.algorithm", "myers"],
      ["diff.indentHeuristic", "true"],
      ["diff.context", "no number"],
    ])("is git's under %s=%s", (key, value) => {
      const env = setting(key, value);
      expect(open(env).mergeTreeSync("o", "t")).toEqual(git(dir, ["o", "t"], env));
      expect(open(env).mergeTreeSync("o", "t")).not.toBeNull();
    });

    it.each([
      ["merge.renames", "word"],
      ["merge.renormalize", "word"],
      ["merge.renameLimit", "word"],
      ["merge.verbosity", "word"],
      ["merge.conflictStyle", "Merge"],
      ["diff.renames", "word"],
      ["diff.renameLimit", "word"],
      ["remote.r.promisor", "word"],
      ["core.hooksPath", "~nobody-here/x"],
    ])("is null where git fails on %s=%s", (key, value) => {
      const env = setting(key, value);
      expect(git(dir, ["o", "c"], env)).toBeNull();
      expect(open(env).mergeTreeSync("o", "c")).toBeNull();
    });

    it.each(["-1", "6"])("is null under merge.verbosity=%s, on which git ends by an assertion", (value) => {
      expect(open(setting("merge.verbosity", value)).mergeTreeSync("o", "c")).toBeNull();
    });

    it.each([
      ['merge "foo"', "driver"],
      ['merge "foo"', "name"],
      ['merge "foo"', "recursive"],
      ["merge", "default"],
    ])("is null where git fails on [%s] %s with no value", (section, key) => {
      const path = join(dir, ".git", "bare-key");
      writeFileSync(path, `[${section}]\n\t${key}\n`);
      const env = { ...CASES.env, GIT_CONFIG_GLOBAL: path };
      expect(git(dir, ["o", "c"], env)).toBeNull();
      expect(open(env).mergeTreeSync("o", "c")).toBeNull();
    });

    it("is null for merge=text under a driver of that name", () => {
      CASES.puts(dir, { ".gitattributes": "f merge=text\n" });
      const told = ["driver", "name"].map((key) => open(setting(`merge.text.${key}`, "true")).mergeTreeSync("o", "c"));
      const other = open(setting("merge.other.driver", "true")).mergeTreeSync("o", "c");
      expect(git(dir, ["o", "c"], setting("merge.text.driver", "true"))).not.toEqual(other);
      expect(told).toEqual([null, null]);
      expect(other).toEqual(git(dir, ["o", "c"]));
      rmSync(join(dir, ".gitattributes"));
    });

    it("is null under a config that has git write another text", () => {
      const told = (key: string, value: string, side: string) => open(setting(key, value)).mergeTreeSync("o", side);
      expect(["diff3", "zdiff3"].map((style) => told("merge.conflictStyle", style, "t"))).toEqual([null, null]);
      expect(told("merge.conflictStyle", "diff3", "c")).toEqual(git(dir, ["o", "c"]));
      expect(told("merge.renormalize", "true", "c")).toBeNull();
      expect(told("merge.default", "text", "c")).toBeNull();
    });

    it("reads the attributes of the work tree, and none of the trees or the index", () => {
      const at = join(dir, ".gitattributes");
      const answers = (attributes: string, side = "t") => {
        CASES.puts(dir, { ".gitattributes": `f ${attributes}\n` });
        return [open().mergeTreeSync("o", side), git(dir, ["o", side])] as const;
      };
      const sizes = ["=12", "=012", "=+9", "=12abc", "=-3", "=0", "=", ""].map((is) => `conflict-marker-size${is}`);
      for (const attributes of [...sizes, "-conflict-marker-size", "merge", "merge=text", "!merge"]) {
        const [got, wanted] = answers(attributes);
        expect([attributes, got]).toEqual([attributes, wanted]);
        expect(got).not.toBeNull();
      }
      for (const attributes of ["-merge", "binary", "merge=union", "merge=set", "conflict-marker-size=99999"]) {
        expect([attributes, answers(attributes, "c")[0]]).toEqual([attributes, null]);
      }
      CASES.git(dir, "add", ".gitattributes");
      rmSync(at);
      expect(open().mergeTreeSync("o", "t")).toEqual(git(dir, ["o", "t"]));
      rmSync(join(dir, ".git", "index"));
    });

    it("writes nothing, in the repository or beside it", async () => {
      const files = () =>
        readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
          const path = join(entry.parentPath, entry.name);
          return `${path} ${statSync(path).mtimeMs}`;
        });
      const before = files();
      await open().mergeTree("o", "t");
      await open().mergeTree("o", "c", { base });
      expect(files()).toEqual(before);
    });

    it("refuses what is no revision and another favor", async () => {
      const repository = open();
      const wrong = [
        [1, "t"],
        ["o", undefined],
        ["o", "t", { base: 1 }],
        ["o", "t", { favor: "ours" }],
        ["o", "t", { write: 1 }],
      ];
      const merge = repository.mergeTree.bind(repository);
      const mergeSync = repository.mergeTreeSync.bind(repository);
      for (const args of wrong) {
        await expect(Reflect.apply(merge, undefined, args)).rejects.toThrow(TypeError);
        expect(() => Reflect.apply(mergeSync, undefined, args)).toThrow(TypeError);
      }
    });
  });

  describe("for trees git would write otherwise", () => {
    const NO_ID = "0".repeat(40);
    type Raw = readonly (readonly [mode: string, name: string, id: string])[];
    let dir = "";
    let repository: GitRepository;
    let x = "";
    let y = "";
    let empty = "";

    /** The id of a tree of just these entries, in this order. */
    const raw = (entries: Raw): string => {
      const body = Buffer.concat(
        entries.flatMap(([mode, name, id]) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]),
      );
      const bytes = Buffer.concat([Buffer.from(`tree ${body.length}\0`), body]);
      const id = createHash("sha1").update(bytes).digest("hex");
      const folder = join(dir, ".git", "objects", id.slice(0, 2));
      mkdirSync(folder, { recursive: true });
      const path = join(folder, id.slice(2));
      if (!existsSync(path)) {
        writeFileSync(path, deflateSync(bytes)); // git's own is read-only
      }
      return id;
    };
    const merged = (base: Raw, ours: Raw, theirs: Raw) => {
      const [from, left, right] = [raw(base), raw(ours), raw(theirs)];
      return {
        got: repository.mergeTreeSync(left, right, { base: from }),
        wanted: () => git(dir, [`--merge-base=${from}`, left, right]),
      };
    };

    beforeAll(() => {
      dir = CASES.repo({});
      repository = new GitRepository({ root: dir, env: CASES.env });
      const blob = (data: string): string => CASES.gitIn(dir, data, "hash-object", "-w", "--stdin").trim();
      x = blob("x\n");
      y = blob("y\n");
      empty = raw([]);
    });

    it("gives the id of today's modes for old ones at the root, whichever side is the base", () => {
      const old: Raw = [["100664", "a", x]];
      const other: Raw = [["100644", "b", x]];
      for (const [base, ours, theirs] of [
        [old, old, old],
        [other, other, old],
        [other, old, other],
        [other, old, old],
      ] as const) {
        const { got, wanted } = merged(base, ours, theirs);
        expect(got).toEqual(wanted());
        expect(got).toEqual({ tree: raw([["100644", "a", x]]), conflicts: [] });
      }
    });

    it("is null where it would take a folder with old modes, or an empty one, by its id", () => {
      const old = raw([["100600", "a", x]]);
      const more = raw([["100600", "a", x], ["100600", "e", y]]); // prettier-ignore
      const holds = raw([["40000", "n", empty]]);
      const file: Raw = [["100644", "c", x]];
      expect(
        merged(
          [
            ["100644", "a", x],
            ["40000", "b", old],
          ],
          [["40000", "b", old]],
          [
            ["100644", "a", x],
            ["40000", "b", more],
          ],
        ).got,
      ).toBeNull();
      expect(merged(file, file, [...file, ["40000", "n", empty]]).got).toBeNull();
      expect(merged(file, file, [...file, ["40000", "n", holds]]).got).toBeNull();
      expect(merged(file, [...file, ["40000", "n", more]], [...file, ["40000", "n", more]]).got).toBeNull();
    });

    it("is null where git goes below a folder taken for what its side lacks, and writes old modes there anew", () => {
      const deep = raw([["40000", "in", raw([["100664", "a", y]])]]);
      const file: Raw = [["100644", "c", x]];
      const added: Raw = [["40000", "n", deep]];
      expect(merged(file, [["100644", "c", y]], added).got).toBeNull();
      const beside = merged(file, [["100644", "c", y]], [...file, ...added]);
      expect(beside.got).toEqual(beside.wanted());
      expect(beside.got).not.toBeNull();
    });

    it("is null for a root out of order, with a name twice or an entry of no id", () => {
      const good: Raw = [
        ["100644", "a", x],
        ["100644", "b", x],
      ];
      for (const bad of [
        [
          ["100644", "b", x],
          ["100644", "a", x],
        ],
        [
          ["100644", "a", x],
          ["100644", "a", y],
        ],
        [
          ["100644", "a", x],
          ["100644", "a.b", x],
          ["40000", "a", raw(good)],
        ],
        [
          ["40000", "a", raw(good)],
          ["100644", "a.b", x],
        ],
        [
          ["100644", "a", x],
          ["100644", "b", NO_ID],
        ],
      ] as const) {
        expect(merged(good, good, bad).got).toBeNull();
        expect(merged(good, bad, good).got).toBeNull();
        expect(merged(good, bad, bad).got).toBeNull();
        expect(merged(bad, good, good).got).toBeNull();
      }
    });
  });

  it("is null where a rename hangs on what a diff driver says of a file, which git does not ask", () => {
    const dir = CASES.repo({ ".gitattributes": "* diff=foo\n" });
    const [three] = commits(dir, [[{ f: TEXT }, { n: TEXT.replaceAll("\n", "\r\n") }, { f: THEIRS }]]);
    const [, ours, theirs] = three!;
    CASES.git(dir, "config", "diff.foo.binary", "true");
    expect(git(dir, [ours, theirs])?.conflicts).toEqual(["n"]);
    expect(new GitRepository({ root: dir, env: CASES.env }).mergeTreeSync(ours, theirs)).toBeNull();
  });

  describe("with write", () => {
    let dir = "";
    let ids: ReturnType<typeof commits> = [];
    let before: string[] = [];

    beforeEach(() => {
      dir = CASES.repo({});
      ids = commits(dir, [
        [{ "d/f": TEXT }, { "d/f": OURS }, { "d/f": THEIRS }],
        [
          { f: TEXT, z: "a\0" },
          { f: OURS, z: "b\0" },
          { f: THEIRS, z: "c\0" },
        ],
      ]);
      before = objectFiles(dir);
    });

    const merge = (row: number, options?: GitMergeTreeOptions, key = "core.x", value = "") =>
      new GitRepository({ root: dir, env: setting(key, value) }).mergeTreeSync(ids[row]![1], ids[row]![2], options);
    const added = () => objectFiles(dir).filter((name) => !before.includes(name));

    it("writes a text with markers and the folders above it, which the next read finds", async () => {
      const repository = new GitRepository({ root: dir, env: CASES.env });
      const merged = await repository.mergeTree(ids[0]![1], ids[0]![2], { write: true });
      expect(merged).toEqual(merge(0));
      expect(added()).toHaveLength(3);
      expect(repository.readSync([`${merged!.tree}:d/f`])?.[0]?.data.toString()).toBe(
        CASES.git(dir, "cat-file", "-p", `${merged!.tree}:d/f`).concat("\n"),
      );
    });

    it("makes young what is there in place of writing it", () => {
      merge(0, { write: true });
      const there = added().map((name) => join(dir, ".git", "objects", name));
      for (const path of there) {
        utimesSync(path, 1000, 1000);
      }
      merge(0);
      expect(there.map((path) => statSync(path).mtimeMs)).toEqual([1e6, 1e6, 1e6]);
      merge(0, { write: true });
      expect(added()).toHaveLength(3);
      expect(there.map((path) => statSync(path).mtimeMs > 1e12)).toEqual([true, true, true]);
    });

    it("writes one pack from as many objects on as the config says", () => {
      merge(0, { write: true }, "fetch.unpackLimit", "3");
      expect(added()).toEqual([expect.stringMatching(/\.idx$/), expect.stringMatching(/\.pack$/)]);
    });

    it("writes nothing for an answer of null, nor under a config git writes nothing by", () => {
      expect(merge(1, { write: true })).toBeNull();
      const told: string[] = [];
      const refused = new GitRepository({
        root: dir,
        env: setting("core.sharedRepository", "0400"),
        onNull: (method, reason) => told.push(`${method}: ${reason}`),
      });
      expect(refused.mergeTreeSync(ids[0]![1], ids[0]![2], { write: true })).toBeNull();
      expect(told).toEqual(["mergeTree: config core.sharedrepository"]);
      expect(merge(0, {}, "core.sharedRepository", "0400")).not.toBeNull();
      expect(merge(0, { write: false })).not.toBeNull();
      expect(added()).toEqual([]);
    });

    it("writes nothing where a merged text is larger than one git compares, and still tells its tree unasked", () => {
      const shipped = binding.gitLimitsForTests();
      const limits = [...shipped.slice(0, 5), 120]; // GIT_LIMIT_LINES, the last: each side is below it, the text with markers is not
      const merged = merge(0);
      binding.gitLimitsForTests(limits);
      try {
        expect(merge(0, { write: true })).toBeNull();
        expect(merge(0)).toEqual(merged);
      } finally {
        binding.gitLimitsForTests(shipped);
      }
      expect([TEXT, OURS, THEIRS].map((text) => text.length < 120)).toEqual([true, true, true]);
      expect(added()).toEqual([]);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "throws the system's error where a file cannot be written",
      () => {
        const objects = join(dir, ".git", "objects");
        chmodSync(objects, 0o555);
        try {
          expect(() => merge(0, { write: true })).toThrow(expect.objectContaining({ code: "EACCES" }));
        } finally {
          chmodSync(objects, 0o755);
        }
        expect(merge(0, { write: true })).toEqual(merge(0));
      },
    );
  });

  it("is null for commits with no merge base or several, and for names that lead to none", () => {
    const dir = CASES.repo({});
    const [three, single] = commits(dir, [
      [{ f: TEXT }, { f: OURS }, { f: lines({ 9: "theirs" }) }],
      [{ f: TEXT, g: "1" }, {}, {}],
    ]);
    const [base, ours, theirs] = three!;
    const lone = single![0];
    const merged = (...parents: string[]) =>
      CASES.git(dir, "commit-tree", `${ours}^{tree}`, "-m", "m", ...parents.flatMap((id) => ["-p", id]));
    const [left, right] = [merged(ours, theirs), merged(theirs, ours)];
    const repository = new GitRepository({ root: dir, env: CASES.env });
    expect(repository.mergeBasesSync(left, right)?.length).toBe(2);
    expect(repository.mergeTreeSync(left, right)).toBeNull();
    expect(repository.mergeTreeSync(left, right, { base })).toEqual(git(dir, [`--merge-base=${base}`, left, right]));
    expect(repository.mergeTreeSync(ours, lone)).toBeNull();
    expect(git(dir, [ours, lone])).toBeNull();
    expect(repository.mergeTreeSync(ours, "none")).toBeNull();
    expect(repository.mergeTreeSync(ours, theirs, { base: "none" })).toBeNull();
    expect(repository.mergeTreeSync(ours, left)).toEqual(git(dir, [ours, left]));
  });

  it("is null for a path in conflict that is no UTF-8, and gives git's order of others", () => {
    const dir = CASES.repo({});
    const [bad, good] = commits(dir, [
      [{ "\xff": TEXT }, { "\xff": OURS }, { "\xff": THEIRS }],
      [
        { "\xff": "1", b: TEXT },
        { "\xff": "2", b: OURS },
        { "\xff": "1", b: THEIRS },
      ],
    ]);
    const repository = new GitRepository({ root: dir, env: CASES.env });
    expect(repository.mergeTreeSync(bad![1], bad![2])).toBeNull();
    expect(repository.mergeTreeSync(good![1], good![2])).toEqual(git(dir, [good![1], good![2]]));
  });

  it("tells a blob that is gone as damage, and as null where a partial clone may fetch it", () => {
    const dir = CASES.repo({});
    const [three] = commits(dir, [[{ f: TEXT }, { f: OURS }, { f: THEIRS }]], true);
    const [, ours, theirs] = three!;
    const blob = CASES.git(dir, "rev-parse", `${theirs}:f`);
    rmSync(join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    expect(git(dir, [ours, theirs])).toBeNull();
    const merge = () => new GitRepository({ root: dir, env: CASES.env }).mergeTreeSync(ours, theirs);
    expect(merge).toThrow(GitRepositoryDamagedError);
    CASES.git(dir, "config", "remote.origin.promisor", "true");
    expect(merge()).toBeNull();
  });
});
