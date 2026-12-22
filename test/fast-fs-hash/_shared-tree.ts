/** Large folders for tests that only read them: made once, for every run on this machine, and changed by none. */

import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SHARED, tmpRoot } from "./_tmp-root";

function isWhole(dir: string, count: number): boolean {
  try {
    return readdirSync(dir).length === count;
  } catch {
    return false;
  }
}

/** The folder `name` of `count` entries, made by `put` where it is not there whole: beside it, then renamed in, as two
 *  processes may make it at once. */
function shared(name: string, count: number, put: (dir: string, index: number) => void): string {
  const dir = join(SHARED, name);
  if (!isWhole(dir, count)) {
    const made = tmpRoot(name);
    mkdirSync(made, { recursive: true });
    for (let i = 0; i < count; ++i) {
      put(made, i);
    }
    mkdirSync(SHARED, { recursive: true });
    try {
      renameSync(made, dir);
    } catch {
      if (isWhole(dir, count)) {
        rmSync(made, { recursive: true });
      } else {
        // what the system's cleaner of old temporary files left
        rmSync(dir, { recursive: true });
        renameSync(made, dir);
      }
    }
  }
  return dir;
}

/** 2000 files. */
export const manyFiles = (): string =>
  shared("files-2000", 2000, (dir, i) => writeFileSync(join(dir, `f${i}.txt`), "1"));

/** 3000 folders with nothing in them. */
export const manyEmptyFolders = (): string =>
  shared("empty-folders-3000", 3000, (dir, i) => mkdirSync(join(dir, `${i}`)));

/** 400 folders of a file each. */
export const manyFolders = (): string =>
  shared("folders-400", 400, (dir, i) => {
    mkdirSync(join(dir, `folder${i}`));
    writeFileSync(join(dir, `folder${i}`, "f.txt"), "1");
  });
