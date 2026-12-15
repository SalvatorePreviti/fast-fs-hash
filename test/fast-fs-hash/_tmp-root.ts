import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The folder every fixture root lives in: outside the checkout, so the editors and indexers watching it see none of
 * the fixtures' churn, and `.noindex` keeps Spotlight out. A real path: macOS reaches its temp folder through a link.
 * Per user where the temp folder is shared (Linux's /tmp): another user's folder would refuse this one's roots.
 */
export const TMP_ROOTS = join(
  realpathSync.native(tmpdir()),
  process.getuid === undefined ? "fast-fs-hash-tests.noindex" : `fast-fs-hash-tests-${process.getuid()}.noindex`,
);

/**
 * Fixture root `<TMP_ROOTS>/<name>-<pid>`, scoped to this process.
 *
 * Every caller wipes its root wholesale in a `beforeEach`/`afterAll`, so two
 * suites running at once would delete each other's files mid-test —
 * and running the suite twice at once is the practical way to reproduce a
 * load-sensitive failure.
 */
export function tmpRoot(name: string): string {
  return join(TMP_ROOTS, `${name}-${process.pid}`);
}
