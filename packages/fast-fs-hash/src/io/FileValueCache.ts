/**
 * A value derived from a file, kept while the file is unchanged: in memory, and on disk between runs when asked.
 *
 * @module
 */

import { readFileSync, stat, statSync, type Stats } from "node:fs";
import { resolve as absolutePath } from "node:path";

import type { FileValueCacheOptions } from "../core/public-types";
import { writeFileAtomicSync } from "./files";

/** The layout of the file values are saved in: `[FORMAT, version, SavedRow[]]`. A file of another is read as empty. */
const FORMAT = 1;

/** The least recently asked first, as in the cache. */
type SavedRow<T> = [path: string, size: number, mtimeMs: number, ctimeMs: number, ino: number, value: T];

/** What tells one state of a file from another. */
type FileStamp = Pick<Stats, "size" | "mtimeMs" | "ctimeMs" | "ino">;

interface Kept<T> {
  readonly stamp: FileStamp;
  readonly value: T;
}

interface Run<T> {
  /** The file's as it started. */
  readonly stamp: FileStamp | null;
  /** Its place in the order of calls and runs. */
  readonly started: number;
  readonly value: Promise<T>;
}

/** The calls of `get` for one path not yet answered, and the last run they started. */
interface Asking<T> {
  calls: number;
  run: Run<T> | null;
}

/**
 * The stamp of a file whose stat was asked at `askedMs` or before, null when it proves nothing: not a regular file, or
 * one changed so near `askedMs` that a later write may keep the same times (the ticks of native/io/file-stamp.h).
 */
function stampOf(stats: Stats | undefined, askedMs: number): FileStamp | null {
  if (!stats?.isFile()) {
    return null;
  }
  const { size, mtimeMs, ctimeMs, ino } = stats;
  const changedMs = Math.max(mtimeMs, ctimeMs);
  return changedMs + (changedMs % 1000 === 0 ? 3000 : 50) > askedMs ? null : { size, mtimeMs, ctimeMs, ino };
}

/** `path`'s stat, undefined when it has none. By callback: loading node:fs/promises costs each importer 0.6 ms. */
const statOf = (path: string): Promise<Stats | undefined> =>
  new Promise((resolve) => {
    try {
      stat(path, (error, stats) => resolve(error === null ? stats : undefined));
    } catch {
      // A path node refuses (a NUL, as in a bundler's virtual module): as in getSync, compute decides.
      resolve(undefined);
    }
  });

/** As statOf, on the JS thread. */
function statSyncOf(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    // Not to be seen: compute says why.
    return undefined;
  }
}

function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  return (
    a !== null &&
    b !== null &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.ino === b.ino
  );
}

/**
 * Keeps a value derived from a file (a parse, an id, a line map) while the file's size, mtime, ctime and inode stay the
 * same. One cache holds one kind of value: a path has one value, whichever `compute` made it.
 *
 * A file changed within the last 50 ms (3 s where the volume keeps whole seconds), or whose time is ahead of the clock,
 * could change again under the same stat: its value is given but not kept.
 *
 * With `disk`, the values saved by {@link saveSync} are read back when a later run makes its cache.
 *
 * @example
 * ```ts
 * const configs = new FileValueCache<Config>();
 * const config = configs.getSync("app.json", (path) => JSON.parse(readFileSync(path, "utf8")));
 * ```
 */
export class FileValueCache<T> {
  readonly #maxFiles: number;
  readonly #disk: FileValueCacheOptions["disk"];
  /** Whether a value was kept since the disk was read or written. */
  #unsaved = false;
  /** By path, the least recently asked first. */
  readonly #kept = new Map<string, Kept<T>>();
  /** By path, while a `get` of it is not answered. */
  readonly #asking = new Map<string, Asking<T>>();
  #order = 0;

  public constructor(options?: FileValueCacheOptions) {
    this.#maxFiles = options?.maxFiles ?? 10_000;
    const disk = options?.disk;
    if (disk !== undefined) {
      // Its own copy, the file made absolute: the save goes where the read did, whatever changes meanwhile.
      const file = absolutePath(disk.file);
      const { version, makeFolders } = disk;
      this.#disk = { file, version, makeFolders };
      this.#read(file, version);
    }
  }

  /**
   * The value kept for `path`, else what `compute` makes of it. Costs one stat when kept, none with `stats`.
   *
   * Calls made at once share one `compute`; one made after the file changed starts its own. When `compute` fails, those
   * sharing it get its error and nothing is kept. For a path with no file there, `compute` still runs, and decides what
   * that means; nothing is kept.
   *
   * `compute` must not wait for a `get` that waits for it, as following a cycle of imports would: neither would end.
   * @param path The file, a link followed. Kept by its spelling: two spellings of one file are computed twice.
   * @param compute Reads the file and makes the value. It must read it itself, not use bytes read before the call.
   * @param stats The file's, a link followed (`stat`, never `lstat`), where the caller has just asked for them: a kept
   * value then costs no stat. With ones older than a change, this call may give the value from before it, and where a
   * link was led elsewhere and back since, later calls may give that other file's.
   */
  public async get(path: string, compute: (path: string) => T | Promise<T>, stats?: Stats): Promise<T> {
    const asked = ++this.#order;
    let asking = this.#asking.get(path);
    if (asking === undefined) {
      this.#asking.set(path, (asking = { calls: 0, run: null }));
    }
    ++asking.calls;
    try {
      const askedMs = Date.now();
      // Always waited for: calls of one turn are then all counted before the first one's run
      const stamp = stampOf(await (stats ?? statOf(path)), askedMs);
      const kept = this.#find(path, stamp);
      if (kept !== undefined) {
        return kept.value;
      }
      const other = asking.run;
      // One started before this call may have read the file before a change the caller knows of.
      if (other !== null && (other.started > asked || sameStamp(other.stamp, stamp))) {
        return await other.value;
      }
      const run: Run<T> = { stamp, started: ++this.#order, value: Promise.resolve(path).then(compute) };
      asking.run = run;
      const value = await run.value;
      if (asking.run === run) {
        this.#keep(path, stamp, value);
      }
      return value;
    } finally {
      if (--asking.calls === 0) {
        this.#asking.delete(path);
      }
    }
  }

  /**
   * Synchronous variant of {@link get}, over the same values. It cannot wait for a `compute` that `get` has under way:
   * it runs its own.
   * @param path The file, as {@link get} takes it.
   * @param compute Reads the file and makes the value, which is not a promise.
   * @param stats As {@link get} takes them.
   */
  public getSync(path: string, compute: (path: string) => T, stats?: Stats): T {
    const askedMs = Date.now();
    const stamp = stampOf(stats ?? statSyncOf(path), askedMs);
    const kept = this.#find(path, stamp);
    if (kept !== undefined) {
      return kept.value;
    }
    const value = compute(path);
    const asking = this.#asking.get(path);
    if (asking !== undefined) {
      asking.run = null; // begun before: it would replace this value by an older one
    }
    this.#keep(path, stamp, value);
    return value;
  }

  /**
   * Writes all the values held to `disk.file`, those read from it and not asked for since included. Does nothing
   * without `disk`, or when no value was kept since the file was read or saved: the order the files were asked in is
   * saved with a new value alone. Nothing else saves, nor does the process's exit.
   *
   * The file is replaced whole, its folders made (see `disk.makeFolders`): of two processes that save, the last one's
   * values stay. Throws the system's error when it cannot be written, and JSON's for a value it cannot hold; the values
   * stay held.
   */
  public saveSync(): void {
    const disk = this.#disk;
    if (disk === undefined || !this.#unsaved) {
      return;
    }
    const rows: SavedRow<T>[] = [];
    for (const [path, { stamp, value }] of this.#kept) {
      // JSON would give it back as null.
      if (value !== undefined) {
        rows.push([path, stamp.size, stamp.mtimeMs, stamp.ctimeMs, stamp.ino, value]);
      }
    }
    // Unflushed: a file that a power cut leaves empty or cut is read as empty.
    writeFileAtomicSync(disk.file, JSON.stringify([FORMAT, disk.version, rows]), {
      flush: false,
      makeFolders: disk.makeFolders,
    });
    this.#unsaved = false;
  }

  #read(file: string, version: string): void {
    try {
      const [format, savedVersion, rows] = JSON.parse(readFileSync(file, "utf8")) as [number, string, SavedRow<T>[]];
      if (format === FORMAT && savedVersion === version) {
        for (const row of rows) {
          if (!Array.isArray(row) || row.length !== 6) {
            throw new TypeError("malformed row");
          }
          const [path, size, mtimeMs, ctimeMs, ino, value] = row;
          this.#keep(path, { size, mtimeMs, ctimeMs, ino }, value);
        }
      }
    } catch {
      // None yet, not JSON, or with a malformed row: every value is computed again.
      this.#kept.clear();
    }
    this.#unsaved = false;
  }

  /** What is kept for `path` under `stamp`, now the most recently asked; what is kept under another is dropped. */
  #find(path: string, stamp: FileStamp | null): Kept<T> | undefined {
    const kept = this.#kept.get(path);
    if (kept === undefined) {
      return undefined;
    }
    this.#kept.delete(path);
    if (!sameStamp(kept.stamp, stamp)) {
      return undefined;
    }
    this.#kept.set(path, kept);
    return kept;
  }

  #keep(path: string, stamp: FileStamp | null, value: T): void {
    if (stamp === null) {
      return;
    }
    this.#kept.set(path, { stamp, value });
    this.#unsaved = true;
    // So written, a NaN bound keeps nothing rather than everything.
    if (!(this.#kept.size <= this.#maxFiles)) {
      this.#kept.delete(this.#kept.keys().next().value!);
    }
  }
}
