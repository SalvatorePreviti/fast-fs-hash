import { chmodSync, type Dirent, lstatSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { KEPT, SHARED, TMP_ROOTS } from "./fast-fs-hash/_tmp-root";

/** A fixture root `tmpRoot` names: `<name>-<pid>`. */
const PID_ROOT = /-(\d+)$/;

/** Longer than any run lasts: what no pid names and nothing wrote to since is a dead process's. */
const OLD_MS = 24 * 60 * 60 * 1000;

/** Whether process `pid` runs (one of another user counts: EPERM). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Make a tree removable: a watcher test killed before its restore leaves a folder chmod 000. Links not followed. */
function unlock(dir: string): void {
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      unlock(join(dir, entry.name));
    }
  }
}

/**
 * Remove what test processes that are gone left in `roots`: each `<name>-<pid>` whose pid runs no process, and what
 * has no pid in its name (mkdtemp's folders) once it is old. One removed meanwhile by a run started beside this one is
 * skipped.
 */
export function reapDeadTmpRoots(roots: string): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(roots, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return; // no run has made a root yet
    }
    throw e;
  }
  for (const entry of entries) {
    if (entry.name !== basename(SHARED)) {
      const pid = PID_ROOT.exec(entry.name)?.[1];
      const path = join(roots, entry.name);
      try {
        if (pid === undefined ? Date.now() - lstatSync(path).mtimeMs < OLD_MS : alive(Number(pid))) {
          continue;
        }
        if (entry.isDirectory()) {
          unlock(path);
        }
        rmSync(path, { recursive: true, force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
          throw e;
        }
      }
    }
  }
}

export default function setup(): void {
  reapDeadTmpRoots(TMP_ROOTS);
  reapDeadTmpRoots(KEPT);
}
