import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { GitLogOptions } from "fast-fs-hash";
import { GitRepository, GitRepositoryDamagedError } from "fast-fs-hash";
import { beforeAll, afterAll, describe, expect, it } from "vite-plus/test";

import type { History } from "./_git-history-repo";
import { FORMATS, Git, pairsOf, reach, shape } from "./_git-history-repo";
import { IN_ONE_TICK } from "./_in-one-tick";
import { keeper } from "./_kept";
import { tmpRoot } from "./_tmp-root";

const git = new Git(tmpRoot("git-history-walk"));
const kept = keeper(import.meta.filename).kept;

afterAll(() => {
  rmSync(git.root, { recursive: true, force: true });
});

const graphs = (dir: string) => join(dir, ".git/objects/info");
const SIZE = 300;

const sorted = (ids: readonly string[]) => [...ids].sort();

/** What git tells of two commits; its full walks, as its ranges guess under skewed clocks. */
interface Told {
  readonly left: number;
  readonly right: number;
  readonly bases: readonly string[];
  readonly log: readonly string[];
  readonly firstParents: readonly string[];
  readonly roots: readonly string[];
  readonly unmerged: readonly string[];
  readonly before: readonly string[];
}

function tell(dir: string, { ids, times }: History, pairs: readonly (readonly [number, number])[]): Told[] {
  return pairs.map(([left, right]) => ({
    left,
    right,
    bases: git.ask(dir, ["merge-base", "--all", ids[left]!, ids[right]!])!.split("\n").filter(Boolean),
    log: git.lines(dir, "log", "--format=%H", ids[left]!),
    firstParents: git.lines(dir, "rev-list", "--first-parent", ids[left]!),
    roots: git.lines(dir, "rev-list", "--max-parents=0", ids[left]!),
    unmerged: git.lines(dir, "rev-list", "--max-parents=1", "--first-parent", ids[left]!),
    before: git.lines(dir, "rev-list", `--before=@${times[right]} +0000`, ids[left]!),
  }));
}

/** Compares every question about pairs of a history with what git told of them. */
function compare(dir: string, { ids, parents, times }: History, all: readonly Told[]): void {
  const number = new Map(ids.map((id, i) => [id, i]));
  const reached = reach(parents);
  for (const told of all) {
    const named = `${told.left} ${told.right}`;
    const from = ids[told.left]!;
    const not = ids[told.right]!;
    const inLeft = reached[told.left]!;
    const inRight = reached[told.right]!;
    const outside = (id: string) => !inRight.has(number.get(id)!);
    const bases = git.open(dir).mergeBasesSync(from, not)!;
    expect(sorted(bases), named).toEqual(sorted(told.bases));
    const clocks = bases.map((id) => times[number.get(id)!]!);
    expect(clocks, named).toEqual([...clocks].sort((x, y) => y - x));
    expect(git.open(dir).isAncestorSync(from, not), named).toBe(inRight.has(told.left));
    expect(git.open(dir).aheadBehindSync(from, not), named).toEqual({
      ahead: [...inLeft].filter((one) => !inRight.has(one)).length,
      behind: [...inRight].filter((one) => !inLeft.has(one)).length,
    });
    expect(git.open(dir).logSync({ from }), named).toEqual(told.log);
    expect(git.open(dir).logSync({ from, not }), named).toEqual(told.log.filter(outside));
    expect(git.open(dir).logSync({ from, firstParent: true }), named).toEqual(told.firstParents);
    const range = git.open(dir).logSync({ from, not, firstParent: true });
    expect(range, named).toEqual(told.firstParents.filter(outside));
    expect(git.open(dir).logSync({ from, maxParents: 0 }), named).toEqual(told.roots);
    expect(git.open(dir).logSync({ from, not, maxParents: 0 }), named).toEqual(told.roots.filter(outside));
    const unmerged = git.open(dir).logSync({ from, maxParents: 1, firstParent: true });
    expect(unmerged, named).toEqual(told.unmerged);
    const before = times[told.right]! * 1000;
    expect(git.open(dir).logSync({ from, before }), named).toEqual(told.before);
    expect(git.open(dir).logSync({ from, not, before }), named).toEqual(told.before.filter(outside));
  }
}

/** A repository of a generated history, with what git told of `count` pairs before a commit-graph was there. */
function generated(seed: number, count: number, skewed: boolean, formats?: readonly string[]) {
  const { parents, times } = shape(seed, SIZE, skewed);
  const dir = git.init(formats);
  const history = git.import(dir, parents, times);
  return { dir, history, told: tell(dir, history, pairsOf(seed, SIZE, count)) };
}

/** Puts the commit-graph of `dir` in each state git leaves one in. */
const STATES: Record<string, (dir: string) => void> = {
  "no commit-graph": () => undefined,
  "a commit-graph": (dir) => git.run(dir, ["commit-graph", "write", "--reachable"]),
  "a commit-graph of levels alone": (dir) =>
    git.run(dir, ["-c", "commitGraph.generationVersion=1", "commit-graph", "write", "--reachable"]),
  "a commit-graph behind the refs": (dir) => {
    git.run(dir, ["commit-graph", "write", "--stdin-commits"], `${git.line(dir, "rev-parse", "b200")}\n`);
  },
  "a chain of them, behind the refs": (dir) => {
    for (const branch of ["b90", "b170", "b250"]) {
      const write = ["commit-graph", "write", "--split=no-merge", "--stdin-commits"];
      git.run(dir, write, `${git.line(dir, "rev-parse", branch)}\n`);
    }
    expect(readFileSync(join(graphs(dir), "commit-graphs/commit-graph-chain"), "latin1").split("\n")).toHaveLength(4);
  },
  "a chain, its last of levels alone": (dir) => {
    for (const [branch, version] of [
      ["b90", 2],
      ["b170", 1],
    ]) {
      const write = ["commit-graph", "write", "--split=no-merge", "--stdin-commits"];
      const input = `${git.line(dir, "rev-parse", `${branch}`)}\n`;
      git.run(dir, ["-c", `commitGraph.generationVersion=${version}`, ...write], input);
    }
  },
};

describe("questions about pairs of commits", () => {
  it.each(FORMATS)("list the best common ancestors of one time in git's order, in %s", (_, formats) => {
    const { parents, times } = shape(3, 80, false);
    const dir = git.init(formats);
    const at = times[0]!;
    const ids = git.import(
      dir,
      parents,
      times.map(() => at),
    ).ids;
    for (const state of ["no commit-graph", "a commit-graph"]) {
      STATES[state]!(dir);
      const several = ids.flatMap((left) =>
        ids.flatMap((right) => {
          const bases = git.open(dir).mergeBasesSync(left, right)!;
          return bases.length > 1 ? [{ left, right, bases }] : [];
        }),
      );
      const some = several.filter((_pair, i) => i % Math.ceil(several.length / 20) === 0);
      expect(some.length, state).toBeGreaterThan(9);
      expect(some, state).toEqual(
        some.map(({ left, right }) => ({ left, right, bases: git.lines(dir, "merge-base", "--all", left, right) })),
      );
    }
  });

  describe.each([
    ["true clocks", false, []],
    ...FORMATS.map(([name, formats]) => [`skewed clocks, in ${name}`, true, formats] as const),
  ] as const)("with %s", (_, skewed, formats) => {
    let made: ReturnType<typeof generated>;
    beforeAll(() => {
      made = generated(skewed ? 2 : 1, 30, skewed, formats);
    });

    it.each(Object.keys(STATES))("are answered as git's full walks tell, with %s", (state) => {
      const { dir, history, told } = made;
      rmSync(graphs(dir), { recursive: true, force: true });
      STATES[state]!(dir);
      expect(told.some((pair) => pair.bases.length > 1)).toBe(true);
      compare(dir, history, told);
    });
  });

  it("are answered where a generation is further from its commit's time than 31 bits hold", () => {
    const dir = git.init();
    const history = git.import(dir, [[], [0], [1], [0], [2, 3]], [8000000000, 5, 6, 7, 8]);
    const told = tell(
      dir,
      history,
      [0, 1, 2, 3, 4].flatMap((a) => [0, 1, 2, 3, 4].map((b) => [a, b] as const)),
    );
    git.run(dir, ["commit-graph", "write", "--reachable"]);
    expect(readFileSync(join(graphs(dir), "commit-graph"), "latin1")).toContain("GDO2");
    compare(dir, history, told);
  });

  it.each(FORMATS)(
    "take tags for their commits and tell no common history from no answer, in %s",
    async (_, formats) => {
      const { dir, ids } = kept(() => {
        const dir = git.init(formats);
        const ids = git.import(dir, [[], [0], [0], [1, 2], []], [10, 20, 30, 40, 50]).ids;
        git.run(dir, ["tag", "-a", "-m", "t", "v1", "b1"]);
        git.run(dir, ["tag", "-a", "-m", "t", "v1-again", "v1"]);
        git.run(dir, ["tag", "-a", "-m", "t", "of-tree", "b1^{tree}"]);
        return { dir, ids };
      });
      expect(git.open(dir).mergeBasesSync("v1-again", "b2")).toEqual([ids[0]]);
      expect(git.open(dir).mergeBasesSync("b1", "b1")).toEqual([ids[1]]);
      expect(git.open(dir).mergeBasesSync("b3", "b4")).toEqual([]);
      expect(git.open(dir).isAncestorSync("v1", "b3")).toBe(true);
      expect(git.open(dir).isAncestorSync("b1", "v1-again")).toBe(true);
      expect(git.open(dir).isAncestorSync("b4", "b3")).toBe(false);
      expect(git.open(dir).aheadBehindSync("b3", "b4")).toEqual({ ahead: 4, behind: 1 });
      expect(git.open(dir).aheadBehindSync("v1", "b1")).toEqual({ ahead: 0, behind: 0 });
      for (const revision of ["of-tree", "b1^{tree}", "none", ":/one", "f".repeat(64)]) {
        expect(git.open(dir).mergeBasesSync(revision, "b1"), revision).toBeNull();
        expect(git.open(dir).isAncestorSync("b1", revision), revision).toBeNull();
        expect(git.open(dir).aheadBehindSync(revision, "b1"), revision).toBeNull();
      }
      expect(await git.open(dir).mergeBases("b1", "b2")).toEqual([ids[0]]);
      expect(await git.open(dir).isAncestor("b1", "b3")).toBe(true);
      expect(await git.open(dir).aheadBehind("b1", "b2")).toEqual({ ahead: 1, behind: 1 });
    },
  );
});

describe("GitRepository.log", () => {
  it.each(FORMATS)("starts at HEAD or at several revisions, and stops at the limit, in %s", async (_, formats) => {
    const { parents, times } = shape(4, 120, true);
    const dir = kept(() => {
      const dir = git.init(formats);
      git.import(dir, parents, times);
      git.run(dir, ["update-ref", "HEAD", "b119"]);
      return dir;
    });
    const same = (options: GitLogOptions, ...args: string[]) => {
      const expected = git.lines(dir, "log", "--format=%H", ...args);
      expect(git.open(dir).logSync(options), args.join(" ")).toEqual(expected);
      return expected;
    };
    same({});
    same({ from: ["b50", "b119", "b51", "b50"] }, "b50", "b119", "b51", "b50");
    for (const limit of [0, 1, 2, 17, 500]) {
      same({ limit }, `-${limit}`);
    }
    same({ limit: -1 }, "-n", "-1");
    same({ from: "b90", not: "b60", limit: -3 }, "-n", "-3", "b90", "^b60");
    same({ from: "b90", not: "b60", limit: 3 }, "-3", "b90", "^b60");
    expect(same({ from: "b90", not: ["b60", "b90"] }, "b90", "^b60", "^b90")).toEqual([]);
    expect(git.open(dir).logSync({ from: [] })).toEqual([]);
    same({ from: ["b90", "b90^{tree}"] }, "b90", "b90^{tree}");
    for (const maxParents of [0, 1, 2, 500]) {
      expect(same({ maxParents, limit: 2 }, `--max-parents=${maxParents}`, "-2")).toHaveLength(2);
      same({ maxParents, message: "word9" }, `--max-parents=${maxParents}`, "-F", "--grep=word9");
    }
    same({ maxParents: -1 }, "--max-parents=-1");
    same({ maxParents: Infinity });
    same({ maxParents: 1.9 }, "--max-parents=1");
    expect(same({ from: "b90^{tree}" }, "b90^{tree}")).toEqual([]);
    for (const from of ["none", ":/one", "f".repeat(64)]) {
      expect(git.open(dir).logSync({ from }), from).toBeNull();
      expect(git.open(dir).logSync({ not: from }), from).toBeNull();
    }
    expect(await git.open(dir).log({ limit: 5 })).toEqual(git.lines(dir, "log", "--format=%H", "-5"));
  });

  it("counts the parents a shallow clone or a graft leaves a commit, as git does", () => {
    const dir = git.init();
    const ids = git.import(dir, [[], [0], [1], [2], [1, 3]], [10, 20, 30, 40, 50]).ids;
    git.run(dir, ["update-ref", "HEAD", "b4"]);
    const counted = () =>
      [0, 1].map((maxParents) => {
        const expected = git.lines(dir, "log", "--format=%H", `--max-parents=${maxParents}`);
        expect(git.open(dir).logSync({ maxParents }), `${maxParents}`).toEqual(expected);
        return expected;
      });
    expect(counted()).toEqual([[ids[0]], [ids[3], ids[2], ids[1], ids[0]]]);
    writeFileSync(join(dir, ".git/shallow"), `${ids[2]}\n`);
    expect(counted()).toEqual([
      [ids[2], ids[0]],
      [ids[3], ids[2], ids[1], ids[0]],
    ]);
    rmSync(join(dir, ".git/shallow"));
    mkdirSync(join(dir, ".git/info"), { recursive: true });
    writeFileSync(join(dir, ".git/info/grafts"), `${ids[4]} ${ids[3]}\n${ids[3]}\n`);
    expect(counted()).toEqual([[ids[3]], [ids[4], ids[3]]]);
  });

  it("takes a time before 1970 as 1970 itself", () => {
    const { dir, root } = kept(() => {
      const dir = git.init();
      const root = git.import(dir, [[], [0]], [0, 10]).ids[0];
      return { dir, root };
    });
    const repository = git.open(dir);
    for (const before of [0, -1, -5000, Number.NEGATIVE_INFINITY]) {
      expect(repository.logSync({ from: "b1", before }), `${before}`).toEqual([root]);
    }
  });

  it("gives the commits committed by a time, one of its very second too, as git does", () => {
    const dir = git.init();
    const at = 1700000000;
    // b1 is newer than what follows it
    const ids = git.import(dir, [[], [0], [1], [2], [0, 3]], [at, at + 90, at + 10, at + 20, at + 30]).ids;
    const same = (seconds: number, options: GitLogOptions, ...args: string[]) => {
      const expected = git.lines(dir, "log", "--format=%H", `--before=@${seconds} +0000`, ...args, "b3");
      const given = { from: "b3", ...options };
      for (const before of [seconds * 1000, seconds * 1000 + 999, seconds * 1000 + 0.5]) {
        expect(git.open(dir).logSync({ ...given, before }), `${before} ${args.join(" ")}`).toEqual(expected);
      }
      return expected;
    };
    for (const state of ["no commit-graph", "a commit-graph"]) {
      STATES[state]!(dir);
      expect(same(at + 20, {})).toEqual([ids[3], ids[2], ids[0]]);
      expect(same(at + 19, {})).toEqual([ids[2], ids[0]]);
      expect(same(at + 19, { limit: 1 }, "-1")).toEqual([ids[2]]);
      expect(same(at + 19, { maxParents: 0 }, "--max-parents=0")).toEqual([ids[0]]);
      expect(same(at + 19, { message: "word2" }, "-F", "--grep=word2")).toEqual([ids[2]]);
      expect(same(at - 1, {})).toEqual([]);
    }
    expect(git.open(dir).logSync({ from: "b3", before: Infinity })).toHaveLength(4);
    expect(git.open(dir).logSync({ from: "b3", before: -1 })).toEqual([]);
    expect(git.open(dir).logSync({ from: "none", before: -1 })).toBeNull();
  });

  it("refuses a number of parents or a time that is none", async () => {
    expect(() => git.open(git.root).logSync({ before: Number.NaN })).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => git.open(git.root).logSync({ before: "yesterday" })).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(git.open(git.root).log({ before: new Date(0) })).rejects.toThrow(TypeError);
    expect(() => git.open(git.root).logSync({ maxParents: Number.NaN })).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => git.open(git.root).logSync({ maxParents: "0" })).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(git.open(git.root).log({ maxParents: true })).rejects.toThrow(TypeError);
  });

  it("takes a commit's message as git log -F --grep searches it", () => {
    const { parents, times } = shape(5, 120, false);
    const dir = git.init();
    git.import(dir, parents, times);
    const tree = git.line(dir, "rev-parse", "b0^{tree}");
    const plain = `tree ${tree}\nauthor secret <t@t> 5 +0000\ncommitter t <t@t> 5 +0000\n`;
    const odd = [
      `${plain}\n`,
      `${plain}encoding UTF-8\n\ncaf\u{e9}\n`,
      `${plain}encoding \n\ncaf\u{e9}\n`,
      Buffer.from(`${plain}encoding ISO-8859-1\n\ncaf\u{e9} \x80\n`, "latin1"),
      Buffer.from(`${plain}\n\ncaf\u{e9} not as UTF-8\n`, "latin1"),
      `${plain}\nbefore\0after`,
      `${plain}gpgsig word9\n encoding latin1\n\n\n\nafter blank lines word9 of 9`,
    ].map((content) => git.write(dir, "commit", content));
    for (const state of ["no commit-graph", "a commit-graph"]) {
      STATES[state]!(dir);
      const from = ["b119", ...odd];
      for (const message of [
        "word9",
        "9 of 9",
        "WORD9",
        "commit 1",
        "",
        "caf\u{e9}",
        "secret",
        "author",
        "after",
        "\x80",
      ]) {
        const expected = git.lines(dir, "log", "--format=%H", "-F", `--grep=${message}`, ...from);
        expect(git.open(dir).logSync({ from, message }), message).toEqual(expected);
      }
      for (const message of ["word9\nword8", "word9\n", "commit 1\n\nword1"]) {
        const expected = git.lines(dir, "log", "--format=%H", "-F", `--grep=${message}`, "b119");
        expect(git.open(dir).logSync({ from: "b119", message }), message).toEqual(expected);
      }
      const limited = git.lines(dir, "log", "--format=%H", "-F", "--grep=word3", "-2", "b119", "^b20");
      expect(git.open(dir).logSync({ from: "b119", not: "b20", message: "word3", limit: 2 })).toEqual(limited);
    }
  });

  it.each(["true", "false"])("composes the text as core.precomposeUnicode %j has git do", (value) => {
    const { dir, texts, from } = kept(() => {
      const dir = git.init();
      const head = `tree ${git.write(dir, "tree", "")}\nauthor t <t@t> 5 +0000\ncommitter t <t@t> 5 +0000\n\n`;
      const texts = ["caf\u{e9}", "cafe\u{301}"];
      const from = texts.map((text) => git.write(dir, "commit", `${head}${text}\n`));
      git.run(dir, ["config", "core.precomposeUnicode", value]);
      return { dir, texts, from };
    });
    for (const message of [...texts, "\u{301}"]) {
      const expected = git.lines(dir, "rev-list", "-F", `--grep=${message}`, ...from);
      expect(git.open(dir).logSync({ from, message }), message).toEqual(expected);
    }
  });

  // What Windows has no iconv for is null there
  describe.skipIf(process.platform === "win32")("searches a message in the encoding git log shows it in", () => {
    const bytes = (hex: string, text: string) => Buffer.concat([Buffer.from(hex, "hex"), Buffer.from(text)]);
    const messages: readonly [encoding: string | undefined, message: string | Buffer][] = [
      ["EUC-JP", bytes("c6fccbdc", " word\n")],
      ["Shift_JIS", bytes("93fa967b", " word\n")],
      ["ISO-2022-JP", "\x1b$BF|K\\\x1b(B word\n"],
      ["latin-1", bytes("c6fccbdc", " word\n")],
      ["UTF-16LE", Buffer.from("word\n\nword\n", "utf16le")],
      ["UTF8", "\u{65e5}\u{672c} word\n"],
      [undefined, "\u{65e5}\u{672c} word\n"],
      [undefined, bytes("c6fccbdc", " word\n")],
      [undefined, "caf\u{e9} word\0after"],
      ["UTF7", "+AGE- word\n"],
      // none of what they say: searched as they are
      ["EUC-JP", "\u{65e5}\u{672c} word\n"],
      ["no-such-encoding", "\u{65e5}\u{672c} word\n"],
    ];
    const asked = [
      "word",
      "\u{65e5}\u{672c}",
      "\u{c6}\u{fc}",
      "caf\u{e9}",
      "$BF",
      "+AGE-",
      "after",
      "none\n\u{65e5}",
      "",
    ];
    let written: { readonly dir: string; readonly from: readonly string[] } | undefined;

    it.each<readonly [log: string | undefined, commit: string | undefined]>([
      [undefined, undefined],
      ["EUC-JP", undefined],
      ["utf8", "EUC-JP"],
      [undefined, "euc-jp"],
      ["ISO-8859-1", "EUC-JP"],
      ["latin-1", undefined],
      ["UTF-7", undefined],
      ["UTF-16", undefined],
      ["UTF-16LE-BOM", undefined],
      ["no-such-encoding", undefined],
      ["", "EUC-JP"],
    ])("i18n.logOutputEncoding %j, i18n.commitEncoding %j", (log, commit) => {
      written ??= (() => {
        const made = git.init();
        const head = `tree ${git.write(made, "tree", "")}\nauthor t <t@t> 5 +0000\ncommitter t <t@t> 5 +0000\n`;
        const from = messages.map(([encoding, message]) => {
          const start = `${head}${encoding === undefined ? "" : `encoding ${encoding}\n`}\n`;
          return git.write(made, "commit", Buffer.concat([Buffer.from(start), Buffer.from(message)]));
        });
        return { dir: made, from };
      })();
      const dir = git.copy(written.dir);
      for (const [key, value] of Object.entries({ logOutputEncoding: log, commitEncoding: commit })) {
        if (value !== undefined) {
          git.run(dir, ["config", `i18n.${key}`, value]);
        }
      }
      for (const message of asked) {
        // Not git log, which writes the ids themselves in the encoding
        const expected = git.lines(dir, "rev-list", "-F", `--grep=${message}`, ...written.from);
        expect(git.open(dir).logSync({ from: written.from, message }), message).toEqual(expected);
      }
    });

    it("goes by the user's config too, and has no answer where git refuses that", () => {
      const { dir, id } = kept(() => {
        const dir = git.init();
        const head = `tree ${git.write(dir, "tree", "")}\nauthor t <t@t> 5 +0000\ncommitter t <t@t> 5 +0000\n`;
        const id = git.write(dir, "commit", `${head}\ncaf\u{e9}\n`);
        return { dir, id };
      });
      const config = join(git.root, "user-config");
      const env = { ...git.env, GIT_CONFIG_GLOBAL: config };
      const repository = new GitRepository({ root: dir, env });
      writeFileSync(config, "[i18n]\nlogOutputEncoding = latin1\n");
      expect(git.ask(dir, ["log", "--format=%H", "-F", "--grep=caf\u{e9}", id], env)).toBe("");
      expect(repository.logSync({ from: id, message: "caf\u{e9}" })).toEqual([]);
      writeFileSync(config, "[i18n]\nlogOutputEncoding\n");
      expect(git.ask(dir, ["log", "--format=%H", "-F", "--grep=caf", id], env)).toBeNull();
      expect(repository.logSync({ from: id, message: "caf" })).toBeNull();
    });
  });

  it.skipIf(process.platform === "win32")(
    "has no answer for a message where the system's config, not known, may name its encoding, but in ASCII",
    () => {
      const { dir, plain, accent, encoded, tools } = kept(() => {
        const dir = git.init();
        const head = `tree ${git.write(dir, "tree", "")}\nauthor t <t@t> 5 +0000\ncommitter t <t@t> 5 +0000\n`;
        const plain = git.write(dir, "commit", `${head}\nplain word\n`);
        const accent = git.write(dir, "commit", `${head}\ncaf\u{e9} word\n`);
        const encoded = git.write(dir, "commit", `${head}encoding UTF-8\n\nplain word\n`);
        const tools = join(dir, ".git", "tools"); // a script, which may run any git
        mkdirSync(tools);
        writeFileSync(join(tools, "git"), "#!/bin/sh\nexit 1\n");
        chmodSync(join(tools, "git"), 0o755);
        return { dir, plain, accent, encoded, tools };
      });
      const unknown = new GitRepository({
        root: dir,
        env: { ...git.env, PATH: tools, GIT_CONFIG_NOSYSTEM: undefined },
      });
      expect(unknown.logSync({ from: [plain], message: "word" })).toEqual([plain]);
      expect(unknown.logSync({ from: [accent], message: "word" })).toBeNull();
      expect(unknown.logSync({ from: [plain], message: "caf\u{e9}" })).toBeNull();
      expect(unknown.logSync({ from: [encoded], message: "word" })).toBeNull();
      expect(git.open(dir).logSync({ from: [accent, encoded], message: "word" })).toHaveLength(2);
    },
  );

  it("orders commits whose time is no plain number as git does", () => {
    const { dir, from } = kept(() => {
      const dir = git.init();
      const tree = git.write(dir, "tree", "");
      const commit = (rest: string) => git.write(dir, "commit", `tree ${tree}\n${rest}\nmsg\n`);
      const dated = [
        "1",
        "-5",
        "abc",
        "",
        "99999999999",
        "17179869184",
        "99999999999999999999999",
        " 5",
        "5x",
        "+6",
        "0",
      ];
      const from = [
        ...dated.map((time) => commit(`author t <t@t> 1 +0000\ncommitter t <t@t> ${time} +0000\n`)),
        commit("author t <t@t> 8 +0000\n"),
        commit("committer t <t@t> 9 +0000\n"),
        commit(""),
        commit("author t <t@t> 1 +0000\ncommitter t 7 +0000\n"),
        commit("author t <t@t> 1 +0000\ncommitter a>b <t@t> 4 +0000\n"),
      ];
      return { dir, from };
    });
    for (const order of [from, [...from].reverse()]) {
      expect(git.open(dir).logSync({ from: order })).toEqual(git.lines(dir, "rev-list", ...order));
    }
  });
});

describe("GitRepository.mergedInto", () => {
  it.each(FORMATS)("lists the refs git for-each-ref --merged does, in %s", async (_, formats) => {
    const { parents, times } = shape(6, 100, true);
    const dir = git.init(formats);
    git.import(dir, parents, times);
    git.run(dir, ["tag", "-a", "-m", "t", "v1", "b40"]);
    git.run(dir, ["tag", "-a", "-m", "t", "v1-again", "v1"]);
    git.run(dir, ["tag", "-a", "-m", "t", "of-tree", "b1^{tree}"]);
    git.run(dir, ["tag", "tree", "b1^{tree}"]);
    git.run(dir, ["symbolic-ref", "refs/heads/sym", "refs/heads/b30"]);
    for (const state of Object.keys(STATES).slice(0, 2)) {
      STATES[state]!(dir);
      for (const mergedInto of ["b99", "b98", "b50", "v1-again", "b0"]) {
        for (const prefix of ["refs/", "refs/heads/", "refs/tags", "refs/heads/b4", "refs/none/"]) {
          const format = "--format=%(objectname) %(refname)";
          const expected = git.lines(dir, "for-each-ref", format, `--merged=${mergedInto}`, prefix);
          const refs = git.open(dir).mergedIntoSync(mergedInto, { prefix })!;
          expect(
            refs.map(({ oid, name }) => `${oid} ${name}`),
            `${mergedInto} ${prefix}`,
          ).toEqual(expected);
        }
      }
    }
    const repository = git.open(dir);
    expect(await repository.mergedInto("b99")).toEqual(repository.mergedIntoSync("b99"));
    const missing = git.line(dir, "commit-tree", "b1^{tree}", "-m", "missing");
    git.run(dir, ["update-ref", "refs/heads/missing", missing]);
    rmSync(join(dir, ".git/objects", missing.slice(0, 2), missing.slice(2)), { force: true });
    expect(repository.mergedIntoSync("b99")!.map((ref) => ref.name)).not.toContain("refs/heads/missing");
    for (const mergedInto of ["tree", "none", ":/one"]) {
      expect(git.open(dir).mergedIntoSync(mergedInto), mergedInto).toBeNull();
    }
  });
});

describe("a history cut or changed", () => {
  it.each(FORMATS)("ends where a shallow clone's does, whatever a commit-graph holds, in %s", (_, formats) => {
    const { parents, times } = shape(7, 80, true);
    const dir = git.init(formats);
    git.import(dir, parents, times);
    git.run(dir, ["update-ref", "HEAD", "b79"]);
    const clone = `${dir}-shallow`;
    git.run(git.root, [
      "clone",
      "-q",
      ...formats.filter((option) => option.startsWith("--ref")),
      "--depth=6",
      `file://${dir}`,
      clone,
    ]);
    STATES["a commit-graph"]!(dir);
    writeFileSync(join(dir, ".git/shallow"), readFileSync(join(clone, ".git/shallow")));
    for (const root of [clone, dir]) {
      const heads = git.lines(root, "rev-parse", "HEAD", "HEAD~1", "HEAD~3");
      const ends = readFileSync(join(root, ".git/shallow"), "latin1").trim().split("\n");
      for (const from of [...heads, ...ends]) {
        expect(git.open(root).logSync({ from }), from).toEqual(git.lines(root, "log", "--format=%H", from));
        expect(git.open(root).resolveSync([`${from}^`, `${from}~2`]), from).toEqual(
          ["^", "~2"].map((rest) => git.ask(root, ["rev-parse", "--verify", "-q", from + rest])?.trim() || null),
        );
        const bases = git.ask(root, ["merge-base", "--all", from, ends[0]!])!.split("\n").filter(Boolean);
        expect(sorted(git.open(root).mergeBasesSync(from, ends[0]!)!), from).toEqual(sorted(bases));
      }
    }
    writeFileSync(join(dir, ".git/shallow"), "no id\n");
    expect(git.ask(dir, ["rev-list", "HEAD"])).toBeNull();
    expect(git.open(dir).logSync()).toBeNull();
  });

  it.each(FORMATS)(
    "goes by grafts and replaced objects, and is git's to tell where variables name other refs or objects, in %s",
    (_, formats) => {
      const dir = git.init(formats);
      const ids = git.import(dir, [[], [0], [1]], [1, 2, 3]).ids;
      const ask = (env = git.env) => new GitRepository({ root: dir, env }).logSync({ from: "b2" });
      const full = [...ids].reverse();
      expect(ask()).toEqual(full);
      for (const name of ["GIT_REPLACE_REF_BASE", "GIT_REFERENCE_BACKEND"]) {
        expect(ask({ ...git.env, [name]: "x" }), name).toBeNull();
      }
      expect(ask({ ...git.env, GIT_OBJECT_DIRECTORY: "" })).toBeNull();
      expect(ask({ ...git.env, GIT_OBJECT_DIRECTORY: "objects" })).toBeNull();
      const grafts = join(dir, ".git/info/grafts");
      mkdirSync(join(dir, ".git/info"), { recursive: true });
      writeFileSync(grafts, `${ids[2]} ${ids[0]}\n`);
      expect(git.lines(dir, "rev-list", "b2")).toEqual([ids[2], ids[0]]);
      expect(ask()).toEqual([ids[2], ids[0]]);
      writeFileSync(grafts, "");
      expect(ask()).toEqual(full);
      git.run(dir, ["replace", ids[1]!, ids[0]!]);
      expect(git.lines(dir, "rev-list", "b2")).toEqual([ids[2], ids[1]]);
      expect(ask()).toEqual([ids[2], ids[1]]);
      const plain = { ...git.env, GIT_NO_REPLACE_OBJECTS: "1" };
      for (const env of [plain, { ...plain, GIT_REPLACE_REF_BASE: "refs/other/" }]) {
        expect(ask(env)).toEqual(git.run(dir, ["rev-list", "b2"], undefined, env).toString().trim().split("\n"));
      }
    },
  );

  /** Commits b0 to b3 in a row, b1's object gone, with tags that lead to it and to objects there never were. */
  function cut(formats: readonly string[], state: string): { dir: string; ids: readonly string[]; path: string } {
    const dir = git.init(formats);
    const ids = git.import(dir, [[], [0], [1], [2]], [1, 2, 3, 4]).ids;
    const pack = join(dir, ".git/objects/pack");
    const packs = readdirSync(pack).filter((name) => name.endsWith(".pack"));
    const bytes = packs.map((name) => readFileSync(join(pack, name)));
    rmSync(pack, { recursive: true, force: true });
    for (const content of bytes) {
      git.run(dir, ["unpack-objects", "-q"], content);
    }
    git.run(dir, ["tag", "-a", "-m", "t", "tagged", "b1"]);
    git.run(dir, ["tag", "-a", "-m", "t", "again", "tagged"]);
    for (const type of ["commit", "tree"]) {
      const none = (type === "tree" ? "2" : "1").repeat(ids[0]!.length);
      const tag = git.write(dir, "tag", `object ${none}\ntype ${type}\ntag x\ntagger t <t@t> 1 +0000\n\nx\n`);
      git.run(dir, ["update-ref", `refs/tags/no-${type}`, tag]);
    }
    STATES[state]!(dir);
    const path = join(dir, ".git/objects", ids[1]!.slice(0, 2), ids[1]!.slice(2));
    rmSync(path, { force: true });
    return { dir, ids, path };
  }

  it("reads a chain of commit-graphs again, written at the same size as soon as it was read", () => {
    const { dir, ids } = cut([], "a commit-graph");
    const chains = join(graphs(dir), "commit-graphs");
    const layer = readFileSync(join(graphs(dir), "commit-graph"))
      .toString("hex")
      .slice(-ids[0]!.length);
    mkdirSync(chains);
    renameSync(join(graphs(dir), "commit-graph"), join(chains, `graph-${layer}.graph`));
    const repository = git.open(dir);
    const ask = () => {
      try {
        return repository.logSync({ from: "b3" });
      } catch (error) {
        return error instanceof GitRepositoryDamagedError; // b1's object is gone: only the graph tells its parent
      }
    };
    const answers = Array.from({ length: IN_ONE_TICK }, () =>
      [layer, "1".repeat(layer.length)].map((name) => {
        writeFileSync(join(chains, "commit-graph-chain"), `${name}\n`);
        return [ask(), ask(), ask()]; // kept from the second on
      }),
    );
    const all = [...ids].reverse();
    expect(answers).toEqual(
      answers.map(() => [
        [all, all, all],
        [true, true, true],
      ]),
    );
  });

  it.each(FORMATS)("throws GitRepositoryDamagedError where an object leads to a gone one, in %s", (_, formats) => {
    const { dir, ids } = kept(() => {
      const { dir, ids } = cut(formats, "no commit-graph");
      return { dir, ids };
    });
    const gone = ids[1]!;
    const lines = (...args: string[]) => git.ask(dir, args)?.split("\n").filter(Boolean) ?? null;
    const repository = git.open(dir);
    const damaged = expect.objectContaining({ code: "EDAMAGED", object: gone });
    // a tag leads to it, or a commit names it a parent
    for (const name of ["tagged", "again"]) {
      expect(() => repository.resolveSync([`${name}^{commit}`]), name).toThrow(damaged);
      expect(lines("rev-parse", "--verify", "-q", `${name}^{commit}`), name).toEqual([]); // exit 1: none
    }
    for (const name of ["no-commit", "no-tree"]) {
      expect(() => repository.resolveSync([`${name}^{}`]), name).toThrow(GitRepositoryDamagedError);
    }
    expect(() => repository.logSync({ from: "b3" })).toThrow(damaged);
    expect(lines("rev-list", "b3")).toBeNull();
    expect(() => repository.mergeBasesSync("b2", "b0")).toThrow(damaged);
    expect(() => repository.isAncestorSync("b2", "b3")).toThrow(damaged);
    expect(git.ask(dir, ["merge-base", "--is-ancestor", "b2", "b3"])).toBeNull();
    expect(() => repository.aheadBehindSync("b3", "b0")).toThrow(damaged);
    expect(() => repository.mergedIntoSync("b3")).toThrow(damaged);
    // named itself, by a ref or its id, it is no object, as to git
    const asked = ["b1", gone, `${gone}^{commit}`, "b1^{tree}"];
    const parsed = asked.map((revision) => lines("rev-parse", "--verify", "-q", revision)?.[0] ?? null);
    expect(repository.resolveSync(asked)).toEqual(parsed);
    expect(repository.logSync({ from: "b1" })).toEqual(lines("rev-list", "b1"));
  });

  it.each(FORMATS)("is read at each call: a commit made, HEAD moved, revalidated or not, in %s", (_, formats) => {
    const dir = git.init(formats);
    git.import(dir, [[], [0], [1], [0]], [1, 2, 3, 4]);
    const moment = new GitRepository({ root: dir, env: git.env, revalidate: false });
    const seen = new Set<string>();
    const look = () => {
      const log = git.lines(dir, "log", "--format=%H");
      seen.add(log.join());
      for (const repository of [git.open(dir), moment]) {
        expect(repository.logSync()).toEqual(log);
        expect(repository.resolveSync(["HEAD", "HEAD~1"])).toEqual(log.slice(0, 2));
        expect(repository.mergedIntoSync("HEAD")!.map((ref) => ref.name)).toEqual(
          git.lines(dir, "for-each-ref", "--format=%(refname)", "--merged=HEAD"),
        );
        expect(repository.aheadBehindSync("HEAD", "b3")?.ahead).toBe(git.lines(dir, "rev-list", "HEAD", "^b3").length);
      }
    };
    git.run(dir, ["symbolic-ref", "HEAD", "refs/heads/b1"]);
    look();
    git.run(dir, ["commit", "-q", "--allow-empty", "-m", "more"]);
    look();
    STATES["a commit-graph"]!(dir);
    git.run(dir, ["symbolic-ref", "HEAD", "refs/heads/b2"]);
    look();
    git.run(dir, ["commit", "-q", "--allow-empty", "-m", "outside the commit-graph"]);
    look();
    expect(seen.size).toBe(4);
  });

  it("follows core.commitGraph at once, or not revalidated only after clear()", () => {
    const dir = cut([], "a commit-graph").dir;
    // Asked from a folder below the top: a state of its own, not the one the revalidating objects publish to
    mkdirSync(join(dir, "below"));
    const moment = new GitRepository({ root: join(dir, "below"), env: git.env, revalidate: false });
    const all = git.lines(dir, "rev-list", "b3");
    expect([git.open(dir), moment].map((repository) => repository.logSync({ from: "b3" }))).toEqual([all, all]);
    git.run(dir, ["config", "core.commitGraph", "false"]);
    expect(git.ask(dir, ["rev-list", "b3"])).toBeNull();
    expect(() => git.open(dir).logSync({ from: "b3" })).toThrow(GitRepositoryDamagedError);
    expect(moment.logSync({ from: "b3" })).toEqual(all);
    moment.clear();
    expect(() => moment.logSync({ from: "b3" })).toThrow(GitRepositoryDamagedError);
  });

  it("gives as many commits as the limit asks for before a gone one, then throws GitRepositoryDamagedError, where git fails", () => {
    const { dir, ids } = kept(() => {
      const { dir, ids } = cut([], "no commit-graph");
      return { dir, ids };
    });
    expect(git.ask(dir, ["rev-list", "-2", "b3"])).toBeNull();
    expect(git.open(dir).logSync({ from: "b3", limit: 2 })).toEqual([ids[3], ids[2]]);
    expect(() => git.open(dir).logSync({ from: "b3", limit: 3 })).toThrow(GitRepositoryDamagedError);
  });

  it("throws GitRepositoryDamagedError for an object that does not read, where git fails, not answering as for one that is gone", async () => {
    const { dir, ids, path } = kept(() => {
      const { dir, ids, path } = cut([], "no commit-graph"); // a graph that lists the commit answers without its file
      writeFileSync(path, "no object");
      return { dir, ids, path };
    });
    const asked = ["b1^{object}", `${ids[1]}^{object}`, "b1^{commit}", "b1^0"];
    expect(asked.map((revision) => git.ask(dir, ["rev-parse", "--verify", "-q", revision]) || null)).toEqual(
      asked.map(() => null),
    );
    const damaged = expect.objectContaining({
      code: "EDAMAGED",
      path,
      object: ids[1],
    });
    for (const revision of asked) {
      expect(() => git.open(dir).resolveSync([revision]), revision).toThrow(damaged);
    }
    await expect(git.open(dir).resolve(asked)).rejects.toBeInstanceOf(GitRepositoryDamagedError);
    expect(git.ask(dir, ["rev-list", "b3", "^tagged"])).toBeNull();
    expect(() => git.open(dir).logSync({ from: "b3", not: "tagged" })).toThrow(damaged);
    expect(() => git.open(dir).mergeBasesSync("b1", "b3")).toThrow(damaged);
  });
});

describe.each(FORMATS)("a commit-graph that cannot be used whole, in %s", (_, formats) => {
  let dir: string;
  let history: History;
  let told: readonly Told[];
  let ids: History["ids"];
  let parents: History["parents"];
  let times: History["times"];
  let idSize: number;
  let rowSize: number;
  let file: string;
  let whole: Buffer;
  beforeAll(() => {
    ({ dir, history, told } = generated(8, 4, true, formats));
    ({ ids, parents, times } = history);
    idSize = ids[0]!.length / 2;
    rowSize = idSize + 16;
    file = join(graphs(dir), "commit-graph");
    git.run(dir, ["commit-graph", "write", "--reachable"]);
    whole = readFileSync(file);
    rmSync(file, { force: true });
  });

  /** Where the chunk `id` starts. */
  const chunk = (bytes: Buffer, id: string): number => {
    const row = Array.from({ length: bytes[6]! }, (_, i) => 8 + i * 12).find(
      (start) => bytes.toString("latin1", start, start + 4) === id,
    )!;
    return Number(bytes.readBigUInt64BE(row + 4));
  };
  const rename = (bytes: Buffer, id: string) => bytes.write("XXXX", bytes.indexOf(id), "latin1");

  const inEach = (bytes: Buffer, value: number, offset: number) => {
    const rows = chunk(bytes, "CDAT");
    for (let i = 0; i < SIZE; ++i) {
      bytes.writeUInt32BE(value, rows + i * rowSize + idSize + offset);
    }
  };

  const damages: Record<string, (bytes: Buffer) => Buffer | undefined> = {
    "cut short": (bytes) => bytes.subarray(0, 900),
    empty: () => Buffer.alloc(0),
    "of another format": (bytes) => void bytes.write("XXXX", 0, "latin1"),
    "of another version": (bytes) => void (bytes[4] = 9),
    "of another hash": (bytes) => void (bytes[5] = 3 - bytes[5]!),
    "with no table of ids": (bytes) => void rename(bytes, "OIDL"),
    "with no table of first bytes": (bytes) => void rename(bytes, "OIDF"),
    "with no table of commits": (bytes) => void rename(bytes, "CDAT"),
    "of more commits than it lists": (bytes) => void bytes.writeUInt32BE(0x00ffffff, chunk(bytes, "OIDF") + 1020),
    "with first bytes out of order": (bytes) => void bytes.writeUInt32BE(0x00ffffff, chunk(bytes, "OIDF") + 400),
    "with a chunk past its end": (bytes) => void bytes.writeBigUInt64BE(1n << 40n, bytes.indexOf("OIDL") + 4),
    "that names a base it has not": (bytes) => void (bytes[7] = 1),
    "of a git that wrote no levels": (bytes) => {
      const rows = chunk(bytes, "CDAT");
      for (let i = 0; i < SIZE; ++i) {
        const level = rows + i * rowSize + idSize + 8;
        bytes.writeUInt32BE(bytes.readUInt32BE(level) & 3, level);
      }
    },
  };

  it.each(Object.keys(damages))("is left alone: one %s", (name) => {
    const bytes = Buffer.from(whole);
    inEach(bytes, 0x70000000, 0); // no commit has a parent: what it tells is wrong
    const damaged = damages[name]!(bytes) ?? bytes;
    rmSync(file, { force: true });
    writeFileSync(file, damaged);
    compare(dir, history, told);
  });

  it("goes by its levels where its dates are of another size", () => {
    const bytes = Buffer.from(whole);
    const start = chunk(bytes, "GDA2");
    const end = start + SIZE * 4;
    bytes.fill(0, start, end);
    for (let row = 8; row <= 8 + bytes[6]! * 12; row += 12) {
      const offset = bytes.readBigUInt64BE(row + 4);
      bytes.writeBigUInt64BE(offset > start ? offset + 4n : offset, row + 4);
    }
    rmSync(file, { force: true });
    writeFileSync(file, Buffer.concat([bytes.subarray(0, end), Buffer.alloc(4), bytes.subarray(end)]));
    compare(dir, history, told);
  });

  it("fails the call as damaged where its parents lead out of it, as git does", () => {
    const octopus = ids[parents.findIndex((of) => of.length > 2)]!;
    const changes: Record<string, (bytes: Buffer) => void> = {
      first: (bytes) => inEach(bytes, 0x00ffffff, 0),
      second: (bytes) => inEach(bytes, 0x00ffffff, 4),
      listed: (bytes) => inEach(bytes, 0x8fffffff, 4),
      "in the list": (bytes) => void bytes.writeUInt32BE(0x00ffffff, chunk(bytes, "EDGE")),
    };
    for (const [name, change] of Object.entries(changes)) {
      const bytes = Buffer.from(whole);
      change(bytes);
      rmSync(file, { force: true });
      writeFileSync(file, bytes);
      const from = name === "in the list" ? ids : octopus;
      expect(() => git.open(dir).logSync({ from }), name).toThrow(GitRepositoryDamagedError);
      if (name !== "in the list") {
        expect(() => git.open(dir).aheadBehindSync(octopus, ids[0]!), name).toThrow(GitRepositoryDamagedError);
      }
    }
    rmSync(file, { force: true });
  });

  it("is used as far as its chain holds", () => {
    const chained = git.init(formats);
    git.import(chained, parents, times);
    STATES["a chain of them, behind the refs"]!(chained);
    const folder = join(graphs(chained), "commit-graphs");
    const list = join(folder, "commit-graph-chain");
    const layers = readFileSync(list, "latin1").trim().split("\n");
    const second = join(folder, `graph-${layers[1]}.graph`);
    const good = readFileSync(second);
    chmodSync(second, 0o644);
    const baseless = Buffer.from(good);
    baseless[7] = 0;
    for (const bytes of [Buffer.alloc(0), good.subarray(0, 500), baseless]) {
      writeFileSync(second, bytes);
      compare(chained, history, told);
    }
    renameSync(second, `${second}.gone`);
    compare(chained, history, told);
    writeFileSync(second, good);
    for (const text of [`${layers[0]}\nno id\n`, "no id\n", "", layers[0]!]) {
      rmSync(list, { force: true });
      writeFileSync(list, text);
      compare(chained, history, told);
    }
    // the second layer on another base than the one it names
    const other = whole.subarray(-idSize).toString("hex");
    writeFileSync(join(folder, `graph-${other}.graph`), whole);
    writeFileSync(list, `${other}\n${layers[1]}\n`);
    compare(chained, history, told);
    // dates above a layer without any
    const base = join(folder, `graph-${layers[0]}.graph`);
    const undated = readFileSync(base);
    rename(undated, "GDA2");
    rmSync(base, { force: true });
    writeFileSync(base, undated);
    writeFileSync(list, `${layers[0]}\n${layers[1]}\n`);
    compare(chained, history, told);
    // git 2.56 fails at a layer that names others below it than the chain does
    writeFileSync(list, `${layers[0]}\n${layers[2]}\n`);
    compare(chained, history, told);
  });

  it("is read from an alternate too", () => {
    git.run(dir, ["commit-graph", "write", "--stdin-commits"], `${ids[100]}\n`);
    const borrower = git.init(formats);
    writeFileSync(join(borrower, ".git/objects/info/alternates"), `${join(dir, ".git/objects")}\n`);
    compare(borrower, history, told);
    for (const commit of [150, 299]) {
      const write = ["commit-graph", "write", "--split=no-merge", "--stdin-commits"];
      git.run(borrower, write, `${ids[commit]}\n`);
    }
    expect(existsSync(join(graphs(borrower), "commit-graphs/commit-graph-chain"))).toBe(true);
    compare(borrower, history, told);
    rmSync(file, { force: true });
  });
});
