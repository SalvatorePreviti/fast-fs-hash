import { chmodSync, type Dirent, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { TMP_ROOTS } from "./fast-fs-hash/_tmp-root";

/** A fixture root `tmpRoot` names: `<name>-<pid>`. */
const PID_ROOT = /-(\d+)$/;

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
 * Remove the fixture roots of test processes that are gone: each `<name>-<pid>` folder of `roots` whose pid runs no
 * process. A folder removed meanwhile by a run started beside this one is skipped.
 */
export function reapDeadTmpRoots(roots: string): void {
  for (const name of listDirs(roots)) {
    const pid = PID_ROOT.exec(name)?.[1];
    if (pid !== undefined && !alive(Number(pid))) {
      const path = join(roots, name);
      try {
        unlock(path);
        rmSync(path, { recursive: true, force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
          throw e;
        }
      }
    }
  }
}

/** The folders in `dir`; none once it is gone. */
function listDirs(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw e;
  }
  const dirs: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      dirs.push(entry.name);
    }
  }
  return dirs;
}

export default function setup(): void {
  reapDeadTmpRoots(TMP_ROOTS);
}
