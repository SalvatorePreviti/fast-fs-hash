import { type RunnerTask, type RunnerTestFile, type RunnerTestSuite, TestRunner } from "vite-plus/test";

import { SHARE } from "./_share-rows";

type Collected = (files: RunnerTestFile[]) => unknown;

/** Runs, of a file listed as `<file>?rows=<share>of<shares>`, the rows of that share: each row is in one. */
export default class RowsRunner extends TestRunner {
  #collected: Collected | undefined;

  // Vitest sets it to what reports the rows, which must know of those kept alone.
  public get onCollected(): Collected | undefined {
    const collected = this.#collected;
    return (
      collected &&
      (async (files) => {
        files.forEach(keepShare);
        await collected([...files]);
        // Vitest runs those left here, and fails one with no row.
        files.splice(0, files.length, ...files.filter((file) => file.result?.state !== "skip"));
      })
    );
  }

  public set onCollected(collected: Collected | undefined) {
    this.#collected = collected;
  }
}

/** Takes out of `file` the rows its name does not ask for and the suites left with none; what then has nothing to run
 *  is skipped, its hooks too. A suite with a `beforeAll` goes to one share whole: what that builds is built once. */
export function keepShare(file: RunnerTestFile): void {
  const [, share, shares] = SHARE.exec(file.filepath) ?? [];
  if (shares === undefined) {
    return;
  }
  let units = 0;
  const kept = () => units++ % Number(shares) === Number(share);
  /** Whether `suite` stays: one with no task of its own does, as Vitest fails it. */
  const keep = (suite: RunnerTestSuite): boolean => {
    if (suite.tasks.length === 0) {
      return true;
    }
    suite.tasks = suite.tasks.filter((task) =>
      task.type === "suite" && TestRunner.getSuiteHooks(task).beforeAll.length === 0 ? keep(task) : kept(),
    );
    if (runs(suite) && !suite.tasks.some(runs)) {
      suite.mode = "skip";
    }
    return suite.tasks.length > 0;
  };
  if (!keep(file)) {
    file.result = { state: "skip" };
  }
}

const runs = (task: RunnerTask): boolean => task.mode === "run" || task.mode === "queued";
