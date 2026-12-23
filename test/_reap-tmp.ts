import { execFileSync } from "node:child_process";
import { chmodSync, type Dirent, existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { KEPT, SHARED, TMP_ROOTS } from "./fast-fs-hash/_tmp-root";

/** A fixture root `tmpRoot` names: `<name>-<pid>`. */
const PID_ROOT = /-(\d+)$/;

/** Longer than any run lasts: what no pid names and nothing wrote to since is a dead process's. */
const OLD_MS = 24 * 60 * 60 * 1000;

/** The same for a set of kept fixtures, whose time each use renews (_kept.ts). */
const UNUSED_MS = 2 * 60 * 60 * 1000;

/** Whether process `pid` runs (one of another user counts: EPERM). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Make a tree removable: a test killed before its restore leaves a folder chmod 000 or, with `acl`, closed by a macOS
 *  access list. Links not followed. */
function unlock(dir: string, acl = false): void {
  if (acl) {
    execFileSync("/bin/chmod", ["-N", dir], { stdio: "ignore", timeout: 10_000 });
  }
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      unlock(join(dir, entry.name), acl);
    }
  }
}

function remove(path: string, isFolder: boolean): void {
  if (isFolder) {
    try {
      unlock(path);
    } catch (e) {
      if (process.platform !== "darwin" || (e as NodeJS.ErrnoException).code !== "EACCES") {
        throw e;
      }
      unlock(path, true);
    }
  }
  rmSync(path, { recursive: true, force: true });
}

/** Removes from the set of kept fixtures `set` those no row took for two hours: the `.kept` file beside each folder is
 *  its record too, whose time each use renews. */
export function reapUnused(set: string): void {
  // A file has none, nor has a set another run removed
  const entries = lstatSync(set, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(set, { withFileTypes: true })
    : [];
  for (const { name } of entries) {
    const [, fixture, end] = /^([^.]+)\.(kept|json)$/.exec(name) ?? [];
    try {
      if (fixture !== undefined && Date.now() - lstatSync(join(set, name)).mtimeMs > UNUSED_MS) {
        const own = end === "json" ? [] : entries.filter((entry) => entry.name.startsWith(fixture));
        own.forEach((entry) => remove(join(set, entry.name), entry.isDirectory()));
        rmSync(join(set, name), { force: true });
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        throw e; // else removed meanwhile by a run started beside this one
      }
    }
  }
}

/**
 * Remove what test processes that are gone left in `roots`: each `<name>-<pid>` whose pid runs no process, and what
 * has no pid in its name (mkdtemp's folders) once it is old. One removed meanwhile by a run started beside this one is
 * skipped.
 */
export function reapDeadTmpRoots(roots: string, oldMs = OLD_MS): void {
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
        if (pid === undefined ? Date.now() - lstatSync(path).mtimeMs < oldMs : alive(Number(pid))) {
          continue;
        }
        remove(path, entry.isDirectory());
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
  reapDeadTmpRoots(KEPT, UNUSED_MS);
  if (existsSync(KEPT)) {
    readdirSync(KEPT).forEach((set) => reapUnused(join(KEPT, set)));
  }
}
