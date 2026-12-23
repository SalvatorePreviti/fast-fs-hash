/**
 * Locks between processes and worker threads, named by a key, all in one file that is made once and kept.
 *
 * @module
 */

import { statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { getSystemErrorMap } from "node:util";

import { binding } from "../core/init-native";

const {
  fileLockBlock,
  fileLockCancel,
  fileLockHolder,
  fileLockPath,
  fileLockRelease,
  fileLockSlot,
  fileLockTake,
  fileLockWait,
  fileLockWaitId,
} = binding;

/**
 * What names a lock: any string, or a path, whose file need not exist and is never made. By `{ path }` it is one lock
 * under every spelling of the path's folder (a link, a relative path), told by its device and inode numbers, which on a
 * network disk differ between machines. The base name counts as written, though the disk may take `A` and `a` for one.
 */
export type LockKey = string | { readonly path: string };

/** The longest a timer waits: a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const nothing = (): void => {};

/**
 * - `"held"`: yours until you release it, or this thread or process ends;
 * - `"busy"`: another has it, or the wait timed out;
 * - `"unavailable"`: no lock can be had, {@link FileLock.error} says why. It tells nothing of another holder;
 * - `"released"`: it was held, and you released it;
 * - `"expired"`: it was held, and freed at the end of its `maxHeldMs`.
 */
export type FileLockState = "held" | "busy" | "unavailable" | "released" | "expired";

export interface LockFileOptions {
  /**
   * Whether {@link LockFile.waits} of any process tells of the waits of this `LockFile`. Default: `false`, as each
   * wait then takes and frees one lock more, a few microseconds; a lock had at once costs the same either way.
   */
  tellWaits?: boolean | undefined;
}

export interface FileLockOptions {
  /** Hold it together with others that ask for it shared, and with none that does not. Default: `false`. */
  shared?: boolean | undefined;
  /**
   * The longest it is held, in ms, after which it is freed and its state is `"expired"`. Default `-1`: no limit.
   *
   * A timer of the holder's own thread frees it, never another process. So a thread that does not return to its event
   * loop keeps the lock, and a `state` read as `"held"` holds for the synchronous code after it; but an asynchronous
   * write under way when the time ends goes on without the lock.
   */
  maxHeldMs?: number | undefined;
}

export interface FileLockSyncOptions extends FileLockOptions {
  /** How long to wait: `-1` (default) for ever, `0` not at all, else in ms, after which the lock is `"busy"`. */
  timeoutMs?: number | undefined;
  /**
   * Called once, before a wait begins, never when the lock is had at once. `pid` is the process that has the lock, for
   * a message only: `null` when it is not known.
   */
  onWait?: ((pid: number | null) => void) | undefined;
}

export interface FileLockWaitOptions extends FileLockSyncOptions {
  /** Ends the wait: the promise rejects with the signal's reason, and nothing is held. */
  signal?: AbortSignal | null | undefined;
}

/** What {@link LockFile} answers: look at its `state` before relying on it. */
export class FileLock {
  /** Why the lock is `"unavailable"`, with its `code` (`"ENOENT"`, `"EACCES"`, …); `null` in every other state. */
  public readonly error: NodeJS.ErrnoException | null;
  #state: FileLockState;
  readonly #tokens: number | readonly number[];
  #timer: NodeJS.Timeout | undefined;

  /** @internal */
  public constructor(
    path: string,
    result: number | NodeJS.ErrnoException,
    options?: FileLockOptions,
    tokens: number | readonly number[] = typeof result === "number" ? result : 0,
  ) {
    const error = typeof result !== "number" ? result : result < 0 ? unavailable(path, result) : null;
    this.#state = error !== null ? "unavailable" : result === 0 ? "busy" : "held";
    this.error = error;
    this.#tokens = tokens;
    const maxHeldMs = options?.maxHeldMs;
    if (this.#state === "held" && maxHeldMs !== undefined && isLimit(maxHeldMs)) {
      this.#timer = setTimeout(() => this.#free("expired"), maxHeldMs).unref();
    }
  }

  public get state(): FileLockState {
    return this.#state;
  }

  /** Frees the lock. Does nothing unless it is `"held"`, so calling it twice is safe. */
  public release(): void {
    this.#free("released");
  }

  /** `using lock = locks.tryLock(key)` calls {@link release} at the end of its block. */
  public [Symbol.dispose](): void {
    this.#free("released");
  }

  #free(state: "released" | "expired"): void {
    if (this.#state !== "held") {
      return;
    }
    this.#state = state;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
    }
    free(this.#tokens);
  }
}

/**
 * Locks between processes, and between the worker threads of one, each named by a key.
 *
 * All locks live in one file, made at the first lock and then kept: taking one makes, opens and writes no file. The
 * system frees the locks of a process that ends, however it ends.
 *
 * - Callers share a lock when they give the same file and the same key: any string, or `{ path }` for a lock on a path.
 * - Never delete, move or replace the lock file, nor its folder, while a lock in it is held: who takes one after that
 *   takes it in a new file. So keep it out of folders that are swept, and on a local disk.
 * - A lock guards nothing by itself: a write needs no lock, and goes on working where none can be had.
 * - On Windows and FreeBSD every lock is `"unavailable"` for now, with the code `"ENOTSUP"`.
 *
 * @example
 * ```ts
 * const locks = new LockFile("/path/to/data/locks");
 *
 * const lock = await locks.lock("settings", { timeoutMs: 5_000 });
 * try {
 *   if (lock.state === "busy") {
 *     throw new Error("another process is changing the settings");
 *   }
 *   // "held", or "unavailable": the change is still made, without a lock
 * } finally {
 *   lock.release();
 * }
 * ```
 */
export class LockFile {
  /** The lock file's absolute path. */
  public readonly path: string;
  readonly #path: number;
  /** The key a wait holds, shared, when it is to be told. */
  readonly #mark: string | undefined;

  /** Touches no file: a path no lock file can be made at shows as an `"unavailable"` lock. */
  public constructor(path: string, options?: LockFileOptions) {
    this.path = resolve(path);
    if (this.path.includes("\0")) {
      throw new TypeError("LockFile: path must not contain a null character");
    }
    this.#path = fileLockPath(this.path);
    this.#mark = options?.tellWaits === true ? waitKey(process.pid) : undefined;
  }

  /** Takes the lock if it is free now, without waiting. It is `"busy"` too while others of this process wait for it. */
  public tryLock(key: LockKey, options?: FileLockOptions): FileLock {
    return new FileLock(this.path, this.#take(nameOf(key), options), options);
  }

  /**
   * The pid of a process that has the lock now, one of them when it is shared: this process's own when any thread or
   * `LockFile` of it has it. `null` when it is free, or when the lock file cannot be opened. It takes nothing, so
   * nobody finds the lock busy for it, and makes no file. It may be another's by the time you read it.
   *
   * The pid is of the process that took the lock. A child given its open lock file (by `stdio`, or forked with no exec)
   * keeps the lock when that process ends, and the pid told stays the first one's. A holder in a container is told by
   * its pid in there.
   */
  public holder(key: LockKey): number | null {
    const name = nameOf(key);
    return typeof name === "string" ? this.#holder(name, true) : null;
  }

  /**
   * Whether process `pid` waits now for any lock of this file, by a `LockFile` made with `tellWaits`: a wait of one
   * made without is not seen. It takes nothing, as {@link holder}.
   */
  public waits(pid: number): boolean {
    return this.#holder(waitKey(pid), true) !== null;
  }

  /**
   * Takes the lock, waiting for it while another has it. Callers of one process are served in the order they asked, but
   * for {@link lockSync}, which goes ahead of its own thread's waits. A wait keeps the process alive; a held lock does
   * not. A lock this thread has already is waited for as any other.
   *
   * Rejects only when `signal` aborts, when `onWait` throws, or for a key that is not a string.
   */
  public async lock(key: LockKey, options?: FileLockWaitOptions): Promise<FileLock> {
    options?.signal?.throwIfAborted();
    const name = nameOf(key);
    let result = this.#take(name, options);
    if (result === 0 && typeof name === "string" && options?.timeoutMs !== 0) {
      options?.onWait?.(this.#holder(name));
      result = await this.#wait(name, options, options?.timeoutMs);
    }
    return new FileLock(this.path, result, options);
  }

  /**
   * As {@link lock}, blocking this thread while it waits, and served before the waits of {@link lock} this thread began
   * earlier. A lock this thread has itself is `"busy"` at once, as nothing could free it meanwhile.
   */
  public lockSync(key: LockKey, options?: FileLockSyncOptions): FileLock {
    const name = nameOf(key);
    let result = this.#take(name, options);
    const timeoutMs = options?.timeoutMs;
    if (result === 0 && typeof name === "string" && timeoutMs !== 0 && fileLockHolder(this.#path, name, false) >= 0) {
      options?.onWait?.(this.#holder(name));
      const ms = timeoutMs !== undefined && isLimit(timeoutMs) ? timeoutMs : -1;
      result = fileLockBlock(this.#path, name, options?.shared === true, ms, nothing, this.#mark);
    }
    return new FileLock(this.path, result, options);
  }

  /**
   * Takes the locks of all `keys` as one: `"held"` when it has them all, else it holds none. They are taken in an order
   * that is the same for every caller, so two `lockAll` in one lock file never deadlock; nested, in two lock files,
   * they can. `timeoutMs` is for them all, and `maxHeldMs` starts when all are held.
   */
  public async lockAll(keys: Iterable<LockKey>, options?: FileLockWaitOptions): Promise<FileLock> {
    const path = this.path;
    const bySlot = new Map<number, string>();
    for (const key of keys) {
      const name = nameOf(key);
      if (typeof name === "object") {
        return new FileLock(path, name);
      }
      bySlot.set(fileLockSlot(name), name);
    }
    const signal = options?.signal;
    signal?.throwIfAborted();
    const end = endOf(options?.timeoutMs);
    const tokens: number[] = [];
    let waited = false;
    try {
      for (const [, name] of [...bySlot].sort(([a], [b]) => a - b)) {
        let result = fileLockTake(this.#path, name, options?.shared === true);
        if (result === 0 && options?.timeoutMs !== 0) {
          if (!waited) {
            waited = true;
            options?.onWait?.(this.#holder(name));
          }
          const left = end - performance.now();
          result = left > 0 ? await this.#wait(name, options, left) : 0;
        }
        if (result <= 0) {
          free(tokens);
          return new FileLock(path, result, options);
        }
        tokens.push(result);
      }
    } catch (error) {
      free(tokens);
      throw error;
    }
    return new FileLock(path, 1, options, tokens);
  }

  /**
   * Calls `fn` with the lock, as {@link lock} gives it, and frees it however `fn` ends. `fn` is called without the lock
   * too, when it is `"busy"` after `timeoutMs` or `"unavailable"`: it looks at `lock.state` and decides.
   */
  public run<T>(key: LockKey, fn: (lock: FileLock) => T | PromiseLike<T>): Promise<T>;
  public run<T>(
    key: LockKey,
    options: FileLockWaitOptions | undefined,
    fn: (lock: FileLock) => T | PromiseLike<T>,
  ): Promise<T>;
  public async run<T>(
    key: LockKey,
    options: FileLockWaitOptions | ((lock: FileLock) => T | PromiseLike<T>) | undefined,
    fn?: (lock: FileLock) => T | PromiseLike<T>,
  ): Promise<T> {
    const call = typeof options === "function" ? options : fn;
    if (typeof call !== "function") {
      throw new TypeError("LockFile: run needs a function");
    }
    const lock = await this.lock(key, typeof options === "function" ? undefined : options);
    try {
      return await call(lock);
    } finally {
      lock.release();
    }
  }

  #take(name: string | NodeJS.ErrnoException, options: FileLockOptions | undefined): number | NodeJS.ErrnoException {
    return typeof name === "object" ? name : fileLockTake(this.#path, name, options?.shared === true);
  }

  #holder(name: string, anew = false): number | null {
    return Math.abs(fileLockHolder(this.#path, name, anew)) || null;
  }

  async #wait(name: string, options: FileLockWaitOptions | undefined, timeoutMs: number | undefined): Promise<number> {
    const signal = options?.signal;
    signal?.throwIfAborted(); // onWait may have aborted it
    const id = fileLockWaitId();
    const mark = this.#mark === undefined ? 0 : fileLockTake(this.#path, this.#mark, true);
    const cancel = (): void => fileLockCancel(name, id);
    const timer = timeoutMs !== undefined && isLimit(timeoutMs) ? setTimeout(cancel, timeoutMs) : undefined;
    signal?.addEventListener("abort", cancel);
    const result = await fileLockWait(this.#path, name, options?.shared === true, id);
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    if (mark > 0) {
      fileLockRelease(mark);
    }
    if (signal?.aborted) {
      if (result > 0) {
        fileLockRelease(result); // granted as the signal aborted
      }
      throw signal.reason;
    }
    return result;
  }
}

/** The key process `pid` holds while it waits: no caller's is likely to be of this form. */
function waitKey(pid: number): string {
  return `\0waits/${pid}`;
}

/** The string that names `key`'s lock in the file, or why its folder cannot be read. One of a wrong type is left to the
 *  native call, which throws for it. */
function nameOf(key: LockKey): string | NodeJS.ErrnoException {
  if (typeof key !== "object" || key === null) {
    return key;
  }
  const path = resolve(key.path);
  try {
    const { dev, ino } = statSync(dirname(path), { bigint: true });
    return `${dev}:${ino}/${basename(path)}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).syscall !== "stat") {
      throw error; // a path no call takes
    }
    return error as NodeJS.ErrnoException;
  }
}

/** Whether `ms` is a limit: a negative one, NaN and one too long for a timer (24 days) are none. */
function isLimit(ms: number): boolean {
  return ms >= 0 && ms <= MAX_TIMER_MS;
}

/** When a wait of `timeoutMs` that begins now ends, by `performance.now()`. */
function endOf(timeoutMs: number | undefined): number {
  return timeoutMs !== undefined && isLimit(timeoutMs) ? performance.now() + timeoutMs : Number.POSITIVE_INFINITY;
}

function free(tokens: number | readonly number[]): void {
  if (typeof tokens === "number") {
    fileLockRelease(tokens);
    return;
  }
  for (const token of tokens) {
    fileLockRelease(token);
  }
}

function unavailable(path: string, errno: number): NodeJS.ErrnoException {
  const [code, message] = getSystemErrorMap().get(errno) ?? ["UNKNOWN", "unknown error"];
  return Object.assign(new Error(`${code}: ${message}, lock '${path}'`), { code, errno, syscall: "lock", path });
}
