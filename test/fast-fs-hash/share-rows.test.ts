import { describe, expect, it, type RunnerTestFile, type RunnerTestSuite } from "vite-plus/test";

import { keepShare } from "../_rows-runner";

const INNER = "a file's rows by share/inner/";

/** The names of the rows of `file`, each after its suites', where it is listed as `name`. */
function rowsAs(name: string, file: RunnerTestFile): string[] {
  const copy = <Suite extends RunnerTestSuite>(suite: Suite): Suite => ({
    ...suite,
    tasks: suite.tasks.map((task) => (task.type === "suite" ? copy(task) : task)),
  });
  const names = (suite: RunnerTestSuite, above: string): string[] =>
    suite.tasks.flatMap((task) =>
      task.type === "suite" ? [`${above}${task.name}:`, ...names(task, `${above}${task.name}/`)] : [above + task.name],
    );
  const listed = { ...copy(file), filepath: name };
  keepShare(listed);
  return names(listed, "");
}

describe("a file's rows by share", () => {
  it("are each in one, with no suite left empty", (context) => {
    const file = context.task.file;
    expect([0, 1, 2].map((share) => rowsAs(`a.test.ts?rows=${share}of3`, file))).toEqual([
      ["a file's rows by share:", "a file's rows by share/are each in one, with no suite left empty", "last"],
      ["a file's rows by share:", "a file's rows by share/inner:", "a file's rows by share/inner/b"],
      ["a file's rows by share:", "a file's rows by share/inner:", "a file's rows by share/inner/c"],
    ]);
    expect(rowsAs("a.test.ts", file)).toEqual([
      "a file's rows by share:",
      "a file's rows by share/are each in one, with no suite left empty",
      "a file's rows by share/inner:",
      "a file's rows by share/inner/b",
      "a file's rows by share/inner/c",
      "last",
    ]);
  });

  describe("inner", () => {
    it("b", (context) => expect(rowsAs("a.test.ts?rows=1of3", context.task.file)).toContain(`${INNER}b`));
    it("c", (context) => expect(rowsAs("a.test.ts?rows=2of3", context.task.file)).toContain(`${INNER}c`));
  });
});

it("last", (context) => expect(rowsAs("a.test.ts?rows=0of3", context.task.file)).toContain("last"));
