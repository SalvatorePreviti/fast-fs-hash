/** Large folders for tests that only read them: made once, for every run on this machine, and changed by none. */

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SHARED, tmpRoot } from "./_tmp-root";

function isWhole(dir: string, entries: number): boolean {
  return readdirSync(dir, { recursive: true }).length === entries;
}

/** The folder `name` of `entries` files and folders at any depth, made by `put` where none is there whole: beside it,
 *  then renamed in, as two processes may make it at once. One left in part, by the system's cleaner of old temporary
 *  files, is passed over for the next of its name, as another process may read it. */
export function shared(name: string, entries: number, put: (dir: string) => void): string {
  const made = tmpRoot(name);
  for (let n = 0; ;) {
    const dir = join(SHARED, `${name}.${n}`);
    if (existsSync(dir)) {
      if (isWhole(dir, entries)) {
        rmSync(made, { recursive: true, force: true });
        return dir;
      }
      ++n;
    } else {
      if (!existsSync(made)) {
        mkdirSync(made, { recursive: true });
        put(made);
        mkdirSync(SHARED, { recursive: true });
      }
      try {
        renameSync(made, dir);
      } catch (e) {
        if (!existsSync(dir)) {
          throw e;
        }
      }
    }
  }
}

const each = (count: number, put: (index: number) => void) => {
  for (let i = 0; i < count; ++i) {
    put(i);
  }
};

/** 2000 files. */
export const manyFiles = (): string =>
  shared("files-2000", 2000, (dir) => each(2000, (i) => writeFileSync(join(dir, `f${i}.txt`), "1")));

/** 3000 folders with nothing in them. */
export const manyEmptyFolders = (): string =>
  shared("empty-folders-3000", 3000, (dir) => each(3000, (i) => mkdirSync(join(dir, `${i}`))));

/** 400 folders of a file each. */
export const manyFolders = (): string =>
  shared("folders-400", 800, (dir) =>
    each(400, (i) => {
      mkdirSync(join(dir, `folder${i}`));
      writeFileSync(join(dir, `folder${i}`, "f.txt"), "1");
    }),
  );
