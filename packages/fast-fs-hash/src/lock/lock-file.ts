/**
 * Locks between processes and worker threads, named by a key, all in one file that is made once and kept.
 *
 * @module
 */

import { realpathSync, statSync } from "node:fs";
import { constants } from "node:os";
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
 *
 * The folder must be there, else the lock is `"unavailable"`, and must stay while the lock is held: in one deleted,
 * moved or replaced and made anew, the same path is another lock.
 */
export type LockKey = string | { readonly path: string };

/** The longest a timer waits: a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What fileLockBlock answers for a lock its own thread has. */
const OWN = -constants.errno.EDEADLK;

const nothing = (): void => {};

/**
 * - `"held"`: yours until you release it, or this thread or process ends;
 * - `"busy"`: another has it, or the wait for it ended first (`timeoutMs`, `signal`);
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
   * Answer the lock in whatever state the call ends, `"busy"` or `"unavailable"` too, as {@link LockFile.tryLock} does,
   * in place of throwing a {@link FileLockError}. Default: `false`.
   */
  orState?: boolean | undefined;
  /**
   * Called once, before a wait begins, never when the lock is had at once. `pid` is the process that has the lock, for
   * a message only: `null` when it is not known.
   */
  onWait?: ((pid: number | null) => void) | undefined;
}

export interface FileLockWaitOptions extends FileLockSyncOptions {
  /** Ends the wait, as `timeoutMs` does, with nothing held: the error's `code` is `"ABORT_ERR"`. */
  signal?: AbortSignal | null | undefined;
}

/** Thrown by a call of {@link LockFile} that waits, when it ends without the lock; nothing is held then. */
export class FileLockError extends Error {
  /**
   * Why there is no lock:
   * - `"ETIMEDOUT"`: another still had it after `timeoutMs`;
   * - `"ABORT_ERR"`: its `signal` ended the wait, `cause` being the signal's reason;
   * - `"EDEADLK"`: `lockSync` of a lock its own thread has, which nothing could free meanwhile;
   * - any other: no lock can be had, the system's code (`"EACCES"`, `"ENOENT"`, …), `cause` being its error.
   */
  public readonly code: string;
  /** What the lock's `state` is with `orState`: `"busy"` for the first three codes, `"unavailable"` for any other. */
  public readonly state: "busy" | "unavailable";

  /** @internal */
  public constructor(key: LockKey, why: string, code: string, state: "busy" | "unavailable", cause?: unknown) {
    super(
      `cannot lock '${typeof key === "object" ? key.path : key}': ${why}`,
      cause === undefined ? undefined : { cause },
    );
    this.name = "FileLockError";
    this.code = code;
    this.state = state;
  }
}

/** A lock that {@link LockFile} gave, or with `tryLock` and `orState` the state of one it could not give. */
export class FileLock {
  /** Why the lock is `"unavailable"`, with its `code` (`"ENOENT"`, `"EACCES"`, …); `null` in every other state. */
  public readonly error: NodeJS.ErrnoException | null;
  #state: FileLockState;
  readonly #tokens: number | readonly number[];
  #timer: NodeJS.Timeout | undefined;

  /** @internal */
  public constructor(path: string, result: number | number[] | NodeJS.ErrnoException, options?: FileLockOptions) {
    this.error = null;
    if (Array.isArray(result) || (typeof result === "number" && result > 0)) {
      this.#tokens = result; // what frees it: without, it is never "held"
      this.#state = "held";
    } else {
      this.#tokens = 0;
      this.#state = result === 0 ? "busy" : "unavailable";
      if (result !== 0) {
        this.error = typeof result === "number" ? unavailable(path, result) : result;
      }
    }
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
 * All locks live in one file, made at the first lock, with the folders it lacks (closed to other users), and then kept:
 * taking one makes, opens and writes no file. The system frees the locks of a process that ends, however it ends.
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
 * const lock = await locks.lock("settings", { timeoutMs: 5_000 }); // throws when it cannot be had
 * try {
 *   // change the settings
 * } finally {
 *   lock.release();
 * }
 * ```
 */
export class LockFile {
  /** The lock file's absolute path. */
  public readonly path: string;
  readonly #path: number;
  /** The slot of {@link waitKey} when waits are to be told, else -1. */
  readonly #mark: number;

  /** Touches no file: a path no lock file can be made at shows as an `"unavailable"` lock. */
  public constructor(path: string, options?: LockFileOptions) {
    this.path = resolve(path);
    if (this.path.includes("\0")) {
      throw new TypeError("LockFile: path must not contain a null character");
    }
    this.#path = fileLockPath(this.path);
    this.#mark = options?.tellWaits === true ? fileLockSlot(waitKey(process.pid)) : -1;
  }

  /**
   * Takes the lock if it is free now, without waiting, and answers its state, never throwing for one it cannot have:
   * look at `state` before relying on it. It is `"busy"` too while others of this process wait for it.
   */
  public tryLock(key: LockKey, options?: FileLockOptions): FileLock {
    return new FileLock(this.path, this.#take(nameOf(key), options), options);
  }

  /**
   * The pid of a process that has the lock now, one of them when it is shared: this process's own when any thread or
   * `LockFile` of it has it. `null` when it is free, when the lock file cannot be opened (one deleted since this
   * process opened it is still asked), or for a `{ path }` whose folder is missing or closed. It takes nothing, so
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
   * The lock it gives is held. It rejects with a {@link FileLockError} when it ends without: `timeoutMs` over, `signal`
   * aborted, or no lock to be had. With `orState` it gives the state in place of that.
   */
  public async lock(key: LockKey, options?: FileLockWaitOptions): Promise<FileLock> {
    const name = nameOf(key);
    if (options?.signal?.aborted) {
      return this.#answer(key, 0, options);
    }
    let result = this.#take(name, options);
    if (result === 0 && typeof name === "string" && options?.timeoutMs !== 0) {
      options?.onWait?.(this.#holder(name));
      result = await this.#wait(name, options, options?.timeoutMs);
    }
    return this.#answer(key, result, options);
  }

  /**
   * As {@link lock}, blocking this thread while it waits, and served before the waits of {@link lock} this thread began
   * earlier. A lock this thread has itself is refused at once (`"EDEADLK"`), whatever `timeoutMs` is, as nothing could
   * free it meanwhile.
   */
  public lockSync(key: LockKey, options?: FileLockSyncOptions): FileLock {
    const name = nameOf(key);
    let result = this.#take(name, options);
    if (result !== 0 || typeof name !== "string") {
      return this.#answer(key, result, options);
    }
    const timeoutMs = options?.timeoutMs;
    let own = fileLockHolder(this.#path, name, false) < 0;
    if (!own && timeoutMs !== 0) {
      options?.onWait?.(this.#holder(name));
      const ms = timeoutMs !== undefined && isLimit(timeoutMs) ? timeoutMs : -1;
      result = fileLockBlock(this.#path, name, options?.shared === true, ms, nothing, this.#mark);
      own = result === OWN; // taken by onWait, or had in the file the wait went to
    }
    return this.#answer(key, own ? 0 : result, options, own);
  }

  /**
   * Takes the locks of all `keys` as one, as {@link lock} does one: it has them all, or throws and holds none. They are
   * taken in an order that is the same for every caller, so two `lockAll` in one lock file never deadlock; nested, in
   * two lock files, they can. `timeoutMs` is for them all, and `maxHeldMs` starts when all are held.
   */
  public async lockAll(keys: Iterable<LockKey>, options?: FileLockWaitOptions): Promise<FileLock> {
    const named = Array.from(keys, (key) => [nameOf(key), key] as const);
    if (options?.signal?.aborted) {
      return this.#answer(named[0]?.[1] ?? { path: this.path }, 0, options);
    }
    const bySlot = new Map<number, [name: string, key: LockKey]>();
    for (const [name, key] of named) {
      if (typeof name === "object") {
        return this.#answer(key, name, options);
      }
      bySlot.set(fileLockSlot(name), [name, key]);
    }
    const end = endOf(options?.timeoutMs);
    const tokens: number[] = [];
    let waited = false;
    try {
      for (const [, [name, key]] of [...bySlot].sort(([a], [b]) => a - b)) {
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
          return this.#answer(key, result, options);
        }
        tokens.push(result);
      }
    } catch (error) {
      free(tokens);
      throw error;
    }
    return new FileLock(this.path, tokens, options);
  }

  /**
   * Calls `fn` with the lock, as {@link lock} gives it, and frees it however `fn` ends. Where {@link lock} would throw
   * it throws too, `fn` not called; with `orState`, `fn` is called without the lock then: it looks at `lock.state`.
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

  /** The lock a call that may wait ends with: `own` when it is this thread that has it. */
  #answer(
    key: LockKey,
    result: number | NodeJS.ErrnoException,
    options: FileLockWaitOptions | undefined,
    own = false,
  ): FileLock {
    const lock = new FileLock(this.path, result, options);
    const { state, error } = lock;
    if (state === "held" || options?.orState === true) {
      return lock;
    }
    if (error !== null) {
      throw new FileLockError(key, error.message, error.code ?? "UNKNOWN", "unavailable", error);
    }
    if (own) {
      throw new FileLockError(key, "this thread has it already", "EDEADLK", "busy");
    }
    const signal = options?.signal;
    if (signal?.aborted) {
      throw new FileLockError(key, "its wait was aborted", "ABORT_ERR", "busy", signal.reason);
    }
    throw new FileLockError(key, `another still has it after ${options?.timeoutMs} ms`, "ETIMEDOUT", "busy");
  }

  #take(name: string | NodeJS.ErrnoException, options: FileLockOptions | undefined): number | NodeJS.ErrnoException {
    return typeof name === "object" ? name : fileLockTake(this.#path, name, options?.shared === true);
  }

  #holder(name: string, anew = false): number | null {
    return Math.abs(fileLockHolder(this.#path, name, anew)) || null;
  }

  async #wait(name: string, options: FileLockWaitOptions | undefined, timeoutMs: number | undefined): Promise<number> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return 0; // by onWait
    }
    const id = fileLockWaitId();
    const cancel = (): void => fileLockCancel(name, id);
    const timer = timeoutMs !== undefined && isLimit(timeoutMs) ? setTimeout(cancel, timeoutMs) : undefined;
    signal?.addEventListener("abort", cancel);
    const result = await fileLockWait(this.#path, name, options?.shared === true, id, this.#mark);
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    if (signal?.aborted) {
      if (result > 0) {
        fileLockRelease(result); // granted as the signal aborted
      }
      return 0;
    }
    return result;
  }
}

/** The key process `pid` holds while it waits: no caller's is likely to be of this form. */
function waitKey(pid: number): string {
  return `\0waits/${pid}`;
}

/** The string that names `key`'s lock in the file, or why its folder cannot be read. Throws for a wrong type. */
function nameOf(key: LockKey): string | NodeJS.ErrnoException {
  if (typeof key === "string") {
    return key;
  }
  if (typeof key !== "object" || key === null) {
    throw new TypeError("LockFile: key must be a string or a { path }");
  }
  let path = key.path; // as given: `link/..` is where the system goes by it, not what its text says
  let name = basename(path);
  try {
    if (name === "" || name === "." || name === "..") {
      path = realpathSync.native(path); // a folder, by its own name
      name = basename(path);
    }
    const { dev, ino } = statSync(dirname(path), { bigint: true });
    return `${dev}:${ino}/${name}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).syscall === undefined) {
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
