import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// Short: the path of a socket made below it has a limit.
const NAME = process.getuid === undefined ? "ffh.noindex" : `ffh-${process.getuid()}.noindex`;
const TMP = realpathSync.native(tmpdir());

/**
 * Every fixture root's folder, and by vite.config.ts the temp folder of each test process: outside the checkout, so no
 * editor watches it; `.noindex`, so Spotlight skips it; per user, as Linux's /tmp is shared; a real path, not a link.
 */
export const TMP_ROOTS = basename(TMP) === NAME ? TMP : join(TMP, NAME);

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
