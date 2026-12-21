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
