/**
 * Native file watcher — recursive OS-event/poll watching with built-in
 * coalescing, debounce, a "watched set" signal mode, dynamic set updates, and
 * the dispose pattern. See {@link WatchOptions}.
 *
 * @module
 */

import { resolve, sep } from "node:path";
import type { WatchNativeBatch, WatchNativeConfig } from "./init-native";
import { binding } from "./init-native";
import { toComparablePath } from "./utils";
import type {
  WatchBatch,
  WatchChangeListener,
  WatchErrorCode,
  WatchErrorListener,
  WatchEvent,
  WatchEventType,
  WatchIgnorePredicate,
  WatchIgnoreRule,
  WatchOptions,
} from "./watcher-types";

/** Error delivered to a watcher's error listener for a backend failure. Carries a
 *  {@link WatchErrorCode} `code`. (A change listener that throws is forwarded as
 *  its original error, not wrapped in `WatchError`.) */
export class WatchError extends Error {
  /** See {@link WatchErrorCode}; unknown codes should be treated as `EBACKEND`. */
  public readonly code: WatchErrorCode | (string & {});
  public constructor(message: string, code: WatchErrorCode | string = "EBACKEND") {
    super(message);
    this.name = "WatchError";
    this.code = code;
  }
}

const {
  watchStart,
  watchHasNativeBackend,
  watchClose,
  watchSetTargets,
  watchSetRef,
  watchWriteSnapshot,
  watchEventsSince,
} = binding;

const isWindows = sep === "\\";

const DEFAULT_DEBOUNCE_MS = 30;
const DEFAULT_MAX_DEBOUNCE_MS = 300;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_MAX_QUEUE = 4096;

/** Frozen, not just shared: these instances are handed to every consumer, so an
 *  in-place `push`/`sort` on one would corrupt all later ones. */
const EMPTY_EVENTS: readonly WatchEvent[] = Object.freeze([]);
const EMPTY_PATHS = Object.freeze([]) as unknown as string[];
const EMPTY_U8 = new Uint8Array(0);

/** WatchEventType by native code (1=create, 2=update, 3=delete); index 0 (None) is never emitted. */
const TYPE_BY_CODE: readonly WatchEventType[] = ["create", "create", "update", "delete"];

/** Glob metacharacters that mark an ignore string as a glob rather than a path. */
const GLOB_RE = /[*?[\]{}]/;

/** True for a promise-like value (an async listener returns one despite the `void` type). */
function isThenable(v: unknown): v is Promise<unknown> {
  return v != null && typeof (v as { then?: unknown }).then === "function";
}

/** Resolve to the absolute, forward-slash form the native layer expects — which is
 *  {@link toComparablePath}, so a caller can key its own maps the same way. */
function toAbsPosix(p: string): string {
  return toComparablePath(resolve(p));
}

/** Convert a forward-slash native-emitted path back to the platform separator. */
function fromPosix(p: string): string {
  return isWindows ? p.replaceAll("/", "\\") : p;
}

function toList(p: string | readonly string[] | null | undefined): string[] {
  if (p == null) {
    return [];
  }
  if (typeof p === "string") {
    return [toAbsPosix(p)];
  }
  const arr = p.map(toAbsPosix);
  return arr.length > 1 ? [...new Set(arr)] : arr; // dedup normalized paths
}

/** Parent directory of a forward-slash path. */
function posixDirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i > 0 ? p.slice(0, i) : "/";
}

/**
 * Roots covering a set of files (for OS backends): the members' distinct parent
 * directories, every one of them.
 *
 * Nested directories are deliberately NOT collapsed into an enclosing root. In
 * files-set mode each root is watched *shallowly* (see `shallowRoots` native-side),
 * so an ancestor does not cover its descendants — dropping `/p/a/b` because `/p`
 * is also a root would silently stop watching `/p/a/b`'s members. It also keeps
 * the watch proportional to the member set: collapsing meant one member at a
 * repository root pulled its entire tree — `node_modules`, `.git` and all — into
 * a recursive subscription, which cost ~100ms of synchronous baseline scan at
 * `start()` and, on inotify, a watch descriptor per directory in the tree.
 */
function deriveRoots(members: readonly string[]): string[] {
  if (members.length === 0) {
    return [];
  }
  return [...new Set(members.map(posixDirname))].sort();
}

interface SplitIgnore {
  paths: string[]; // absolute prefixes (matched native-side, also tree-pruned)
  globs: string[]; // matched native-side (wildmatch) against the root-relative path
  predicates: WatchIgnorePredicate[]; // matched JS-side on delivered events (RegExps folded in)
}

/**
 * Split `ignore` rules into path-prefixes, globs, and JS-side predicates:
 *  - a predicate → kept as-is (matched JS-side on delivered events);
 *  - `RegExp` → folded into a predicate (matched JS-side on delivered event paths);
 *  - a glob string (has `*?[]{}` metachars) → matched native-side, root-relative;
 *  - a bare name (no path separator) → basename match anywhere in the tree,
 *    expanded to `**​/name` (the entry) + `**​/name/**` (its subtree);
 *  - anything else (contains a separator) → an absolute path prefix (tree-pruned).
 */
function splitIgnore(ignore?: readonly WatchIgnoreRule[]): SplitIgnore {
  const paths: string[] = [];
  const globs: string[] = [];
  const predicates: WatchIgnorePredicate[] = [];
  if (ignore) {
    for (const rule of ignore) {
      if (typeof rule === "function") {
        predicates.push(rule);
      } else if (rule instanceof RegExp) {
        predicates.push((path) => rule.test(path));
      } else if (GLOB_RE.test(rule)) {
        globs.push(isWindows ? rule.replaceAll("\\", "/") : rule);
      } else if (!rule.includes("/") && !rule.includes("\\")) {
        globs.push(`**/${rule}`, `**/${rule}/**`); // bare name → basename match anywhere
      } else {
        paths.push(toAbsPosix(rule));
      }
    }
  }
  return { paths, globs, predicates };
}

/** Materialize the per-event objects from a columnar batch (lazy — only on `.events` access). */
function buildWatchEvents(paths: readonly string[], types: Uint8Array, dirs: Uint8Array): readonly WatchEvent[] {
  const n = paths.length;
  if (n === 0) {
    return EMPTY_EVENTS; // frozen: the shared empty batches expose this array
  }
  const events: WatchEvent[] = new Array(n);
  for (let i = 0; i < n; i++) {
    events[i] = { path: paths[i], type: TYPE_BY_CODE[types[i]], isDir: dirs[i] !== 0 };
  }
  return events;
}

/** Wrap columnar batch data with a lazy `events` getter so a paths-only consumer
 *  never pays to build the `WatchEvent[]`. */
function makeWatchBatch(paths: string[], types: Uint8Array, dirs: Uint8Array, overflow: boolean): WatchBatch {
  let events: readonly WatchEvent[] | undefined;
  return {
    paths,
    overflow,
    get events(): readonly WatchEvent[] {
      return (events ??= buildWatchEvents(paths, types, dirs));
    },
  };
}

// Built through the same factory as real batches so every WatchBatch a consumer
// touches has one hidden class — a frozen object literal here would give
// `batch.events` two shapes (data property vs accessor) at the same call site.

/** Shared no-change result. */
const EMPTY_BATCH: WatchBatch = makeWatchBatch(EMPTY_PATHS, EMPTY_U8, EMPTY_U8, false);

/** Shared overflow-only signal (a drop whose recovery diff netted no surviving events). */
const EMPTY_OVERFLOW_BATCH: WatchBatch = makeWatchBatch(EMPTY_PATHS, EMPTY_U8, EMPTY_U8, true);

/** Apply JS-side predicate filtering + path de-normalization to a native columnar batch. */
function postProcessBatch(
  native: WatchNativeBatch,
  predicates: readonly WatchIgnorePredicate[],
  normalizePaths: boolean
): WatchBatch | null {
  let { paths, types, dirs } = native;
  const overflow = native.overflow;
  const n = paths.length;
  if (predicates.length !== 0 && n !== 0) {
    const keptPaths: string[] = [];
    const keptTypes: number[] = [];
    const keptDirs: number[] = [];
    for (let i = 0; i < n; i++) {
      const path = paths[i];
      const isDir = dirs[i] !== 0;
      if (!predicates.some((p) => p(path, isDir))) {
        keptPaths.push(path);
        keptTypes.push(types[i]);
        keptDirs.push(dirs[i]);
      }
    }
    if (keptPaths.length !== n) {
      paths = keptPaths;
      types = Uint8Array.from(keptTypes);
      dirs = Uint8Array.from(keptDirs);
    }
  }
  if (paths.length === 0) {
    // Preserve an overflow-only batch (a drop that netted no surviving events)
    // as a zero-event signal; otherwise there is nothing to deliver.
    return overflow ? EMPTY_OVERFLOW_BATCH : null;
  }
  if (!normalizePaths && isWindows) {
    paths = paths.map(fromPosix);
  }
  return makeWatchBatch(paths, types, dirs, overflow);
}

/**
 * A live filesystem watcher. Create via `new Watcher(options)`, then `start()`.
 * Release with `close()` (or the `Symbol.dispose`/`Symbol.asyncDispose` methods,
 * usable via `using`/`await using` when transpiled or on a Node that supports the
 * syntax — the methods themselves work on Node 22).
 */
export class Watcher {
  #handle = -1;
  #closed = false;
  #started = false;

  #filesMode: boolean;
  #roots: string[]; // tree mode: the roots; files mode: unused (derived)
  #members: string[]; // files mode: the watched set
  #derivedRoots: string[] | null = null; // memoized deriveRoots(#members), invalidated on set change
  #ignorePaths: string[];
  #ignoreGlobs: string[];
  #ignorePredicates: WatchIgnorePredicate[];

  #followSymlinks: boolean;
  #directories: boolean;
  #normalizePaths: boolean;
  #pollIntervalMs: number;
  #debounceMs: number;
  #maxDebounceMs: number;
  #leading: boolean;
  #ref: boolean;
  #maxQueue: number;
  #poll: boolean; // requested: force the poll fallback
  #polling?: boolean; // effective poll state (forced, or no native backend), memoized
  #signal?: AbortSignal | undefined;

  #changeListeners = new Set<WatchChangeListener>();
  #errorListeners = new Set<WatchErrorListener>();
  #onAbort?: (() => void) | undefined;
  #closeWaiters = new Set<() => void>(); // woken by close() to release `once()` / async iteration

  #pauseDepth = 0; // re-entrant: every pause() must be matched by a resume() (or resume(true))
  #pausedEvents = new Map<string, WatchEvent>(); // coalesced by path while paused/delivering, flushed later
  #pausedOverflow = false;
  #delivering = false; // an async onChange is in flight — buffer + coalesce until it settles

  public constructor(options: WatchOptions = {}) {
    this.#filesMode = options.files != null;
    this.#members = this.#filesMode ? toList(options.files) : [];
    this.#roots = toList(options.paths);

    const ig = splitIgnore(options.ignore);
    this.#ignorePaths = ig.paths;
    this.#ignoreGlobs = ig.globs;
    this.#ignorePredicates = ig.predicates;

    this.#followSymlinks = options.followSymlinks ?? false;
    this.#directories = options.directories ?? false;
    this.#normalizePaths = options.normalizePaths ?? true;
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.#maxDebounceMs = options.maxDebounceMs ?? DEFAULT_MAX_DEBOUNCE_MS;
    this.#leading = options.leading ?? false;
    this.#ref = options.ref ?? false;
    this.#maxQueue = options.maxQueue && options.maxQueue > 0 ? options.maxQueue : DEFAULT_MAX_QUEUE;
    this.#poll = options.polling ?? false;
    this.#signal = options.signal;

    if (options.onChange) {
      this.#changeListeners.add(options.onChange);
    }
    if (options.onError) {
      this.#errorListeners.add(options.onError);
    }
  }

  /**
   * Arm the watch: initial scan + OS subscribe. Synchronous (the baseline scan
   * runs on the calling thread) and idempotent; returns `this` for chaining.
   * Throws if the watcher is already closed or its signal is aborted.
   */
  public start(): this {
    if (this.#closed) {
      throw new Error("Watcher is closed");
    }
    if (this.#started) {
      return this;
    }
    if (this.#signal?.aborted) {
      this.#closed = true;
      throw new Error("Watch aborted");
    }

    const config: WatchNativeConfig = {
      filesMode: this.#filesMode,
      roots: this.#effectiveRoots(),
      files: this.#members,
      ignorePaths: this.#ignorePaths,
      ignoreGlobs: this.#ignoreGlobs,
      followSymlinks: this.#followSymlinks,
      directories: this.#directories,
      pollIntervalMs: this.#pollIntervalMs,
      debounceMs: this.#debounceMs,
      maxDebounceMs: this.#maxDebounceMs,
      leading: this.#leading,
      ref: this.#ref,
      polling: this.#poll,
    };
    this.#handle = watchStart(config, this.#onNativeChange, this.#onNativeError);
    this.#started = true;

    if (this.#signal) {
      this.#onAbort = () => this.close();
      this.#signal.addEventListener("abort", this.#onAbort, { once: true });
    }
    return this;
  }

  /**
   * Stop watching and release all resources. Synchronous and idempotent — the
   * watcher stops delivering immediately; the OS handles are freed on the native
   * loop shortly after.
   */
  public close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    // Drop anything buffered so a still-settling async onChange can't flush a
    // batch to listeners after close() (see the #delivering guard in #deliver).
    this.#pausedEvents.clear();
    this.#pausedOverflow = false;
    if (this.#signal && this.#onAbort) {
      this.#signal.removeEventListener("abort", this.#onAbort);
      this.#onAbort = undefined;
    }
    if (this.#handle >= 0) {
      watchClose(this.#handle);
      this.#handle = -1;
    }
    for (const wake of this.#closeWaiters) {
      wake();
    }
    this.#closeWaiters.clear();
  }

  // --- Dynamic watched-set / roots (no teardown, no re-subscribe) ---

  /** Replace the recursive roots in place. */
  public setPaths(paths: string | readonly string[]): this {
    this.#roots = toList(paths);
    return this.#pushTargets();
  }

  /** Replace the `files` set in place. Switches to files-set mode. */
  public setFiles(files: readonly string[] | null): this {
    this.#filesMode = files != null;
    this.#members = toList(files);
    this.#derivedRoots = null;
    return this.#pushTargets();
  }

  /** Add files/dirs to the current set (union). Operates on the active list. */
  public add(paths: string | readonly string[]): this {
    const set = new Set(this.#filesMode ? this.#members : this.#roots);
    for (const p of toList(paths)) {
      set.add(p);
    }
    return this.#setActive([...set]);
  }

  /** Remove files/dirs from the current set. Operates on the active list. */
  public remove(paths: string | readonly string[]): this {
    const drop = new Set(toList(paths));
    const active = this.#filesMode ? this.#members : this.#roots;
    return this.#setActive(active.filter((t) => !drop.has(t)));
  }

  /** Replace the active list (members in files mode, roots otherwise), invalidating memoized roots. */
  #setActive(next: string[]): this {
    if (this.#filesMode) {
      this.#members = next;
      this.#derivedRoots = null;
    } else {
      this.#roots = next;
    }
    return this.#pushTargets();
  }

  // --- Listeners ---

  /** Subscribe to change batches. Returns an unsubscribe function. */
  public on(event: "change", cb: WatchChangeListener): () => void;
  /** Subscribe to backend failures and listener throws. Returns an unsubscribe function. */
  public on(event: "error", cb: WatchErrorListener): () => void;
  public on(event: "change" | "error", cb: WatchChangeListener | WatchErrorListener): () => void {
    if (event === "error") {
      this.#errorListeners.add(cb as WatchErrorListener);
      return () => this.#errorListeners.delete(cb as WatchErrorListener);
    }
    this.#changeListeners.add(cb as WatchChangeListener);
    return () => this.#changeListeners.delete(cb as WatchChangeListener);
  }

  /** Unsubscribe a change listener. */
  public off(event: "change", cb: WatchChangeListener): void;
  /** Unsubscribe an error listener. */
  public off(event: "error", cb: WatchErrorListener): void;
  public off(event: "change" | "error", cb: WatchChangeListener | WatchErrorListener): void {
    if (event === "error") {
      this.#errorListeners.delete(cb as WatchErrorListener);
    } else {
      this.#changeListeners.delete(cb as WatchChangeListener);
    }
  }

  /** Resolve with the next `change` batch (or `error`). Rejects if the watcher closes first. */
  public once(event: "change"): Promise<WatchBatch>;
  public once(event: "error"): Promise<Error>;
  public once(event: "change" | "error"): Promise<WatchBatch | Error> {
    return new Promise((resolve, reject) => {
      if (this.#closed) {
        reject(new Error("Watcher is closed"));
        return;
      }
      const onClose = (): void => {
        off();
        reject(new Error("Watcher closed before a matching event"));
      };
      const off = this.on(event as "change", (value: WatchBatch) => {
        this.#closeWaiters.delete(onClose);
        off();
        resolve(value);
      });
      this.#closeWaiters.add(onClose);
    });
  }

  /**
   * Async-iterate `change` batches: `for await (const batch of watcher) { … }`.
   * The loop ends cleanly when the watcher is closed. Backpressure-friendly —
   * batches that arrive while the consumer is busy queue up in order.
   */
  public async *[Symbol.asyncIterator](): AsyncIterableIterator<WatchBatch> {
    // Ring-style queue: dequeue by advancing `head` and nulling the slot (O(1),
    // no Array.shift re-indexing); compact the consumed prefix when it dominates.
    const queue: (WatchBatch | undefined)[] = [];
    let head = 0;
    const maxQueue = this.#maxQueue;
    let dropped = false; // an over-cap batch was dropped: flag the next yield as overflow
    let wake: (() => void) | undefined;
    const flush = (): void => {
      const w = wake;
      if (w) {
        wake = undefined;
        this.#closeWaiters.delete(w);
        w();
      }
    };
    const dispose = this.on("change", (b) => {
      if (queue.length - head >= maxQueue) {
        queue[head++] = undefined; // bound memory: drop the oldest, surface it as overflow
        dropped = true;
        if (head >= maxQueue) {
          queue.splice(0, head); // sustained backlog: reclaim the dropped prefix
          head = 0;
        }
      }
      queue.push(b);
      flush();
    });
    try {
      for (;;) {
        while (head < queue.length) {
          const b = queue[head] as WatchBatch;
          queue[head++] = undefined; // release the ref eagerly
          if (head >= queue.length) {
            queue.length = 0; // fully drained — reset instead of growing forever
            head = 0;
          }
          // Read+clear `dropped` before yielding: a drop that lands while this
          // yield is suspended must survive to flag the *next* dequeued batch.
          if (dropped) {
            dropped = false;
            yield b.overflow ? b : { events: b.events, paths: b.paths, overflow: true };
          } else {
            yield b;
          }
        }
        if (this.#closed) {
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          this.#closeWaiters.add(resolve);
        });
      }
    } finally {
      dispose();
      flush();
    }
  }

  // --- Lifecycle ---

  /** Keep the process alive while watching. */
  public ref(): this {
    this.#ref = true;
    if (this.#handle >= 0) {
      watchSetRef(this.#handle, true);
    }
    return this;
  }

  /** Let the process exit even while watching (default). */
  public unref(): this {
    this.#ref = false;
    if (this.#handle >= 0) {
      watchSetRef(this.#handle, false);
    }
    return this;
  }

  // --- Pause / resume ---

  /**
   * Suspend delivery to listeners. The OS keeps watching and changes keep being
   * collected + coalesced; {@link resume} flushes everything buffered since as a
   * single batch. Handy for muting a build tool's own output writes.
   *
   * Re-entrant: nested `pause()` calls stack — each needs a matching `resume()`.
   */
  public pause(): this {
    this.#pauseDepth++;
    return this;
  }

  /**
   * Undo one {@link pause}. Delivery resumes (flushing everything buffered as one
   * coalesced batch) only when the last outstanding pause is lifted. Pass
   * `force: true` to drop all outstanding pauses at once.
   */
  public resume(force = false): this {
    if (this.#pauseDepth === 0) {
      return this;
    }
    this.#pauseDepth = force ? 0 : this.#pauseDepth - 1;
    if (this.#pauseDepth === 0) {
      this.#flushBuffered();
    }
    return this;
  }

  /** True while delivery is suspended by one or more {@link pause} calls. */
  public get paused(): boolean {
    return this.#pauseDepth > 0;
  }

  /**
   * Force-deliver everything buffered by {@link pause} (or a still-running async
   * `onChange`) right now, as one coalesced batch, without lifting any pause.
   * No-op while a delivery is in flight (flushing then would let async handlers
   * overlap) or when nothing is buffered.
   */
  public flush(): this {
    if (!this.#delivering && (this.#pausedEvents.size !== 0 || this.#pausedOverflow)) {
      this.#emitBuffered();
    }
    return this;
  }

  // --- State (read-only) ---

  /** Armed and receiving events. */
  public get watching(): boolean {
    return this.#started && !this.#closed;
  }

  /** True once closed. */
  public get closed(): boolean {
    return this.#closed;
  }

  /** Current recursive roots (derived from the set in files-set mode). */
  public get paths(): readonly string[] {
    return this.#effectiveRoots();
  }

  /** Current known set, or null when not in files-set mode. */
  public get files(): readonly string[] | null {
    return this.#filesMode ? this.#members.slice() : null;
  }

  /** Whether the portable poll fallback is in use — either forced (`polling: true`)
   *  or because no OS-event backend exists on this platform. Poll is correct but
   *  higher-latency/CPU, so consumers may warn or adjust. */
  public get polling(): boolean {
    return (this.#polling ??= this.#poll || !watchHasNativeBackend());
  }

  // --- Disposal ---

  /** Teardown; enables `await using`. Equivalent to `close()`. */
  public async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  /** Teardown; enables `using`. Equivalent to `close()`. */
  public [Symbol.dispose](): void {
    this.close();
  }

  // --- Internals ---

  /** Roots to hand a backend: explicit roots in tree mode, derived (memoized) in files mode. */
  #effectiveRoots(): string[] {
    if (!this.#filesMode) {
      return this.#roots.slice();
    }
    return (this.#derivedRoots ??= deriveRoots(this.#members));
  }

  #pushTargets(): this {
    if (this.#handle >= 0) {
      watchSetTargets(this.#handle, this.#effectiveRoots(), this.#filesMode ? this.#members : null);
    }
    return this;
  }

  /**
   * Route an error to the `error` listeners. A listener that itself throws or
   * rejects is swallowed (no recursion). An async watcher error must NEVER crash
   * the host process: with no error listener attached the error is dropped (attach
   * `onError` / `.on("error", …)` to observe backend failures and handler throws).
   */
  #emitError(err: unknown): void {
    if (this.#errorListeners.size === 0) {
      return; // unobserved async error: drop it rather than terminate the process
    }
    const e = err instanceof Error ? err : new Error(String(err));
    for (const cb of this.#errorListeners) {
      try {
        const r = cb(e);
        if (isThenable(r)) {
          r.catch(() => {}); // an async error handler that rejects: swallow
        }
      } catch {
        // a sync error handler that throws: swallow, never re-enter #emitError
      }
    }
  }

  #onNativeChange = (native: WatchNativeBatch): void => {
    const batch = postProcessBatch(native, this.#ignorePredicates, this.#normalizePaths);
    if (!batch) {
      return;
    }
    // Buffer + coalesce while paused, or while a prior async onChange is still
    // running — so async listeners never overlap (a locking onChange can't
    // re-enter) and bursts collapse into the next delivery.
    if (this.#pauseDepth > 0 || this.#delivering) {
      const events = batch.events;
      for (let i = 0; i < events.length; i++) {
        this.#mergePaused(events[i]);
      }
      this.#pausedOverflow ||= batch.overflow;
      return;
    }
    this.#deliver(batch);
  };

  /**
   * Deliver a batch to every change listener. Sync listeners run inline;
   * listeners returning a promise are awaited (serialized) — until they all
   * settle, further batches buffer and coalesce. Any throw/rejection is routed
   * to the error listeners.
   */
  #deliver(batch: WatchBatch): void {
    if (this.#closed) {
      return; // never deliver after close (e.g. a buffered flush that settles late)
    }
    let pending: Promise<unknown>[] | null = null;
    for (const cb of this.#changeListeners) {
      try {
        const r = cb(batch);
        if (isThenable(r)) {
          (pending ??= []).push(r);
        }
      } catch (err) {
        this.#emitError(err);
      }
    }
    if (pending === null) {
      return; // fully synchronous delivery
    }
    this.#delivering = true;
    void Promise.allSettled(pending).then((results) => {
      this.#delivering = false;
      if (this.#closed) {
        return; // closed while an async onChange was settling: don't route errors or flush post-close
      }
      for (const r of results) {
        if (r.status === "rejected") {
          this.#emitError(r.reason);
        }
      }
      this.#flushBuffered();
    });
  }

  /** Deliver the buffer as one coalesced batch, but only when unpaused and idle. */
  #flushBuffered(): void {
    if (this.#pauseDepth === 0) {
      this.flush();
    }
  }

  /** Drain the paused/coalesced buffer into a single delivered batch (unconditional). */
  #emitBuffered(): void {
    const pending = this.#pausedEvents;
    const events = [...pending.values()];
    pending.clear();
    const overflow = this.#pausedOverflow;
    this.#pausedOverflow = false;
    this.#deliver({ events, paths: events.map((e) => e.path), overflow });
  }

  /** Coalesce an event into the paused buffer (mirrors the native merge rules). */
  #mergePaused(e: WatchEvent): void {
    const pending = this.#pausedEvents;
    const path = e.path;
    const prev = pending.get(path);
    if (prev === undefined) {
      pending.set(path, e);
    } else if (e.type === "create") {
      pending.set(path, { path, type: prev.type === "delete" ? "update" : "create", isDir: e.isDir });
    } else if (e.type === "delete") {
      if (prev.type === "create") {
        pending.delete(path); // create then delete cancels out
      } else {
        pending.set(path, e);
      }
    }
    // "update" never overrides a pending create/delete
  }

  #onNativeError = (err: Error): void => {
    // Native errors carry a string `code`; surface them as a typed WatchError so
    // listeners can branch on `.code` and `instanceof WatchError`.
    const code = (err as { code?: unknown }).code;
    this.#emitError(typeof code === "string" ? new WatchError(err.message, code) : err);
  };
}

/**
 * Construct and {@link Watcher.start | start} a watcher in one call — the
 * ergonomic entry point. Returns the armed watcher (synchronous).
 *
 * @example
 * ```ts
 * const w = watch({ paths: "src", onChange: (b) => rebuild(b.paths) });
 * // ...later
 * w.close();
 * ```
 */
export function watch(options?: WatchOptions): Watcher {
  return new Watcher(options).start();
}

/** Options for {@link writeWatchSnapshot} / {@link getWatchEventsSince}. */
export interface WatchSnapshotOptions {
  /** Ignore rules: bare names, glob strings, path prefixes, `RegExp`, or predicates.
   *  `RegExp`/predicate rules apply only to {@link getWatchEventsSince} output. */
  ignore?: readonly WatchIgnoreRule[];
  /** Follow symlinked directories. Default false. */
  followSymlinks?: boolean;
  /** For {@link getWatchEventsSince}: emit forward-slash paths. Default true. */
  normalizePaths?: boolean;
}

/**
 * Scan `root` and write a snapshot of its file tree (path + stat metadata) to
 * `snapshotPath`. Pair with {@link getWatchEventsSince} to detect changes that
 * happened while nothing was watching. Resolves to `snapshotPath`.
 */
export function writeWatchSnapshot(
  root: string,
  snapshotPath: string,
  options?: WatchSnapshotOptions
): Promise<string> {
  const ig = splitIgnore(options?.ignore);
  return watchWriteSnapshot(
    toAbsPosix(root),
    resolve(snapshotPath),
    ig.paths,
    ig.globs,
    options?.followSymlinks ?? false
  );
}

/**
 * Re-scan `root` and diff against a snapshot written by {@link writeWatchSnapshot},
 * returning a coalesced batch of the changes since. Change detection is
 * stat-metadata based (size/mtime/inode) — more accurate than mtime-only.
 */
export async function getWatchEventsSince(
  root: string,
  snapshotPath: string,
  options?: WatchSnapshotOptions
): Promise<WatchBatch> {
  const ig = splitIgnore(options?.ignore);
  const native = await watchEventsSince(
    toAbsPosix(root),
    resolve(snapshotPath),
    ig.paths,
    ig.globs,
    options?.followSymlinks ?? false
  );
  // postProcessBatch returns null only when every event was filtered out (and no
  // overflow) — that means an empty result, NOT the unfiltered native batch.
  return postProcessBatch(native, ig.predicates, options?.normalizePaths ?? true) ?? EMPTY_BATCH;
}
