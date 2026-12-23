import {
  appendFileSync,
  chmodSync,
  cpSync,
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
import { FORMATS, pairsOf, reach, shape } from "./_git-history-repo";
import { IN_ONE_TICK } from "./_in-one-tick";
import { keeper } from "./_kept";
import { KeptGit } from "./_kept-git";
import { tmpRoot } from "./_tmp-root";

const { kept, next, shared, copied, keepAnswers, answers } = keeper(import.meta.filename);
const git = new KeptGit(tmpRoot("git-history-walk"), answers);

afterAll(() => {
  rmSync(git.root, { recursive: true, force: true });
});

const graphs = (dir: string) => join(dir, ".git/objects/info");
const SIZE = 300;

/** A commit as git log --name-status tells it. */
interface NamedCommit {
  readonly id: string;
  readonly boundary: boolean;
  readonly files: { status: string; path: string; oldPath: string | null }[];
}

/** What git log --name-status tells of the commits `args` ask for. */
function named(dir: string, ...args: string[]) {
  const text = git.run(dir, ["log", "--name-status", "-z", "--format=%x00%m%H", ...args]).toString();
  const fields = text.split("\0").slice(0, -1);
  const records: NamedCommit[] = [];
  for (let at = 0; at < fields.length;) {
    const files: NamedCommit["files"] = [];
    const [mark, id] = [fields[at + 1]!.charAt(0), fields[at + 1]!.slice(1)];
    records.push({ id, boundary: mark === "-", files });
    for (at += 2; at < fields.length && fields[at] !== "";) {
      const status = fields[at++]!.replace("\n", "").charAt(0); // the first after a line end
      const oldPath = status === "R" ? fields[at++]! : null;
      files.push({ status, path: fields[at++]!, oldPath });
    }
  }
  return records;
}

/** What git log tells of the parents, the tree and the time of the commits `args` ask for. */
const shown = (dir: string, ...args: string[]) =>
  git.lines(dir, "log", "--format=%m%H,%P,%T,%ct", ...args).map((line) => {
    const [marked, parents, tree, time] = line.split(",");
    return {
      id: marked!.slice(1),
      boundary: marked!.startsWith("-"),
      parents: parents!.split(" ").filter(Boolean),
      tree: tree!,
      commitTime: Number(time) * 1000,
    };
  });

const SHOWN = ["parents", "tree", "commitTime"] as const;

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
  /** Of the first pairs alone, as each asks one more git; null for the others. */
  readonly since: readonly string[] | null;
  /** Of a range, --since, --ancestry-path and both; null as `since`, and where the clocks are skewed. */
  readonly ranges: readonly (readonly string[])[] | null;
  /** Of each of {@link bounded}; null as `since`. */
  readonly bounds: readonly (readonly string[])[] | null;
}

/** A time soon after that of `right`: a later one leaves few paths to it. */
const soon = (times: readonly number[], right: number) => times[right]! + 4;

/** Logs that commits bound, as logSync() and git are asked them; of a range but where the clocks are skewed. */
function bounded({ ids, times }: History, one: number, other: number, skewed: boolean): [GitLogOptions, ...string[]][] {
  const from = ids[Math.max(one, other)]!;
  const older = Math.min(one, other);
  const not = ids[older]!;
  const [at, range] = [soon(times, older), [from, `^${not}`]];
  const alone: [GitLogOptions, ...string[]][] = [
    [{ from, limit: 5 }, "-5", from],
    [{ from, limit: 9, maxParents: 1 }, "-9", "--no-merges", from],
    [{ from, limit: 4, message: "word3" }, "-4", "-F", "--grep=word3", from],
  ];
  return skewed
    ? alone
    : [
        ...alone,
        [{ from, not }, ...range],
        [{ from, not, limit: 7 }, "-7", ...range],
        [{ from, not, firstParent: true }, "--first-parent", ...range],
        [{ from, not, since: at * 1000 }, `--since=@${at} +0000`, ...range],
        [{ from, not, before: at * 1000 }, `--before=@${at} +0000`, ...range],
        [{ from, not, ancestryPath: true }, "--ancestry-path", ...range],
      ];
}

function tell(dir: string, history: History, pairs: readonly (readonly [number, number])[], skewed = true): Told[] {
  const { ids, times } = history;
  return pairs.map(([left, right], pair) => ({
    left,
    right,
    bases: git.ask(dir, ["merge-base", "--all", ids[left]!, ids[right]!])!.split("\n").filter(Boolean),
    log: git.lines(dir, "log", "--format=%H", ids[left]!),
    firstParents: git.lines(dir, "rev-list", "--first-parent", ids[left]!),
    roots: git.lines(dir, "rev-list", "--max-parents=0", ids[left]!),
    unmerged: git.lines(dir, "rev-list", "--max-parents=1", "--first-parent", ids[left]!),
    before: git.lines(dir, "rev-list", `--before=@${times[right]} +0000`, ids[left]!),
    since: pair >= 10 ? null : git.lines(dir, "rev-list", `--since=@${times[right]} +0000`, ids[left]!),
    ranges:
      skewed || pair >= 10
        ? null
        : [
            [`--since=@${soon(times, right)} +0000`],
            ["--ancestry-path"],
            ["--ancestry-path", `--since=@${soon(times, right)} +0000`],
          ].map((args) => git.lines(dir, "rev-list", ...args, ids[left]!, `^${ids[right]}`)),
    bounds:
      pair >= 10
        ? null
        : bounded(history, left, right, skewed).map(([, ...args]) => git.lines(dir, "rev-list", "--boundary", ...args)),
  }));
}

/** Compares every question about pairs of a history with what git told of them. */
function compare(dir: string, history: History, all: readonly Told[]): void {
  const { ids, parents, times } = history;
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
    if (told.since !== null) {
      expect(git.open(dir).logSync({ from, since: before }), named).toEqual(told.since);
    }
    // In a range an older commit takes all it leads to with it, and a path to `not` is one of the commits left
    const at = soon(times, told.right);
    const range1 = told.log.map((id) => number.get(id)!).filter((one) => !inRight.has(one));
    const hidden = new Set(range1.filter((one) => times[one]! < at).flatMap((one) => [...reached[one]!]));
    const recent = range1.filter((one) => !hidden.has(one));
    const onPath = (left: readonly number[]) => {
      const path = new Set([told.right]);
      for (const one of [...left].sort((x, y) => x - y)) {
        if (parents[one]!.some((parent) => path.has(parent))) {
          path.add(one);
        }
      }
      return left.filter((one) => path.has(one));
    };
    const ranges = [recent, onPath(range1), onPath(recent)].map((left) => left.map((one) => ids[one]!));
    if (told.ranges !== null) {
      expect(ranges, named).toEqual(told.ranges);
    }
    const since = at * 1000;
    expect(git.open(dir).logSync({ from, not, since }), named).toEqual(ranges[0]);
    expect(git.open(dir).logSync({ from, not, ancestryPath: true }), named).toEqual(ranges[1]);
    expect(git.open(dir).logSync({ from, not, since, ancestryPath: true }), named).toEqual(ranges[2]);
    for (const [i, bounds] of (told.bounds ?? []).entries()) {
      const [options, ...args] = bounded(history, told.left, told.right, told.ranges === null)[i]!;
      const given = git.open(dir).logSync({ ...options, boundary: true })!;
      const ordered = (ids: readonly string[]) => (options.firstParent ? sorted(ids) : ids); // as git has read them
      expect(ordered(given), args.join(" ")).toEqual(ordered(bounds));
    }
  }
}

/** A repository of a generated history, with what git told of `count` pairs before a commit-graph was there. */
function generate(seed: number, count: number, skewed: boolean, formats?: readonly string[]) {
  const { parents, times } = shape(seed, SIZE, skewed);
  const dir = git.init(formats);
  const history = git.import(dir, parents, times);
  return { dir, history, told: tell(dir, history, pairsOf(seed, SIZE, count), skewed) };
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

/** Keeps beside `dir`, a fixture being built, its commit-graph in each of `states` of {@link STATES}. */
function keepGraphs(dir: string, states: readonly string[]): void {
  const now = `${dir}-graphs/now`;
  cpSync(graphs(dir), now, { recursive: true });
  const back = () => {
    rmSync(graphs(dir), { recursive: true, force: true });
    cpSync(now, graphs(dir), { recursive: true });
  };
  for (const state of states) {
    STATES[state]!(dir);
    cpSync(graphs(dir), `${dir}-graphs/${state}`, { recursive: true });
    back();
  }
}

/** Puts the commit-graph of `dir`, a copy, in a state {@link keepGraphs} kept. */
function putGraphs(dir: string, state: string): void {
  rmSync(graphs(dir), { recursive: true, force: true });
  cpSync(`${dir}-graphs/${state}`, graphs(dir), { recursive: true });
}

const NONE_AND_ONE = ["no commit-graph", "a commit-graph"];

/** A copy of what {@link generate} makes, for one GitRepository to answer in through each state of its commit-graph. */
const generated = (seed: number, count: number, skewed: boolean, formats?: readonly string[]) =>
  copied(
    shared(`history ${seed} ${count} ${skewed} ${formats?.join(" ")}`, () => {
      const made = generate(seed, count, skewed, formats);
      keepGraphs(made.dir, Object.keys(STATES));
      return made;
    }),
  );

describe("questions about pairs of commits", () => {
  it.each(FORMATS)("list the best common ancestors of one time in git's order, in %s", async (_, formats) => {
    const { dir, ids } = copied(
      kept(() => {
        const { parents, times } = shape(3, 80, false);
        const dir = git.init(formats);
        const at = times[0]!;
        const ids = git.import(
          dir,
          parents,
          times.map(() => at),
        ).ids;
        keepGraphs(dir, NONE_AND_ONE);
        return { dir, ids };
      }),
    );
    for (const state of NONE_AND_ONE) {
      putGraphs(dir, state);
      const moment = new GitRepository({ root: dir, env: git.env, revalidate: false }); // which are worth the asking
      const several = ids.flatMap((left) =>
        ids.flatMap((right) => (moment.mergeBasesSync(left, right)!.length > 1 ? [{ left, right }] : [])),
      );
      const some = several
        .filter((_pair, i) => i % Math.ceil(several.length / 20) === 0)
        .map(({ left, right }) => ({ left, right, bases: git.open(dir).mergeBasesSync(left, right) }));
      expect(some.length, state).toBeGreaterThan(9);
      const told = await keepAnswers(async () =>
        some.map(({ left, right }) => ({ left, right, bases: git.lines(dir, "merge-base", "--all", left, right) })),
      );
      expect(some, state).toEqual(told);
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
      putGraphs(dir, state);
      expect(told.some((pair) => pair.bases.length > 1)).toBe(true);
      expect(told[0]!.ranges === null || [0, 1, 2].every((i) => told.some((pair) => pair.ranges![i]!.length > 1))).toBe(
        true,
      );
      const bounding = told.flatMap((pair) => pair.bounds ?? []).map((ids) => ids.filter((id) => id.startsWith("-")));
      expect(bounding.filter((ids) => ids.length > 2).length).toBeGreaterThan(5);
      compare(dir, history, told);
      const reached = reach(history.parents);
      for (const { right } of told) {
        const refs = git.open(dir).refsContainingSync(history.ids[right]!, { prefix: "refs/heads/" })!;
        const expected = reached.flatMap((of, i) => (of.has(right) ? [`refs/heads/b${i}`] : []));
        expect(sorted(refs.map((ref) => ref.name)), `${right}`).toEqual(sorted(expected));
      }
    });
  });

  it("are answered where a generation is further from its commit's time than 31 bits hold", () => {
    const { dir, history, told } = kept(() => {
      const dir = git.init();
      const history = git.import(dir, [[], [0], [1], [0], [2, 3]], [8000000000, 5, 6, 7, 8]);
      const told = tell(
        dir,
        history,
        [0, 1, 2, 3, 4].flatMap((a) => [0, 1, 2, 3, 4].map((b) => [a, b] as const)),
      );
      git.run(dir, ["commit-graph", "write", "--reachable"]);
      return { dir, history, told };
    });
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

  it("counts the parents a shallow clone or a graft leaves a commit, as git does", async () => {
    const { dir, ids } = copied(
      kept(() => {
        const dir = git.init();
        const ids = git.import(dir, [[], [0], [1], [2], [1, 3]], [10, 20, 30, 40, 50]).ids;
        git.run(dir, ["update-ref", "HEAD", "b4"]);
        return { dir, ids };
      }),
    );
    const count = () =>
      [0, 1].map((maxParents) => {
        const expected = git.lines(dir, "log", "--format=%H", `--max-parents=${maxParents}`);
        expect(git.open(dir).logSync({ maxParents }), `${maxParents}`).toEqual(expected);
        const records = named(dir, `--max-parents=${maxParents}`);
        expect(git.open(dir).logRecordsSync({ maxParents }), `${maxParents}`).toEqual(records);
        const told = shown(dir, `--max-parents=${maxParents}`);
        expect(git.open(dir).logRecordsSync({ maxParents, fields: SHOWN }), `${maxParents}`).toEqual(told);
        return expected;
      });
    const counted = () => keepAnswers(async () => count());
    expect(await counted()).toEqual([[ids[0]], [ids[3], ids[2], ids[1], ids[0]]]);
    writeFileSync(join(dir, ".git/shallow"), `${ids[2]}\n`);
    expect(await counted()).toEqual([
      [ids[2], ids[0]],
      [ids[3], ids[2], ids[1], ids[0]],
    ]);
    rmSync(join(dir, ".git/shallow"));
    mkdirSync(join(dir, ".git/info"), { recursive: true });
    writeFileSync(join(dir, ".git/info/grafts"), `${ids[4]} ${ids[3]}\n${ids[3]}\n`);
    expect(await counted()).toEqual([[ids[3]], [ids[4], ids[3]]]);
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

  it("gives the commits committed by a time, one of its very second too, as git does", async () => {
    const at = 1700000000;
    const { dir, ids } = copied(
      kept(() => {
        const dir = git.init();
        // b1 is newer than what follows it
        const ids = git.import(dir, [[], [0], [1], [2], [0, 3]], [at, at + 90, at + 10, at + 20, at + 30]).ids;
        keepGraphs(dir, NONE_AND_ONE);
        return { dir, ids };
      }),
    );
    const same = (seconds: number, options: GitLogOptions, ...args: string[]) => {
      const expected = git.lines(dir, "log", "--format=%H", `--before=@${seconds} +0000`, ...args, "b3");
      const given = { from: "b3", ...options };
      for (const before of [seconds * 1000, seconds * 1000 + 999, seconds * 1000 + 0.5]) {
        expect(git.open(dir).logSync({ ...given, before }), `${before} ${args.join(" ")}`).toEqual(expected);
      }
      return expected;
    };
    for (const state of NONE_AND_ONE) {
      putGraphs(dir, state);
      await keepAnswers(async () => {
        expect(same(at + 20, {})).toEqual([ids[3], ids[2], ids[0]]);
        expect(same(at + 19, {})).toEqual([ids[2], ids[0]]);
        expect(same(at + 19, { limit: 1 }, "-1")).toEqual([ids[2]]);
        expect(same(at + 19, { maxParents: 0 }, "--max-parents=0")).toEqual([ids[0]]);
        expect(same(at + 19, { message: "word2" }, "-F", "--grep=word2")).toEqual([ids[2]]);
        expect(same(at - 1, {})).toEqual([]);
      });
    }
    expect(git.open(dir).logSync({ from: "b3", before: Infinity })).toHaveLength(4);
    expect(git.open(dir).logSync({ from: "b3", before: -1 })).toEqual([]);
    expect(git.open(dir).logSync({ from: "none", before: -1 })).toBeNull();
  });

  it("goes through no commit older than since, and in a range leaves all such a one leads to, as git does", () => {
    const { dir, ids } = kept(() => {
      const dir = git.init();
      // b1 is newer than b2, by which b3 leads to it too, and b4 by b2 alone
      const parents = [[], [0], [1], [1, 2], [2]];
      return { dir, ids: git.import(dir, parents, [1000, 1020, 1005, 1030, 1040]).ids };
    });
    const same = (from: string, options: GitLogOptions, ...args: string[]) => {
      const expected = git.lines(dir, "log", "--format=%H", "--since=@1010 +0000", ...args, from);
      for (const since of [1010_000, 1010_999.5]) {
        expect(git.open(dir).logSync({ from, since, ...options }), `${from} ${args.join(" ")}`).toEqual(expected);
      }
      return expected;
    };
    expect(same("b3", {})).toEqual([ids[3], ids[1]]);
    expect(same("b4", {})).toEqual([ids[4]]);
    expect(same("b3", { limit: 1 }, "-1")).toEqual([ids[3]]);
    expect(same("b3", { maxParents: 1 }, "--no-merges")).toEqual([ids[1]]);
    expect(same("b3", { message: "word1" }, "-F", "--grep=word1")).toEqual([ids[1]]);
    expect(same("b3", { not: "b0" }, "^b0")).toEqual([ids[3]]);
    for (const [since, count] of [
      [-1, 5],
      [Number.NEGATIVE_INFINITY, 5],
      [1005_000, 4],
      [1006_000, 3],
      [Number.POSITIVE_INFINITY, 0],
    ] as const) {
      expect(git.open(dir).logSync({ from: ["b3", "b4"], since }), `${since}`).toHaveLength(count);
    }
  });

  it("gives the commits on the way from those left out, the other options choosing of them, as git does", () => {
    const dir = kept(() => {
      const dir = git.init();
      // b2 leaves b0's line for another root; b5 merges the two
      git.import(dir, [[], [0], [], [1], [2], [3, 4], [5]], [10, 20, 30, 40, 50, 60, 70]);
      return dir;
    });
    const same = (options: GitLogOptions, ...args: string[]) => {
      const expected = git.lines(dir, "log", "--format=%s", "--ancestry-path", ...args, "b6");
      const ids = git.open(dir).logSync({ from: "b6", ancestryPath: true, ...options })!;
      expect(git.lines(dir, "log", "--no-walk=unsorted", "--format=%s", ...ids, "--"), args.join(" ")).toEqual(
        expected,
      );
      return expected.map((subject) => Number(subject.slice("commit ".length)));
    };
    expect(same({ not: "b1" }, "^b1")).toEqual([6, 5, 3]);
    expect(same({ not: ["b1", "b2"] }, "^b1", "^b2")).toEqual([6, 5, 4, 3]);
    expect(same({ not: "b4", firstParent: true }, "^b4", "--first-parent")).toEqual([6, 5]);
    expect(same({ not: ["b0", "b2"], firstParent: true }, "^b0", "^b2", "--first-parent")).toEqual([6, 5, 3, 1]);
    expect(same({ not: "b1", maxParents: 1, limit: 1 }, "^b1", "--no-merges", "-1")).toEqual([6]);
    expect(same({ not: "b1", message: "word3" }, "^b1", "-F", "--grep=word3")).toEqual([3]);
    expect(same({ not: "b1", before: 60_000 }, "^b1", "--before=@60 +0000")).toEqual([5, 3]);
    for (const not of [undefined, [], "b1^{tree}"]) {
      expect(git.open(dir).logSync({ from: "b6", not, ancestryPath: true }), String(not)).toBeNull();
    }
    expect(git.ask(dir, ["log", "--ancestry-path", "b6"])).toBeNull();
    expect(git.ask(dir, ["log", "--ancestry-path", "b6", "^b1^{tree}"])).toBeNull();
  });

  it("refuses a number of parents or a time that is none", async () => {
    // @ts-expect-error deliberate wrong type
    expect(() => git.open(git.root).logSync({ since: "yesterday" })).toThrow(/^log: since must be a number$/);
    expect(() => git.open(git.root).logRecordsSync({ since: Number.NaN })).toThrow(
      /^logRecords: since must be a number$/,
    );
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

  it("takes a commit's message as git log -F --grep searches it", async () => {
    const { dir, odd } = copied(
      kept(() => {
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
        keepGraphs(dir, NONE_AND_ONE);
        return { dir, odd };
      }),
    );
    for (const state of NONE_AND_ONE) {
      putGraphs(dir, state);
      await keepAnswers(async () => {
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
      });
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
    const written = (): { readonly dir: string; readonly from: readonly string[] } =>
      shared("messages", () => {
        const made = git.init();
        const head = `tree ${git.write(made, "tree", "")}\nauthor t <t@t> 5 +0000\ncommitter t <t@t> 5 +0000\n`;
        const from = messages.map(([encoding, message]) => {
          const start = `${head}${encoding === undefined ? "" : `encoding ${encoding}\n`}\n`;
          return git.write(made, "commit", Buffer.concat([Buffer.from(start), Buffer.from(message)]));
        });
        return { dir: made, from };
      });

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
      const { dir, from } = next(written(), (now) => {
        for (const [key, value] of Object.entries({ logOutputEncoding: log, commitEncoding: commit })) {
          if (value !== undefined) {
            git.run(now.dir, ["config", `i18n.${key}`, value]);
          }
        }
      });
      for (const message of asked) {
        // Not git log, which writes the ids themselves in the encoding
        const expected = git.lines(dir, "rev-list", "-F", `--grep=${message}`, ...from);
        expect(git.open(dir).logSync({ from, message }), message).toEqual(expected);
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

describe("GitRepository.logRecords", () => {
  it.each(FORMATS)("gives each commit with the files git log --name-status names, in %s", async (_, formats) => {
    const { dir, order } = kept(() => {
      const dir = git.init(formats);
      const submodule = (digit: string) => digit.repeat(git.write(dir, "tree", "").length);
      const text = (line: string) => `data <<.\n${"same line\n".repeat(20)}${line}\n.\n`;
      const commits: [mark: number, from: string, changes: string][] = [
        [1, "", `M 100644 inline old\n${text("1")}M 100644 inline gone\n${text("other")}`],
        [2, "from :1", `D old\nM 100755 inline a/new\n${text("2")}M 160000 ${submodule("1")} sub\n`],
        [
          3,
          "from :2",
          `D gone\nM 120000 inline a/new\ndata 2\nto\nM 100644 inline "caf\\303\\251\\n \\"x"\n${text("3")}`,
        ],
        [4, "from :3", ""],
        [5, "from :1", `M 100644 inline side\ndata 1\ns\n`],
        [6, "from :4\nmerge :5", `M 160000 ${submodule("2")} sub\nM 100644 inline side\ndata 1\ns\n`],
        [7, "from :6", `M 100644 inline side\ndata 1\nt\n`],
      ];
      const input = commits.map(([mark, from, changes]) => {
        const head = `commit refs/heads/main\nmark :${mark}\ncommitter t <t@t> ${mark} +0000\ndata 1\nm\n`;
        return `${head}${from === "" ? "" : `${from}\n`}${changes}\n`;
      });
      git.run(dir, ["fast-import", "--quiet", "--force"], input.join(""));
      const order = join(dir, ".git", "order");
      writeFileSync(order, "sub\nside\ngone\n");
      return { dir, order };
    });
    const repository = git.open(dir);
    const none = named(dir, "--no-renames");
    expect(none.map((record) => record.files.length)).toEqual([1, 0, 1, 0, 3, 3, 2]);
    expect(repository.logRecordsSync()).toEqual(none);
    const renames = named(dir, "-M", "-l0");
    const statuses = renames.flatMap((record) => record.files.map((file) => file.status));
    expect(statuses.sort().join("")).toBe("AAAAMRRT");
    expect(await repository.logRecords({ renames: true })).toEqual(renames);
    const first = named(dir, "--first-parent", "--no-renames");
    expect(first[1]!.files).toHaveLength(2);
    expect(repository.logRecordsSync({ firstParent: true })).toEqual(first);
    const some = repository.logRecordsSync({ not: "HEAD~3", maxParents: 1, limit: 1 });
    expect(some).toEqual(named(dir, "--no-renames", "--no-merges", "-1", "^HEAD~3", "HEAD"));
    const bounded = repository.logRecordsSync({ not: "HEAD~3", boundary: true });
    expect(bounded).toEqual(named(dir, "--no-renames", "--boundary", "^HEAD~3", "HEAD"));
    expect(bounded!.map((record) => record.boundary)).toContain(true);
    const merge = named(dir, "--no-renames", "--boundary", "--first-parent", "-1");
    expect(repository.logRecordsSync({ firstParent: true, limit: 1, boundary: true })).toEqual(merge);
    expect(repository.logRecordsSync({ limit: 0 })).toEqual([]);
    expect(repository.logRecordsSync({ from: "none" })).toBeNull();

    // The files beside other fields, in any order asked
    const both = shown(dir, "--boundary", "^HEAD~3", "HEAD").map(({ id, tree, boundary }, i) => {
      return { id, boundary, tree, files: bounded![i]!.files };
    });
    expect(repository.logRecordsSync({ not: "HEAD~3", boundary: true, fields: ["files", "tree"] })).toEqual(both);
    const parents = shown(dir).map((commit) => commit.parents);
    const renamed = renames.map((commit, i) => ({ ...commit, parents: parents[i] }));
    expect(await repository.logRecords({ renames: true, fields: ["parents", "files"] })).toEqual(renamed);

    // Of git's config the order alone is followed
    const configured = (entries: Record<string, string>) => ({
      ...git.env,
      GIT_CONFIG_COUNT: String(Object.keys(entries).length),
      ...Object.fromEntries(
        Object.entries(entries).flatMap(([key, value], i) => [
          [`GIT_CONFIG_KEY_${i}`, key],
          [`GIT_CONFIG_VALUE_${i}`, value],
        ]),
      ),
    });
    const others = { "log.showRoot": "false", "log.diffMerges": "separate", "diff.renames": "true" };
    const env = configured({ ...others, "diff.ignoreSubmodules": "all", "diff.orderFile": order });
    const ordered = named(dir, "--no-renames", `-O${order}`);
    expect(ordered).not.toEqual(none);
    expect(new GitRepository({ root: dir, env }).logRecordsSync()).toEqual(ordered);
    // But a value git refuses, in the user's config too
    const config = join(git.root, "refused-config");
    const user = { ...git.env, GIT_CONFIG_GLOBAL: config };
    for (const refused of ["[log]\nshowRoot = maybe\n", "[diff]\nrenames = foo\n", "[core]\nabbrev = 2\n"]) {
      writeFileSync(config, refused);
      expect(git.ask(dir, ["log", "--name-status"], user), refused).toBeNull();
      const repository = new GitRepository({ root: dir, env: user });
      expect(repository.logRecordsSync(), refused).toBeNull();
      expect(repository.logRecordsSync({ fields: SHOWN }), refused).toEqual(shown(dir)); // no file compared
    }
  });
});

describe("GitRepository.logRecords with fields", () => {
  it.each(FORMATS)("gives those asked as git log does, whatever the commit-graph holds, in %s", async (_, formats) => {
    const dir = generated(8, 4, true, formats).dir;
    const [all, bounded] = await keepAnswers(async () => [shown(dir, "b299"), shown(dir, "--boundary", "-9", "b299")]);
    expect(Math.max(...all!.map((commit) => commit.parents.length))).toBeGreaterThan(2);
    expect(bounded!.filter((commit) => commit.boundary).length).toBeGreaterThan(1);
    for (const state of Object.keys(STATES)) {
      putGraphs(dir, state);
      const repository = git.open(dir);
      // The second time from what the first kept
      for (const time of ["first", "second"]) {
        expect(repository.logRecordsSync({ from: "b299", fields: SHOWN }), `${state}, ${time}`).toEqual(all);
      }
      const limited = await git.open(dir).logRecords({ from: "b299", limit: 9, boundary: true, fields: SHOWN });
      expect(limited, state).toEqual(bounded);
      for (let asked = 0; asked < 7; ++asked) {
        const fields = SHOWN.filter((_field, i) => (asked & (1 << i)) !== 0);
        const some = all!.map((commit) =>
          Object.fromEntries((["id", "boundary", ...fields] as const).map((key) => [key, commit[key]])),
        );
        expect(git.open(dir).logRecordsSync({ from: "b299", fields }), `${state}: ${fields.join(" ")}`).toEqual(some);
      }
    }
    expect(git.open(dir).logRecordsSync({ from: "b299", limit: 0, fields: SHOWN })).toEqual([]);
    expect(git.open(dir).logRecordsSync({ from: "none", fields: SHOWN })).toBeNull();
  });

  it("refuses fields that are no list of its own", async () => {
    const repository = git.open(git.root);
    const refused = /^logRecords: fields must be an array of parents, tree, commitTime, files$/;
    for (const fields of ["tree", ["tree", "message"], ["toString"], [undefined], [1], {}]) {
      // @ts-expect-error deliberate wrong type
      expect(() => repository.logRecordsSync({ fields }), JSON.stringify(fields)).toThrow(refused);
      // @ts-expect-error deliberate wrong type
      await expect(repository.logRecords({ fields }), JSON.stringify(fields)).rejects.toThrow(refused);
    }
  });
});

describe("GitRepository.mergedInto, refsContaining", () => {
  it.each(FORMATS)("list the refs git for-each-ref --merged, --contains do, in %s", async (_, formats) => {
    const dir = copied(
      kept(() => {
        const { parents, times } = shape(6, 100, true);
        const dir = git.init(formats);
        git.import(dir, parents, times);
        git.run(dir, ["tag", "-a", "-m", "t", "v1", "b40"]);
        git.run(dir, ["tag", "-a", "-m", "t", "v1-again", "v1"]);
        git.run(dir, ["tag", "-a", "-m", "t", "of-tree", "b1^{tree}"]);
        git.run(dir, ["tag", "tree", "b1^{tree}"]);
        git.run(dir, ["symbolic-ref", "refs/heads/sym", "refs/heads/b30"]);
        keepGraphs(dir, NONE_AND_ONE);
        return dir;
      }),
    );
    for (const state of NONE_AND_ONE) {
      putGraphs(dir, state);
      await keepAnswers(async () => {
        for (const revision of ["b99", "b98", "b50", "v1-again", "b0"]) {
          for (const prefix of ["refs/", "refs/heads/", "refs/tags", "refs/heads/b4", "refs/none/"]) {
            const format = "--format=%(objectname) %(refname)";
            const merged = git.open(dir).mergedIntoSync(revision, { prefix })!;
            const containing = git.open(dir).refsContainingSync(revision, { prefix })!;
            for (const [option, refs] of Object.entries({ merged, contains: containing })) {
              const args = [`--${option}=${revision}`, prefix];
              expect(
                refs.map(({ oid, name }) => `${oid} ${name}`),
                args.join(" "),
              ).toEqual(git.lines(dir, "for-each-ref", format, ...args));
            }
          }
        }
      });
    }
    const repository = git.open(dir);
    expect(await repository.mergedInto("b99")).toEqual(repository.mergedIntoSync("b99"));
    expect(await repository.refsContaining("b0")).toEqual(repository.refsContainingSync("b0"));
    const missing = git.line(dir, "commit-tree", "b1^{tree}", "-m", "missing");
    git.run(dir, ["update-ref", "refs/heads/missing", missing]);
    rmSync(join(dir, ".git/objects", missing.slice(0, 2), missing.slice(2)), { force: true });
    expect(repository.mergedIntoSync("b99")!.map((ref) => ref.name)).not.toContain("refs/heads/missing");
    const held = repository.refsContainingSync("b0")!.map((ref) => ref.name);
    expect(held).toEqual(git.lines(dir, "for-each-ref", "--format=%(refname)", "--contains=b0"));
    for (const revision of ["tree", "none", ":/one"]) {
      expect(git.open(dir).mergedIntoSync(revision), revision).toBeNull();
      expect(git.open(dir).refsContainingSync(revision), revision).toBeNull();
    }
  });
});

describe("a history cut or changed", () => {
  it.each(FORMATS)("ends where a shallow clone's does, whatever a commit-graph holds, in %s", async (_, formats) => {
    const { dir, clone } = copied(
      kept(() => {
        const { parents, times } = shape(7, 80, true);
        const dir = git.init(formats);
        git.import(dir, parents, times);
        git.run(dir, ["update-ref", "HEAD", "b79"]);
        const clone = `${dir}-shallow`;
        git.run(dir, [
          "clone",
          "-q",
          ...formats.filter((option) => option.startsWith("--ref")),
          "--depth=6",
          `file://${dir}`,
          clone,
        ]);
        STATES["a commit-graph"]!(dir);
        writeFileSync(join(dir, ".git/shallow"), readFileSync(join(clone, ".git/shallow")));
        return { dir, clone };
      }),
    );
    await keepAnswers(async () => {
      for (const root of [clone, dir]) {
        const heads = git.lines(root, "rev-parse", "HEAD", "HEAD~1", "HEAD~3");
        const ends = readFileSync(join(root, ".git/shallow"), "latin1").trim().split("\n");
        for (const from of [...heads, ...ends]) {
          expect(git.open(root).logSync({ from }), from).toEqual(git.lines(root, "log", "--format=%H", from));
          expect(git.open(root).logRecordsSync({ from, fields: SHOWN }), from).toEqual(shown(root, from));
          expect(git.open(root).resolveSync([`${from}^`, `${from}~2`]), from).toEqual(
            ["^", "~2"].map((rest) => git.ask(root, ["rev-parse", "--verify", "-q", from + rest])?.trim() || null),
          );
          const bases = git.ask(root, ["merge-base", "--all", from, ends[0]!])!.split("\n").filter(Boolean);
          expect(sorted(git.open(root).mergeBasesSync(from, ends[0]!)!), from).toEqual(sorted(bases));
        }
      }
    });
    writeFileSync(join(dir, ".git/shallow"), "no id\n");
    expect(await keepAnswers(async () => git.ask(dir, ["rev-list", "HEAD"]))).toBeNull();
    expect(git.open(dir).logSync()).toBeNull();
  });

  it.each(FORMATS)(
    "goes by grafts and replaced objects, and is git's to tell where variables name other refs or objects, in %s",
    async (_, formats) => {
      const { dir, ids } = copied(
        kept(() => {
          const dir = git.init(formats);
          return { dir, ids: git.import(dir, [[], [0], [1]], [1, 2, 3]).ids };
        }),
      );
      const lists = () => keepAnswers(async () => git.lines(dir, "rev-list", "b2"));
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
      expect(await lists()).toEqual([ids[2], ids[0]]);
      expect(ask()).toEqual([ids[2], ids[0]]);
      const grafted = await keepAnswers(async () => shown(dir, "b2"));
      expect(grafted.map((commit) => commit.parents)).toEqual([[ids[0]], []]);
      expect(git.open(dir).logRecordsSync({ from: "b2", fields: SHOWN })).toEqual(grafted);
      writeFileSync(grafts, "");
      expect(ask()).toEqual(full);
      git.run(dir, ["replace", ids[1]!, ids[0]!]);
      expect(await lists()).toEqual([ids[2], ids[1]]);
      expect(ask()).toEqual([ids[2], ids[1]]);
      const told = await keepAnswers(async () => shown(dir, "b2"));
      expect(told.map((commit) => commit.parents)).toEqual([[ids[1]], []]);
      expect(git.open(dir).logRecordsSync({ from: "b2", fields: SHOWN })).toEqual(told);
      const plain = { ...git.env, GIT_NO_REPLACE_OBJECTS: "1" };
      await keepAnswers(async () => {
        for (const env of [plain, { ...plain, GIT_REPLACE_REF_BASE: "refs/other/" }]) {
          expect(ask(env)).toEqual(git.run(dir, ["rev-list", "b2"], undefined, env).toString().trim().split("\n"));
        }
      });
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
    const { dir, ids, layer } = copied(
      kept(() => {
        const { dir, ids } = cut([], "a commit-graph");
        const chains = join(graphs(dir), "commit-graphs");
        const layer = readFileSync(join(graphs(dir), "commit-graph"))
          .toString("hex")
          .slice(-ids[0]!.length);
        mkdirSync(chains);
        renameSync(join(graphs(dir), "commit-graph"), join(chains, `graph-${layer}.graph`));
        return { dir, ids, layer };
      }),
    );
    const chains = join(graphs(dir), "commit-graphs");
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
    const made = kept(() => {
      const { dir, ids } = cut(formats, "no commit-graph");
      const blob = git.write(dir, "blob", "no commit");
      const by = "t <t@t> 5 +0000";
      const tree = `tree ${git.write(dir, "tree", "")}\n`;
      // one more branch to walk on by when the gone one is met
      const older = git.write(dir, "commit", `${tree}author t <t@t> 0 +0000\ncommitter t <t@t> 0 +0000\n\nolder\n`);
      git.run(dir, ["update-ref", "refs/heads/older", older]);
      const head = `${tree}parent ${blob}\nauthor ${by}\ncommitter ${by}\n\nodd\n`;
      return { dir, ids, blob, odd: git.write(dir, "commit", head) };
    });
    const { dir, ids, blob, odd } = copied(made);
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
    expect(() => repository.refsContainingSync("b0")).toThrow(damaged);
    // without the tags, which lead to it themselves
    expect(() => repository.refsContainingSync("b0", { prefix: "refs/heads/" })).toThrow(damaged);
    expect(git.ask(dir, ["for-each-ref", "--contains=b0", "refs/heads/"])).toBeNull();
    // named itself, by a ref or its id, it is no object, as to git
    const asked = ["b1", gone, `${gone}^{commit}`, "b1^{tree}"];
    const parsed = asked.map((revision) => lines("rev-parse", "--verify", "-q", revision)?.[0] ?? null);
    expect(repository.resolveSync(asked)).toEqual(parsed);
    expect(repository.logSync({ from: "b1" })).toEqual(lines("rev-list", "b1"));
    // the last commit given names it, or what is no commit, which log() has no need to read
    const graphed = kept(() => cut(formats, "a commit-graph").dir);
    for (const root of [dir, graphed]) {
      expect(git.open(root).logSync({ from: "b3", limit: 2 }), root).toEqual([ids[3], ids[2]]);
      expect(git.open(root).logRecordsSync({ from: "b3", limit: 1 }), root).toEqual([
        { id: ids[3], boundary: false, files: [{ status: "A", path: "f3", oldPath: null }] },
      ]);
    }
    // a boundary commit is read, from the graph where that has it
    const bounded = { from: "b3", limit: 2, boundary: true };
    expect(() => repository.logSync(bounded)).toThrow(damaged);
    expect(lines("rev-list", "-2", "--boundary", "b3")).toBeNull();
    expect(git.open(graphed).logSync(bounded)).toEqual([ids[3], ids[2], `-${gone}`]);
    const outcome = (root: string, options: GitLogOptions) => {
      try {
        return git.open(root).logRecordsSync(options);
      } catch (error) {
        return error instanceof GitRepositoryDamagedError ? error.object : error;
      }
    };
    const both = [{ from: "b3", limit: 2 }, { from: "b3" }, { from: "b1", limit: 1 }];
    expect(both.map((options) => outcome(dir, options))).toEqual([gone, gone, null]);
    expect([{ limit: 1 }, {}].map((options) => outcome(dir, { from: odd, ...options }))).toEqual([blob, blob]);
    expect(git.ask(dir, ["log", "-1", "--name-status", odd])).toBeNull();
    // the commit-graph has it, by which the walk goes on: b1 is the first given of those to its time
    const byGraph = [...both, { from: "b3", before: 2000 }];
    expect(byGraph.map((options) => outcome(graphed, options))).toEqual([null, null, null, null]);
    const unread = byGraph.map((options) => git.open(graphed).logRecordsSync({ ...options, fields: SHOWN }));
    expect(unread.map((commits) => commits?.map((commit) => commit.id))).toEqual([
      [ids[3], ids[2]],
      [ids[3], ids[2], gone, ids[0]],
      [gone],
      [gone, ids[0]],
    ]);
    // where a graft names it the parent there is no answer, nor a word of damage
    mkdirSync(join(dir, ".git/info"), { recursive: true });
    writeFileSync(join(dir, ".git/info/grafts"), `${ids[2]} ${gone}\n`);
    expect(repository.logSync(bounded)).toBeNull();
    expect(lines("rev-list", "-2", "--boundary", "b3")).toBeNull();
    expect(repository.refsContainingSync("b0", { prefix: "refs/heads/" })).toBeNull();
    expect(git.ask(dir, ["for-each-ref", "--contains=b0", "refs/heads/"])).toBeNull();
  });

  it.each(FORMATS)("is read at each call: a commit made, HEAD moved, revalidated or not, in %s", async (_, formats) => {
    const dir = copied(
      kept(() => {
        const dir = git.init(formats);
        git.import(dir, [[], [0], [1], [0]], [1, 2, 3, 4]);
        return dir;
      }),
    );
    const moment = new GitRepository({ root: dir, env: git.env, revalidate: false });
    const seen = new Set<string>();
    const compareAll = () => {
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
    const look = () => keepAnswers(async () => compareAll());
    git.run(dir, ["symbolic-ref", "HEAD", "refs/heads/b1"]);
    await look();
    git.run(dir, ["commit", "-q", "--allow-empty", "-m", "more"]);
    await look();
    STATES["a commit-graph"]!(dir);
    git.run(dir, ["symbolic-ref", "HEAD", "refs/heads/b2"]);
    await look();
    git.run(dir, ["commit", "-q", "--allow-empty", "-m", "outside the commit-graph"]);
    await look();
    expect(seen.size).toBe(4);
  });

  it("follows core.commitGraph at once, or not revalidated only after clear()", async () => {
    const dir = copied(kept(() => cut([], "a commit-graph").dir));
    // Asked from a folder below the top: a state of its own, not the one the revalidating objects publish to
    mkdirSync(join(dir, "below"));
    const moment = new GitRepository({ root: join(dir, "below"), env: git.env, revalidate: false });
    const all = await keepAnswers(async () => git.lines(dir, "rev-list", "b3"));
    expect([git.open(dir), moment].map((repository) => repository.logSync({ from: "b3" }))).toEqual([all, all]);
    appendFileSync(join(dir, ".git/config"), "[core]\n\tcommitGraph = false\n");
    expect(await keepAnswers(async () => git.ask(dir, ["rev-list", "b3"]))).toBeNull();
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
    whole = readFileSync(`${dir}-graphs/a commit-graph/commit-graph`);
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
    const chained = copied(
      kept(() => {
        const chained = git.init(formats);
        git.import(chained, parents, times);
        STATES["a chain of them, behind the refs"]!(chained);
        return chained;
      }),
    );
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
    const borrower = copied(
      kept(() => {
        const dir = generate(8, 0, true, formats).dir;
        git.run(dir, ["commit-graph", "write", "--stdin-commits"], `${ids[100]}\n`);
        const borrower = git.init(formats);
        writeFileSync(join(borrower, ".git/objects/info/alternates"), `${join(dir, ".git/objects")}\n`);
        cpSync(graphs(borrower), `${borrower}-graphs/none`, { recursive: true });
        for (const commit of [150, 299]) {
          const write = ["commit-graph", "write", "--split=no-merge", "--stdin-commits"];
          git.run(borrower, write, `${ids[commit]}\n`);
        }
        cpSync(graphs(borrower), `${borrower}-graphs/chain`, { recursive: true });
        return borrower;
      }),
    );
    putGraphs(borrower, "none");
    compare(borrower, history, told);
    putGraphs(borrower, "chain");
    expect(existsSync(join(graphs(borrower), "commit-graphs/commit-graph-chain"))).toBe(true);
    compare(borrower, history, told);
  });
});
