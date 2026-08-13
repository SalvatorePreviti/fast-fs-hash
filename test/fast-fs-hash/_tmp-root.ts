import { join } from "node:path";

/**
 * Fixture root under `<baseDir>/tmp`, scoped to this process.
 *
 * Every caller wipes its root wholesale in a `beforeEach`/`afterAll`, so two
 * suites running over one checkout would delete each other's files mid-test —
 * and running the suite twice at once is the practical way to reproduce a
 * load-sensitive failure.
 */
export function tmpRoot(baseDir: string, name: string): string {
  return join(baseDir, "tmp", `${name}-${process.pid}`);
}
