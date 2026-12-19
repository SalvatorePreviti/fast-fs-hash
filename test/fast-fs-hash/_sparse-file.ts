import { closeSync, ftruncateSync, openSync, writeSync } from "node:fs";

/** Whether files here may be as long as {@link HUGE}, and take no room on the disk. */
export const hasHugeFiles = process.platform === "darwin";

/** No memory holds as much: an allocation of it fails at once. */
export const HUGE = 2 ** 52;

/** Writes `path` as `head`, NULs, then `tail`, `size` bytes in all, the NULs taking no room where the system can. */
export function writeSparse(path: string, size: number, head = "", tail = ""): void {
  const fd = openSync(path, "w");
  try {
    ftruncateSync(fd, size);
    writeSync(fd, head, 0);
    writeSync(fd, tail, size - tail.length);
  } finally {
    closeSync(fd);
  }
}

/** Writes `line`, `nuls` NULs and a line end at `at` of `path`, its size until then; the size after. */
export function appendSparse(path: string, at: number, line: string, nuls: number): number {
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, line, at);
    const end = at + line.length + nuls;
    writeSync(fd, "\n", end);
    return end + 1;
  } finally {
    closeSync(fd);
  }
}
