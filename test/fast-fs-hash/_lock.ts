/** One process at a time, for what several would else make at once. */

import { linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const PAUSE = new Int32Array(new SharedArrayBuffer(4));

/** What `work` gives, run while the file `lock` names this process: another waits until it is gone, or its process is.
 *  One lock at a time in a process, never a second within `work`: so none that is waited for waits itself. */
export function alone<T>(lock: string, work: () => T): T {
  const own = `${lock}.${process.pid}`;
  writeFileSync(own, String(process.pid)); // linked once written: no lock is seen without its process
  try {
    while (!isTaken(own, lock)) {
      if (isLeft(lock)) {
        rmSync(lock, { force: true }); // two may do so, and then both make it: twice the work, no harm
      } else {
        Atomics.wait(PAUSE, 0, 0, 10); // no file tells of the lock's end at once on every platform
      }
    }
  } finally {
    rmSync(own, { force: true });
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
  }
}

function isTaken(own: string, lock: string): boolean {
  try {
    linkSync(own, lock);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

/** Whether the process `lock` names has ended: one of this process's own number is another's, long gone. */
function isLeft(lock: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(lock, "utf8"));
  } catch {
    return false; // given up meanwhile
  }
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}
