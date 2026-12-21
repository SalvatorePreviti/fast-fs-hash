import { availableParallelism } from "node:os";

import { describe, expect, it, type RunnerTestFile, type RunnerTestSuite, vi } from "vite-plus/test";

import RowsRunner, { keepShare } from "../_rows-runner";
import { listShares } from "../_share-rows";

const INNER = "a file's rows by share/inner/";

/** Copies `suite` and those in it, whose rows stay the same objects. */
const copy = <Suite extends RunnerTestSuite>(suite: Suite): Suite => ({
  ...suite,
  tasks: suite.tasks.map((task) => (task.type === "suite" ? copy(task) : task)),
});

/** A copy of `file` as it is where it is listed as `name`. */
function listedAs(name: string, file: RunnerTestFile): RunnerTestFile {
  const listed = { ...copy(file), filepath: name };
  keepShare(listed);
  return listed;
}

/** The names of the rows of `suite`, each after its suites', and of each suite with none. */
const namesOf = (suite: RunnerTestSuite, above = ""): string[] =>
  suite.tasks.flatMap((task) => {
    const name = above + task.name;
    return task.type !== "suite" ? [name] : task.tasks.length === 0 ? [`${name}/`] : namesOf(task, `${name}/`);
  });

const suitesOf = (suite: RunnerTestSuite): RunnerTestSuite[] =>
  suite.tasks.flatMap((task) => (task.type === "suite" ? [task, ...suitesOf(task)] : []));

describe("a file's rows by share", () => {
  it("are each in one of those listed", async (context) => {
    const file = context.task.file;
    const listed = (await listShares(glob, false)(["git-a"])).testFiles;
    expect(new Set(listed).size).toBe(Math.min(8, availableParallelism()));
    expect(listed.flatMap((name) => namesOf(listedAs(name, file))).sort()).toEqual(namesOf(file).sort());
  });

  it("are parted in turn, with no suite left by them empty", (context) => {
    const file = context.task.file;
    const rows = namesOf(file);
    const parted = [0, 1, 2].map((share) => namesOf(listedAs(`a.test.ts?rows=${share}of3`, file)));
    expect(parted).toEqual([0, 1, 2].map((share) => rows.filter((_, i) => i % 3 === share)));
    expect(namesOf(listedAs("a.test.ts", file))).toEqual(rows);
  });

  it("are followed by a suite that never had one, which fails", (context) => {
    const file = copy(context.task.file);
    file.tasks.push({ ...suitesOf(file)[0]!, name: "none", tasks: [] });
    const last = listedAs("a.test.ts?rows=98of99", file); // past the last row
    expect(namesOf(last)).toEqual(["none/"]);
    expect([last.mode, ...suitesOf(last).map((suite) => suite.mode)]).toEqual(["run", "run"]);
  });

  it("build nothing where none runs", (context) => {
    const file = copy(context.task.file);
    const inner = suitesOf(file)[1]!;
    inner.tasks = inner.tasks.map((task) => ({ ...task, mode: "skip" }));
    const modes = (name: string) => {
      const listed = listedAs(name, file);
      return [listed.mode, ...suitesOf(listed).map((suite) => suite.mode)];
    };
    expect(modes("a.test.ts?rows=5of99")).toEqual(["skip", "skip", "skip"]);
    expect(modes("a.test.ts?rows=1of4")).toEqual(["run", "run", "skip", "run"]);
    expect(modes("a.test.ts?rows=98of99")).toEqual(["skip"]);
  });

  it("leave out of the run the file of a share with none, and no other", async (context) => {
    const config = Reflect.get(globalThis, "__vitest_worker__").config;
    const before = config.passWithNoTests;
    const runner = new RowsRunner(config);
    const reported = vi.fn();
    runner.onCollected = reported;
    const file = context.task.file;
    const [none, some, empty] = ["a?rows=98of99", "a?rows=0of99", "a"].map((filepath) => ({ ...copy(file), filepath }));
    empty!.tasks = [];
    const files = [none!, some!, empty!];
    await runner.onCollected?.(files);
    expect(files).toEqual([some, empty]);
    expect(reported.mock.calls).toEqual([[[none, some, empty]]]);
    expect(none!.result?.state).toBe("skip");
    expect(config.passWithNoTests).toBe(before);
  });

  describe("inner", () => {
    it("b", (context) => expect(namesOf(context.task.file)).toContain(`${INNER}b`));
    it("c", (context) => expect(namesOf(context.task.file)).toContain(`${INNER}c`));
  });
});

/** Vitest's own, of two files: a filter is a part of a path, and none is all. */
const glob = async (filters: string[] = []) => ({
  testFiles: ["/t/git-a.test.ts", "/t/b.test.ts"].filter(
    (file) => filters.length === 0 || filters.some((filter) => file.includes(filter)),
  ),
  typecheckTestFiles: [],
});

describe("the files listed", () => {
  it.each([
    { filters: ["git-a.test.ts?rows=1of5"], listed: ["/t/git-a.test.ts?rows=1of5"] },
    { filters: ["git-a.test.ts?rows=1of5", "b.test"], listed: ["/t/b.test.ts", "/t/git-a.test.ts?rows=1of5"] },
    { filters: ["git-a.test.ts?rows=5of5"], listed: [] },
    { filters: ["b.test"], listed: ["/t/b.test.ts"] },
  ])("are those $filters ask for", async ({ filters, listed }) => {
    expect((await listShares(glob, false)(filters)).testFiles).toEqual(listed);
  });

  it("are whole where asked", async () => {
    const whole = listShares(glob, true);
    expect((await whole()).testFiles).toEqual(["/t/git-a.test.ts", "/t/b.test.ts"]);
    expect((await whole(["git-a.test.ts?rows=1of5"])).testFiles).toEqual(["/t/git-a.test.ts"]);
  });
});

it("last", (context) => expect(namesOf(context.task.file).at(-1)).toBe("last"));
