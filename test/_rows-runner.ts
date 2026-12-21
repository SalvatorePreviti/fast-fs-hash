import { type RunnerTestFile, type RunnerTestSuite, TestRunner } from "vite-plus/test";

type Collected = (files: RunnerTestFile[]) => unknown;

/** Runs, of a file listed as `<file>?rows=<share>of<shares>`, the rows of that share: each row is in one. */
export default class RowsRunner extends TestRunner {
  #collected: Collected | undefined;

  // Vitest sets it to what reports the rows, which must know of those kept alone.
  public get onCollected(): Collected | undefined {
    const collected = this.#collected;
    return (
      collected &&
      ((files) => {
        for (const file of files) {
          const rows = file.tasks.length;
          keepShare(file);
          if (rows > 0 && file.tasks.length === 0) {
            this.config.passWithNoTests = true; // fewer rows than shares
          }
        }
        return collected(files);
      })
    );
  }

  public set onCollected(collected: Collected | undefined) {
    this.#collected = collected;
  }
}

/** Takes out of `file` the rows its name does not ask for, and the suites left with none. */
export function keepShare(file: RunnerTestFile): void {
  const [, share, shares] = /\?rows=(\d+)of(\d+)$/.exec(file.filepath) ?? [];
  if (shares === undefined) {
    return;
  }
  let rows = 0;
  const keep = (suite: RunnerTestSuite): void => {
    suite.tasks = suite.tasks.filter((task) => {
      if (task.type === "suite") {
        keep(task);
        return task.tasks.length > 0;
      }
      return rows++ % Number(shares) === Number(share);
    });
  };
  keep(file);
}
