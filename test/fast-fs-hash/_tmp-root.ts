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

/** What is made once for all runs, and only read: the reaper leaves it, but for old sets in {@link KEPT}. */
export const SHARED = join(TMP_ROOTS, "shared");

/** The fixtures of _kept.ts, a folder for each text of a test file: the reaper takes one nothing was added to for a
 *  day, and none is read that long. */
export const KEPT = process.env.FFH_KEPT ?? join(SHARED, "kept"); // FFH_KEPT: for runs given a temp folder of their own

/** What a git that makes a repository in a test copies into it (_run-git.ts). */
export const GIT_TEMPLATE = join(SHARED, "git-template");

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
