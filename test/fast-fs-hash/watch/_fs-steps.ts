import { renameSync as renameOnce, writeFileSync } from "node:fs";
import { join } from "node:path";

let staged = 0;

/** node:fs's renameSync, but that on Windows it waits for a scan to leave the folder: with a file or folder open below
 *  it, a folder cannot be renamed there. */
export function renameSync(from: string, to: string): void {
  for (let tries = 0; ; ++tries) {
    try {
      return renameOnce(from, to);
    } catch (error) {
      const held = process.platform === "win32" && error instanceof Error && "code" in error && error.code === "EPERM";
      if (!held || tries === 500) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/** `content` written to `path` whole: made in `stage`, a folder no watcher sees, then renamed in. A watcher can read a
 *  file written in place while it is empty. */
export function writeWhole(path: string, content: string, stage: string): void {
  const made = join(stage, `staged-${staged++}`);
  writeFileSync(made, content);
  renameSync(made, path);
}
