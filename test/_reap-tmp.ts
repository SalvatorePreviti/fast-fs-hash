import { chmodSync, type Dirent, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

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
 * Remove the fixture roots of test processes that are gone: each `<name>-<pid>` folder of a `tmp` folder under the
 * suites of `testRoot`, or of a folder in it (a suite's cache folder), whose pid runs no process; never `testRoot`'s own `tmp`,
 * which holds hand-made probes. A folder removed meanwhile by a run started beside this one is skipped.
 */
export function reapDeadTmpRoots(testRoot: string): void {
  for (const suite of listDirs(testRoot)) {
    if (suite !== "tmp" && suite !== "node_modules") {
      reapUnder(join(testRoot, suite), 0);
    }
  }
}

function reapUnder(dir: string, depth: number): void {
  for (const name of listDirs(dir)) {
    const path = join(dir, name);
    if (name === "tmp") {
      reapRoots(path, true);
    } else if (name !== "node_modules" && depth < 3) {
      reapUnder(path, depth + 1);
    }
  }
}

function reapRoots(tmp: string, nested: boolean): void {
  for (const name of listDirs(tmp)) {
    const path = join(tmp, name);
    const pid = PID_ROOT.exec(name)?.[1];
    if (pid === undefined) {
      if (nested) {
        reapRoots(path, false);
      }
    } else if (!alive(Number(pid))) {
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
  reapDeadTmpRoots(import.meta.dirname);
}
