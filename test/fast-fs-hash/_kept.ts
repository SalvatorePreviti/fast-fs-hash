/** Fixtures that are only read: each built once for every run on this machine, then read in place by them all. */

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

import { afterEach, TestRunner } from "vite-plus/test";

import { runGit } from "./_run-git";
import { KEPT, TMP_ROOTS, tmpRoot } from "./_tmp-root";

type Entry = readonly [name: string, state: string];

interface Fixture<T = unknown> {
  /** Its own folder, never another's: what git wrote in it may name it. */
  readonly root: string;
  readonly entries: readonly Entry[];
  readonly value: T;
}

const sha = (parts: readonly (string | Buffer)[]): string => {
  const hash = createHash("sha256");
  parts.forEach((part) => hash.update(part).update("\0"));
  return hash.digest("hex").slice(0, 20);
};

/** All below `root`, itself too, by what changes with it: a folder's time tells a file made there and removed. */
function entriesOf(root: string): Entry[] {
  const entries: Entry[] = [];
  const names = [""]; // by a list, as folders may be nested deeper than the stack
  for (let name = names.pop(); name !== undefined; name = names.pop()) {
    const path = join(root, name);
    const stat = lstatSync(path);
    const isFolder = stat.isDirectory();
    entries.push([name, `${stat.mode} ${isFolder ? "" : stat.size} ${stat.mtimeMs}`]);
    if (isFolder) {
      try {
        for (const child of readdirSync(path)) {
          names.push(join(name, child));
        }
      } catch {
        // one a fixture closed
      }
    }
  }
  return entries;
}

/** The first entry of `fixture` that is not as it was built, null for none. */
function changeOf({ root, entries }: Fixture): string | null {
  let now: readonly Entry[] = [];
  try {
    now = entriesOf(root);
  } catch {
    // gone, or going
  }
  const built = new Map(entries);
  const states = new Map(now);
  const name = [...built.keys(), ...states.keys()].find((name) => built.get(name) !== states.get(name));
  return name === undefined ? null : `${join(root, name)}: ${built.get(name)} -> ${states.get(name)}`;
}

let building: string | undefined;

const STORE = `${KEPT.replaceAll("\\", "/")}/`;

/** Whether `path` is in a kept fixture, which nothing may write in. */
export const isKept = (path: string): boolean => path.startsWith(STORE);

/** Where a fixture is made: the folder of the one being built, else `dir`. */
export const madeIn = (dir: string): string => building ?? dir;

/** The fixtures of the test file `file`, its `import.meta.filename`. Each is known by the text of that file and of the
 *  helpers it reaches by its imports, and by git's version, so what made it is always what would make it now, and by
 *  the half day it was made in. */
export class KeptFixtures {
  readonly #set: string;
  /** The folder of `file`'s own rows. */
  readonly #own: string;
  /** Each whose rows may still read it, by its record: a row's own until the row ends. */
  readonly #used = new Map<string, { readonly fixture: Fixture; readonly isShared: boolean }>();

  public constructor(file: string, store = KEPT) {
    const source = file.replace(/\?.*$/, "");
    const sources = new Set([source, import.meta.filename]);
    for (const path of sources) {
      for (const [, helper] of readFileSync(path, "utf8").matchAll(/ from "\.\/(_[\w-]+)"/g)) {
        sources.add(join(import.meta.dirname, `${helper}.ts`)); // read in its turn, as a set gives what is added
      }
    }
    this.#own = tmpRoot(basename(source, ".test.ts"));
    // None is read for a day, past which git writes to a linked work tree's folder again, and _reap-tmp.ts removes it
    const halfDay = String(Math.floor(Date.now() / 43_200_000));
    this.#set = join(
      store,
      sha([halfDay, runGit(".", ["version"]), ...Array.from(sources, (path) => readFileSync(path))]),
    );
    mkdirSync(this.#set, { recursive: true });
  }

  /** What `build` made for `name`, now or in an earlier run: it makes its files below {@link madeIn}, and gives plain
   *  data. One no row but the present one reads is not `isShared`. */
  public take<T>(name: string, isShared: boolean, build: () => T): T {
    if (building !== undefined) {
      return build(); // a part of the one being built
    }
    const record = join(this.#set, `${sha([name])}.json`);
    const fixture = whole<T>(record) ?? this.#built(record, build);
    this.#used.set(record, { fixture, isShared });
    return fixture.value;
  }

  /** Throws where one in use is not as it was built, which is built anew at its next use. */
  public check(): void {
    for (const [record, { fixture, isShared }] of this.#used) {
      const change = changeOf(fixture);
      if (change !== null || !isShared) {
        this.#used.delete(record);
      }
      if (change !== null) {
        rmSync(record, { force: true });
        throw new Error(`A kept fixture was changed, by this row or one beside it: ${change}`);
      }
    }
  }

  #built<T>(record: string, build: () => T): Fixture<T> {
    // No "-" in its name, as the search for a folder of this process would take it for one
    const root = join(this.#set, randomUUID().replaceAll("-", "").slice(0, 12)).replaceAll("\\", "/");
    mkdirSync(root);
    const before = existsSync(this.#own) ? entriesOf(this.#own) : [];
    building = root;
    let value: T;
    try {
      value = build();
    } finally {
      building = undefined;
    }
    const beside = changeOf({ root: this.#own, entries: before, value });
    if (beside !== null) {
      throw new Error(`A kept fixture's build wrote beside it, as no later run would: ${beside}`);
    }
    const fixture = { root, entries: entriesOf(root), value };
    const text = JSON.stringify(fixture);
    // -<pid>/, in the path of each folder of this process alone
    const own = `${tmpRoot("").slice(TMP_ROOTS.length + 1)}/`;
    if (text.includes(own) || fixture.entries.some(([name]) => textOf(join(root, name)).includes(own))) {
      throw new Error(`A kept fixture names a folder of this process, *${own}: ${root}`);
    }
    const path = process.env["PATH"];
    if (path && text.includes(JSON.stringify(path))) {
      throw new Error(`The record of a kept fixture holds the environment of this process: ${root}`);
    }
    writeFileSync(`${root}.json`, text);
    renameSync(`${root}.json`, record); // at once: another run may build it too, and the last one's stays
    return fixture;
  }
}

/** The fixture of `record`, null where none is there as it was built: the system's cleaner takes old files. */
function whole<T>(record: string): Fixture<T> | null {
  let text: string;
  try {
    text = readFileSync(record, "utf8");
  } catch {
    return null;
  }
  const fixture: Fixture<T> = JSON.parse(text);
  return changeOf(fixture) === null ? fixture : null;
}

/** What the file `path` holds, nothing of what is none or cannot be read. */
function textOf(path: string): Buffer {
  try {
    return lstatSync(path).isFile() ? readFileSync(path) : Buffer.alloc(0);
  } catch {
    return Buffer.alloc(0);
  }
}

/** {@link KeptFixtures.take} for the rows of `file`, a row that changes one failing: `kept` for the row that runs,
 *  `shared` for what rows share, by its name in the file. */
export function keeper(file: string) {
  const fixtures = new KeptFixtures(file);
  const calls = new Map<string, number>();
  afterEach(() => fixtures.check());
  return {
    kept: <T>(build: () => T): T => {
      // By its place in the file, which no other row has: a title may be another's too
      const row = TestRunner.getCurrentTest()!.id.replace(/^-?\d+/, "");
      const call = calls.get(row) ?? 0;
      calls.set(row, call + 1);
      return fixtures.take(`${row} ${call}`, false, build);
    },
    shared: <T>(name: string, build: () => T): T => fixtures.take(name, true, build),
  };
}
