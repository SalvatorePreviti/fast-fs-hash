/**
 * A value derived from a file, kept in memory while the file is unchanged.
 *
 * @module
 */

import { stat, statSync, type Stats } from "node:fs";

import type { FileValueCacheOptions } from "../core/public-types";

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
 * The stamp of a file whose stat was asked at `askedMs`, null when it proves nothing: not a regular file, or one
 * changed so near `askedMs` that a later write may keep the same times (the ticks of native/io/file-stamp.h).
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
 * @example
 * ```ts
 * const configs = new FileValueCache<Config>();
 * const config = configs.getSync("app.json", (path) => JSON.parse(readFileSync(path, "utf8")));
 * ```
 */
export class FileValueCache<T> {
  readonly #maxFiles: number;
  /** By path, the least recently asked first. */
  readonly #kept = new Map<string, Kept<T>>();
  /** By path, while a `get` of it is not answered. */
  readonly #asking = new Map<string, Asking<T>>();
  #order = 0;

  public constructor(options?: FileValueCacheOptions) {
    this.#maxFiles = options?.maxFiles ?? 10_000;
  }

  /**
   * The value kept for `path`, else what `compute` makes of it. Costs one stat when kept.
   *
   * Calls made at once share one `compute`; one made after the file changed starts its own. When `compute` fails, those
   * sharing it get its error and nothing is kept. For a path with no file there, `compute` still runs, and decides what
   * that means; nothing is kept.
   *
   * `compute` must not wait for a `get` that waits for it, as following a cycle of imports would: neither would end.
   * @param path The file, a link followed. Kept by its spelling: two spellings of one file are computed twice.
   * @param compute Reads the file and makes the value. It must read it itself, not use bytes read before the call.
   */
  public async get(path: string, compute: (path: string) => T | Promise<T>): Promise<T> {
    const asked = ++this.#order;
    let asking = this.#asking.get(path);
    if (asking === undefined) {
      this.#asking.set(path, (asking = { calls: 0, run: null }));
    }
    ++asking.calls;
    try {
      const askedMs = Date.now();
      const stamp = stampOf(await statOf(path), askedMs);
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
   */
  public getSync(path: string, compute: (path: string) => T): T {
    const askedMs = Date.now();
    let stats: Stats | undefined;
    try {
      stats = statSync(path, { throwIfNoEntry: false });
    } catch {
      // Not to be seen: compute says why.
    }
    const stamp = stampOf(stats, askedMs);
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
    // So written, a NaN bound keeps nothing rather than everything.
    if (!(this.#kept.size <= this.#maxFiles)) {
      this.#kept.delete(this.#kept.keys().next().value!);
    }
  }
}
