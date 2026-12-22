import { availableParallelism } from "node:os";

import {
  beforeEach,
  describe,
  expect,
  it,
  type RunnerTestFile,
  type RunnerTestSuite,
  TestRunner,
  vi,
} from "vite-plus/test";

import RowsRunner, { keepShare } from "../_rows-runner";
import { listShares, shareRows } from "../_share-rows";

const INNER = "a file's rows by share/inner/";

/** The hooks of the suites copied, which Vitest has only of those it collected. */
const copiedHooks = new WeakMap<RunnerTestSuite, ReturnType<typeof TestRunner.getSuiteHooks>>();
const hooksOf = TestRunner.getSuiteHooks;
beforeEach(() => {
  vi.spyOn(TestRunner, "getSuiteHooks").mockImplementation((suite) => copiedHooks.get(suite) ?? hooksOf(suite));
});

/** Copies `suite` and all in it. */
function copy<Suite extends RunnerTestSuite>(suite: Suite): Suite {
  const copied = { ...suite, tasks: suite.tasks.map((task) => (task.type === "suite" ? copy(task) : { ...task })) };
  copiedHooks.set(copied, TestRunner.getSuiteHooks(suite));
  return copied;
}

/** A copy of `file` with every row to run, whatever this run's filter took out. */
function unfiltered(file: RunnerTestFile): RunnerTestFile {
  const copied = copy(file);
  for (const suite of [copied, ...suitesOf(copied)]) {
    suite.mode = "run";
    for (const task of suite.tasks) {
      task.mode = "run";
    }
  }
  return copied;
}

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
    const file = unfiltered(context.task.file);
    file.tasks.push(Object.assign(copy(suitesOf(file)[0]!), { name: "none", tasks: [] }));
    const last = listedAs("a.test.ts?rows=98of99", file); // past the last row
    expect(namesOf(last)).toEqual(["none/"]);
    expect([last.mode, ...suitesOf(last).map((suite) => suite.mode)]).toEqual(["run", "run"]);
  });

  it("build nothing where none runs", (context) => {
    const file = unfiltered(context.task.file);
    const inner = suitesOf(file)[1]!;
    inner.tasks = inner.tasks.map((task) => ({ ...task, mode: "skip" }));
    const modes = (name: string) => {
      const listed = listedAs(name, file);
      return [listed.mode, ...suitesOf(listed).map((suite) => suite.mode)];
    };
    expect(modes("a.test.ts?rows=6of99")).toEqual(["skip", "skip", "skip"]);
    expect(modes("a.test.ts?rows=2of4")).toEqual(["run", "run", "skip", "run", "run"]);
    expect(modes("a.test.ts?rows=98of99")).toEqual(["skip"]);
  });

  it("are in one share together where their suite builds something before them", (context) => {
    const file = unfiltered(context.task.file);
    const inner = suitesOf(file)[1]!;
    copiedHooks.set(inner, { ...TestRunner.getSuiteHooks(inner), beforeAll: [() => {}] });
    const parted = [0, 1, 2].map((share) => namesOf(listedAs(`a.test.ts?rows=${share}of3`, file)));
    expect(parted.map((names) => names.filter((name) => name.startsWith(INNER)))).toContainEqual([
      `${INNER}b`,
      `${INNER}c`,
    ]);
    expect(parted.flat().sort()).toEqual(namesOf(file).sort());
  });

  it("leave out of the run the file of a share with none, and no other", async (context) => {
    const config = Reflect.get(globalThis, "__vitest_worker__").config;
    const before = config.passWithNoTests;
    const runner = new RowsRunner(config);
    const reported = vi.fn();
    runner.onCollected = reported;
    const file = context.task.file;
    const [none, some, empty] = ["a?rows=98of99", "a?rows=0of99", "a"].map((filepath) =>
      Object.assign(unfiltered(file), { filepath }),
    );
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

describe("the plugin", () => {
  it.each([
    { config: {}, whole: false },
    { config: { watch: true }, whole: true },
    { config: { includeTaskLocation: true }, whole: true },
  ])("lists files whole: $whole, for $config", async ({ config, whole }) => {
    const project = {
      globTestFiles: glob,
      vitest: { config: { includeTaskLocation: false, watch: false, ...config } },
    };
    Reflect.apply(shareRows().configureVitest, undefined, [{ project }]);
    const listed = (await project.globTestFiles(["git-a"])).testFiles;
    expect(listed.includes("/t/git-a.test.ts")).toBe(whole);
  });
});

it("last", (context) => expect(namesOf(context.task.file).at(-1)).toBe("last"));
