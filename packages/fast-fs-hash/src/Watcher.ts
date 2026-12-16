/**
 * Native file watcher — recursive OS-event/poll watching with built-in
 * coalescing, debounce, a "watched set" signal mode, dynamic set updates, and
 * the dispose pattern. See {@link WatchOptions}.
 *
 * @module
 */

import { writeFile } from "node:fs/promises";
import { isAbsolute, posix, resolve, sep } from "node:path";

import type {
  NativeGitConfigFiles,
  NativeGitDiffTreesArgs,
  NativeGitPlaces,
  NativeGitShortIdArgs,
  NativeGitStatusArgs,
  NativeGitTrackedArgs,
  NativeGitUntrackedArgs,
  WatchNativeBatch,
  WatchNativeConfig,
  WatchNativeGitEnv,
  WatchNativeIgnore,
  WatchNativeIgnoreHandle,
} from "./init-native";
import { binding } from "./init-native";
import { toComparablePath } from "./utils";
import type {
  GitFileStatus,
  GitIgnoreOptions,
  GitConfigEntry,
  GitConfigOptions,
  GitDiffFormat,
  GitDiffTreesOptions,
  GitShortIdOptions,
  GitStatusOptions,
  GitTreeOptions,
  GitTrackedOptions,
  GitUntrackedOptions,
  WatchBackend,
  WatchBackendName,
  WatchBatch,
  WatchChanges,
  WatchChangeListener,
  WatchErrorCode,
  WatchErrorListener,
  WatchEvent,
  WatchEventType,
  WatchFilter,
  WatchOptions,
} from "./watcher-types";

/** Error delivered to a watcher's error listener for a backend failure. Carries a
 *  {@link WatchErrorCode} `code`. (A change listener that throws is forwarded as
 *  its original error, not wrapped in `WatchError`.) */
export class WatchError extends Error {
  /** See {@link WatchErrorCode}; unknown codes should be treated as `EBACKEND`. */
  public readonly code: WatchErrorCode | (string & {});
  public constructor(message: string, code: WatchErrorCode | (string & {}) = "EBACKEND") {
    super(message);
    this.name = "WatchError";
    this.code = code;
  }
}

const {
  watchStart,
  watchBackends,
  watchClose,
  watchSetTargets,
  watchSetRef,
  watchSetHold,
  watchIsListed,
  watchBackend,
  watchFlush,
  watchSnapshot,
  watchWriteSnapshot,
  watchEventsSince,
  ignoreCreate,
  ignoreTest,
  ignoreClear,
  gitAttribute: nativeGitAttribute,
  gitAttributeSync: nativeGitAttributeSync,
  gitConfigEntries: nativeGitConfigEntries,
  gitConfigEntriesSync: nativeGitConfigEntriesSync,
  gitDiffTrees: nativeGitDiffTrees,
  gitDiffTreesSync: nativeGitDiffTreesSync,
  gitShortId: nativeGitShortId,
  gitShortIdSync: nativeGitShortIdSync,
  gitStatus: nativeGitStatus,
  gitStatusSync: nativeGitStatusSync,
  gitTracked: nativeGitTracked,
  gitTrackedSync: nativeGitTrackedSync,
  gitUntracked: nativeGitUntracked,
  gitUntrackedSync: nativeGitUntrackedSync,
} = binding;

/** This build's backends on this OS, the platform's default first; read at the first watcher, never at import. */
let availableBackends: readonly WatchBackendName[] | undefined;

/** `FAST_FS_HASH_WATCH_BACKEND` (case ignored) when it is `"default"` or a backend this OS runs, else `requested`
 *  when this OS runs it, else the platform's default (`"default"` and `undefined` included). */
function resolveBackend(requested: WatchBackend | undefined): WatchBackendName {
  const available = (availableBackends ??= watchBackends());
  const forced = process.env.FAST_FS_HASH_WATCH_BACKEND?.toLowerCase();
  if (forced === "default") {
    return available[0];
  }
  let found = available[0];
  for (let i = 0; i < available.length; ++i) {
    if (available[i] === forced) {
      return available[i];
    }
    if (available[i] === requested) {
      found = available[i];
    }
  }
  return found;
}

const isWindows = sep === "\\";

const DEFAULT_DEBOUNCE_MS = 30;
const DEFAULT_MAX_DEBOUNCE_MS = 300;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_MAX_QUEUE = 4096;
/** The events {@link Watcher.changesSince} answers from, at most: the oldest batches past it are dropped. */
let historyMaxEvents = 100_000;
/** Each watcher's clock id: this process's, then a count, so clocks of other watchers and processes never match. */
let clockIds = 0;
const CLOCK_PREFIX = `${process.pid.toString(36)}.${Math.floor(Math.random() * 0x7fffffff).toString(36)}.`;

const NO_ROOTS: readonly string[] = [];
const EMPTY_U8 = new Uint8Array(0);

/** WatchEventType by native code (1=create, 2=update, 3=delete, 4=git); index 0 (None) is never emitted. */
const TYPE_BY_CODE: readonly WatchEventType[] = ["create", "create", "update", "delete", "git"];

/** The native code of a `"git"` event: no filter judges it. */
const TYPE_CODE_GIT = 4;

/** True for a promise-like value (an async listener returns one despite the `void` type). */
function isThenable(v: unknown): v is Promise<unknown> {
  return v != null && typeof (v as { then?: unknown }).then === "function";
}

/** Resolve to the absolute, forward-slash form the native layer expects — which is
 *  {@link toComparablePath}, so a caller can key its own maps the same way. */
function toAbsPosix(p: string): string {
  return toComparablePath(resolve(p));
}

/** A path given in place of the options would silently stand for the working directory, or for nothing to watch. */
function refusePath(options: object | undefined, key: string): void {
  if (typeof options === "string") {
    throw new TypeError(`expected options, got a string: give a path as { ${key}: path }`);
  }
}

/** `options.root`, else the working directory. */
export function rootOf(options: { readonly root?: string | undefined } | undefined): string {
  refusePath(options, "root");
  return toAbsPosix(options?.root ?? ".");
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

/** `pattern` with its first `{a,b}` group (a comma at its top level, `\\` escaping) expanded, recursively. */
function expandBraces(pattern: string, out: string[]): void {
  let depth = 0;
  let open = -1;
  let comma = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      i++;
    } else if (c === "{") {
      if (depth++ === 0) {
        open = i;
        comma = false;
      }
    } else if (c === "," && depth === 1) {
      comma = true;
    } else if (c === "}" && depth > 0 && --depth === 0) {
      if (comma) {
        const head = pattern.slice(0, open);
        const tail = pattern.slice(i + 1);
        let from = open + 1;
        let inner = 0;
        for (let k = from; k <= i; k++) {
          const d = pattern[k];
          if (d === "\\") {
            k++;
          } else if (d === "{") {
            inner++;
          } else if (d === "}" && inner > 0) {
            inner--;
          } else if ((d === "," && inner === 0) || k === i) {
            expandBraces(head + pattern.slice(from, k) + tail, out);
            from = k + 1;
          }
        }
        return;
      }
    }
  }
  out.push(pattern);
}

/** Glob characters: a relative `ignore` string holding one is a glob, as @parcel/watcher decides. */
const GLOB_RE = /[*?[\]{}]/;

/** `text` with trailing spaces escaped: a gitignore line drops unescaped ones. */
function keepTrailingSpaces(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === " ") {
    --end;
  }
  if (end === text.length) {
    return text;
  }
  let slashes = 0;
  while (end - slashes > 0 && text[end - slashes - 1] === "\\") {
    ++slashes;
  }
  // An odd run of backslashes escapes the first space already.
  const from = slashes % 2 === 1 ? end + 1 : end;
  return text.slice(0, from) + "\\ ".repeat(text.length - from);
}

/**
 * The native ignore set: absolute `ignore` paths; final, anchored at each tree root, the relative ones (globs
 * brace-expanded, paths normalized) with `.git`, and `depth` from the innermost root; `ignoreRules`; git's files;
 * `node_modules` outside every work tree. Only the absolute paths reach a listed file.
 */
function nativeIgnore(options: GitIgnoreOptions | undefined): WatchNativeIgnore {
  const ignore = options?.ignore;
  const depth = options?.depth;
  const paths: string[] = [];
  const final: string[] = [];
  if (ignore) {
    for (const rule of ignore) {
      // A glob's `\` escapes on every OS, as micromatch reads @parcel/watcher's globs: on Windows a leading one
      // before a glob character too, which `isAbsolute` would take for the drive's root.
      const escapedFirst = isWindows && rule.charCodeAt(0) === 0x5c /* '\\' */ && GLOB_RE.test(rule.charAt(1));
      if (!escapedFirst && isAbsolute(rule)) {
        paths.push(toAbsPosix(rule));
        continue;
      }
      if (GLOB_RE.test(rule)) {
        expandBraces(`/${keepTrailingSpaces(posix.normalize(rule))}`, final);
        continue;
      }
      const slashed = isWindows ? rule.replaceAll("\\", "/") : rule;
      const rel = posix.normalize(slashed).replace(/\/+$/, "");
      if (rel === ".." || rel.startsWith("../")) {
        continue; // outside the root: nothing under it
      }
      final.push(rel === "." || rel === "" ? "/**" : `/${keepTrailingSpaces(rel.replace(/[*?[\\]/g, "\\$&"))}`);
    }
  }
  final.push(".git");
  return {
    paths,
    final,
    depth: depth !== undefined && depth >= 0 ? Math.floor(depth) : -1,
    rules: options?.ignoreRules ?? [],
    defaults: ["node_modules"],
    gitignore: (options?.gitignore ?? true) ? gitEnv(options?.env ?? process.env) : null,
  };
}

/** What git finds its config by in env: HOME (on Windows else USERPROFILE), XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL,
 *  GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM, GIT_ATTR_NOSYSTEM, PATH and DEVELOPER_DIR for the git it runs; and what
 *  bounds its search for the work tree: GIT_DISCOVERY_ACROSS_FILESYSTEM, GIT_CEILING_DIRECTORIES. */
export function gitEnv(env: Readonly<Record<string, string | undefined>>): WatchNativeGitEnv {
  return {
    home: env.HOME || (isWindows ? env.USERPROFILE : undefined) || "",
    xdgConfigHome: env.XDG_CONFIG_HOME ?? "",
    configGlobal: env.GIT_CONFIG_GLOBAL ?? null,
    configSystem: env.GIT_CONFIG_SYSTEM ?? null,
    noSystem: env.GIT_CONFIG_NOSYSTEM ?? "",
    attrNoSystem: env.GIT_ATTR_NOSYSTEM ?? "",
    acrossFilesystem: env.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? "",
    path: env.PATH ?? "",
    developerDir: env.DEVELOPER_DIR ?? "",
    ceilings: env.GIT_CEILING_DIRECTORIES ?? "",
  };
}

/** Materialize the per-event objects from a columnar batch (lazy — only on `.events` access). */
function buildWatchEvents(
  paths: readonly string[],
  types: Uint8Array,
  dirs: Uint8Array,
  sizes: Float64Array | undefined,
  mtimes: Float64Array | undefined,
): readonly WatchEvent[] {
  const n = paths.length;
  const events: WatchEvent[] = new Array(n);
  if (sizes === undefined || mtimes === undefined) {
    for (let i = 0; i < n; ++i) {
      events[i] = { path: paths[i], type: TYPE_BY_CODE[types[i]], isDir: dirs[i] !== 0 };
    }
    return events;
  }
  for (let i = 0; i < n; ++i) {
    const size = sizes[i];
    const stated = !Number.isNaN(size); // NaN: an event without stats
    events[i] = {
      path: paths[i],
      type: TYPE_BY_CODE[types[i]],
      isDir: dirs[i] !== 0,
      size: stated ? size : undefined,
      mtimeMs: stated ? mtimes[i] : undefined,
    };
  }
  return events;
}

/** Wrap columnar batch data with a lazy `events` getter so a paths-only consumer
 *  never pays to build the `WatchEvent[]`. */
function makeWatchBatch(
  paths: string[],
  types: Uint8Array,
  dirs: Uint8Array,
  sizes: Float64Array | undefined,
  mtimes: Float64Array | undefined,
): WatchBatch {
  let events: readonly WatchEvent[] | undefined;
  return {
    paths,
    overflow: false,
    get events(): readonly WatchEvent[] {
      return (events ??= buildWatchEvents(paths, types, dirs, sizes, mtimes));
    },
  };
}

/** Apply `filter` + path de-normalization to a native columnar batch. */
function postProcessBatch(
  native: WatchNativeBatch,
  filter: WatchFilter | undefined,
  normalizePaths: boolean,
): WatchBatch | null {
  let { paths, types, dirs, sizes, mtimes } = native;
  const n = paths.length;
  if (filter && n !== 0) {
    const keptPaths: string[] = [];
    const keptTypes: number[] = [];
    const keptDirs: number[] = [];
    const stated = sizes !== undefined && mtimes !== undefined;
    const keptSizes: number[] | undefined = stated ? [] : undefined; // alwaysStat only
    const keptMtimes: number[] | undefined = stated ? [] : undefined;
    for (let i = 0; i < n; i++) {
      const path = paths[i];
      const isDir = dirs[i] !== 0;
      if (types[i] === TYPE_CODE_GIT || filter(path, isDir)) {
        keptPaths.push(path);
        keptTypes.push(types[i]);
        keptDirs.push(dirs[i]);
        if (keptSizes !== undefined && keptMtimes !== undefined && sizes !== undefined && mtimes !== undefined) {
          keptSizes.push(sizes[i]);
          keptMtimes.push(mtimes[i]);
        }
      }
    }
    if (keptPaths.length !== n) {
      paths = keptPaths;
      types = Uint8Array.from(keptTypes);
      dirs = Uint8Array.from(keptDirs);
      if (keptSizes !== undefined && keptMtimes !== undefined) {
        sizes = Float64Array.from(keptSizes);
        mtimes = Float64Array.from(keptMtimes);
      }
    }
  }
  if (paths.length === 0) {
    return null;
  }
  if (!normalizePaths && isWindows) {
    paths = paths.map(fromPosix);
  }
  return makeWatchBatch(paths, types, dirs, sizes, mtimes);
}

/**
 * Set the history cap of the watchers' {@link Watcher.changesSince} to `maxEvents`; returns the restore.
 * @internal Tests: the cap's eviction without 100 000 events.
 */
export function setWatcherHistoryCap(maxEvents: number): () => void {
  const before = historyMaxEvents;
  historyMaxEvents = maxEvents;
  return () => {
    historyMaxEvents = before;
  };
}

/** Set by Watcher's static block, which alone reads its handle. */
let pendingOf: (w: Watcher, inboxed: boolean) => string[];
let startDoneOf: (w: Watcher) => boolean;

/**
 * The paths `w` holds undelivered now: a paused, debouncing or busy-listener watcher's, in the native spelling
 * (forward slashes, absolute). Tests wait on it for "the change reached the watcher and is held".
 * @internal Not exported from the package.
 */
export function watcherPendingPaths(w: Watcher): string[] {
  return pendingOf(w, false);
}

/**
 * The paths of the events an off-loop backend (poll, FSEvents, Windows) handed `w` that the loop thread has not taken
 * in yet: they stay there while JavaScript runs. Tests hold an event there across a target change with it.
 * @internal Not exported from the package.
 */
export function watcherInboxedPaths(w: Watcher): string[] {
  return pendingOf(w, true);
}

/**
 * Whether `w`'s start task has ended on its pool thread, its end not yet taken in by the loop thread: tests make a
 * target change "while starting" after the task read its targets.
 * @internal Not exported from the package.
 */
export function watcherStartTaskDone(w: Watcher): boolean {
  return startDoneOf(w);
}

/**
 * A live filesystem watcher. Create via `new Watcher(options)`, then `start()`.
 * Release with `close()` (or the `Symbol.dispose`/`Symbol.asyncDispose` methods,
 * usable via `using`/`await using` when transpiled or on a Node that supports the
 * syntax — the methods themselves work on Node 22).
 */
export class Watcher {
  static {
    pendingOf = (w, inboxed) => binding.watchPending(w.#handle, inboxed);
    startDoneOf = (w) => binding.watchStartTaskDone(w.#handle);
  }

  #handle = -1;
  #closing: Promise<void> | null = null; // close()'s promise: set once closed
  #started = false;

  #roots: string[]; // the trees, watched by the rules
  #members: Set<string>; // the files, watched whatever the rules say
  #ignore: WatchNativeIgnoreHandle; // the rules, git's files as read: shared with the core once started
  #filter: WatchFilter | undefined;
  /** The first throw of `filter` in the batch being filtered, emitted once the batch is. */
  #filterError: { err: unknown } | undefined;

  #followSymlinks: boolean;
  #directories: boolean;
  #normalizePaths: boolean;
  #pollIntervalMs: number;
  #debounceMs: number;
  #maxDebounceMs: number;
  #leading: boolean;
  #alwaysStat: boolean;
  #since: number | undefined;
  #snapshot: string | Uint8Array | undefined;
  #snapshotKey: string; // every option shaping which entries the baseline holds: a snapshot must match it
  #waitForGit: boolean;
  #gitState: boolean;
  #gitTracked: boolean;
  #ref: boolean;
  #maxQueue: number;
  #backend: WatchBackendName;
  #signal?: AbortSignal | undefined;

  #changeListeners = new Set<WatchChangeListener>();
  #errorListeners = new Set<WatchErrorListener>();
  #onAbort?: (() => void) | undefined;
  #closeWaiters = new Set<() => void>(); // woken by close() to release `once()` / async iteration

  #pauseDepth = 0; // re-entrant: every pause() must be matched by a resume() (or resume(true))
  #inFlight: Promise<void> | null = null; // an async onChange's settling: the core holds what follows until it ends
  #clockId: string | undefined; // set by the first clock read: from then on every delivered batch is kept
  #clockSeq = 0; // the count of batches delivered since the first clock read
  #history: (WatchBatch | undefined)[] = []; // the batches kept, oldest first from #historyHead
  #historyHead = 0;
  #historyEvents = 0; // the events the kept batches hold

  public constructor(options: WatchOptions = {}) {
    refusePath(options, "paths");
    this.#backend = resolveBackend(options.backend);
    this.#roots = toList(options.paths);
    this.#members = new Set(toList(options.files));

    const ignoreSpec = nativeIgnore(options);
    this.#ignore = ignoreCreate(ignoreSpec);
    const filter = options.filter;
    // A throw keeps its own event (no change is lost) and goes to the error listeners once per batch.
    this.#filter =
      filter &&
      ((path, isDir) => {
        try {
          return filter(path, isDir);
        } catch (err) {
          this.#filterError ??= { err };
          return true;
        }
      });

    this.#followSymlinks = options.followSymlinks ?? false;
    this.#directories = options.directories ?? false;
    this.#gitTracked = options.gitTracked ?? false;
    this.#snapshotKey = JSON.stringify([ignoreSpec, this.#followSymlinks, this.#directories, this.#gitTracked]);
    this.#normalizePaths = options.normalizePaths ?? true;
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.#maxDebounceMs = options.maxDebounceMs ?? DEFAULT_MAX_DEBOUNCE_MS;
    this.#leading = options.leading ?? false;
    this.#alwaysStat = options.alwaysStat ?? false;
    this.#since = options.since;
    const snapshot = options.snapshot;
    if (snapshot !== undefined && options.since !== undefined) {
      throw new TypeError("Watcher: since and snapshot cannot be given together");
    }
    this.#snapshot = typeof snapshot === "string" ? resolve(snapshot) : snapshot;
    this.#waitForGit = options.waitForGit ?? false;
    this.#gitState = options.gitState ?? false;
    this.#ref = options.ref ?? false;
    this.#maxQueue = options.maxQueue && options.maxQueue > 0 ? options.maxQueue : DEFAULT_MAX_QUEUE;
    this.#signal = options.signal;

    if (options.onChange) {
      this.#changeListeners.add(options.onChange);
    }
    if (options.onError) {
      this.#errorListeners.add(options.onError);
    }
  }

  /**
   * Start watching. Returns at once: the baseline (what is in each root, or each
   * member) is taken and the OS subscribed on a native thread, never blocking
   * JavaScript. A change made before the baseline reads its path is part of it, not
   * an event (unless {@link WatchOptions.since} reports it);
   * `await w.start().flush()` resolves once the baseline is taken, and
   * every change after that is reported. Target changes and `close()` made before
   * then apply once it is taken (`close()` stops delivery at once).
   * Idempotent; returns `this` for chaining.
   * @throws Error if the watcher is already closed or its signal is aborted.
   */
  public start(): this {
    if (this.#closing !== null) {
      throw new Error("Watcher is closed");
    }
    if (this.#started) {
      return this;
    }
    if (this.#signal?.aborted) {
      this.#closing = Promise.resolve();
      throw new Error("Watch aborted");
    }

    const config: WatchNativeConfig = {
      roots: this.#roots,
      files: this.#nativeFiles(),
      ignore: this.#ignore,
      followSymlinks: this.#followSymlinks,
      directories: this.#directories,
      pollIntervalMs: this.#pollIntervalMs,
      debounceMs: this.#debounceMs,
      maxDebounceMs: this.#maxDebounceMs,
      leading: this.#leading,
      alwaysStat: this.#alwaysStat,
      ref: this.#ref,
      backend: this.#backend,
      waitForGit: this.#waitForGit,
      gitState: this.#gitState,
      gitTracked: this.#gitTracked,
      since: this.#since,
      snapshot: this.#snapshot,
      snapshotKey: this.#snapshotKey,
    };
    this.#handle = watchStart(config, this.#onNativeChange, this.#onNativeError);
    this.#snapshot = undefined; // copied or read by the native start: not held for the watcher's life
    this.#started = true;
    if (this.#pauseDepth !== 0) {
      this.#pushHold(); // paused before start
    }

    if (this.#signal) {
      this.#onAbort = () => this.close();
      this.#signal.addEventListener("abort", this.#onAbort, { once: true });
    }
    return this;
  }

  /**
   * Stop watching and release all resources. The watcher stops delivering at once; the
   * promise resolves once its OS handles are freed (with `"fsevents"`, its barrier folder
   * removed), on the native loop shortly after, or, closed while {@link start}'s baseline
   * is being taken, once its walk ends. Idempotent: each call returns the same promise,
   * which never rejects.
   */
  public close(): Promise<void> {
    const closing = this.#closing;
    if (closing !== null) {
      return closing;
    }
    if (this.#signal && this.#onAbort) {
      this.#signal.removeEventListener("abort", this.#onAbort);
      this.#onAbort = undefined;
    }
    let closed: Promise<void>;
    if (this.#handle >= 0) {
      this.#backend = watchBackend(this.#handle) ?? this.#backend; // a limit may have swapped it to "poll"
      closed = watchClose(this.#handle);
      this.#handle = -1;
    } else {
      closed = Promise.resolve();
    }
    this.#closing = closed;
    for (const wake of this.#closeWaiters) {
      wake();
    }
    this.#closeWaiters.clear();
    return closed;
  }

  // --- Dynamic watched-set / roots ---

  /**
   * Replace {@link WatchOptions.paths} in place. Like every target change (`add`, `remove`, `setFiles`,
   * `addFiles`, `removeFiles`), it acts per path as `start()` and `close()` would: a path watched before and after
   * the call (as a tree's file or a listed one) is watched as if no call happened; an added one is baselined
   * silently, reporting every change from the call on; a removed one reports no change made after the call (one
   * made just before it may still arrive, once). A file the call makes ignored is reported deleted, one it makes no
   * longer ignored created. Synchronous: the baseline is taken before it returns, so it first waits out a rescan
   * the backend is running (after an OS event overflow, a renamed folder); `close()` does not.
   */
  public setPaths(paths: string | readonly string[]): this {
    this.#roots = toList(paths);
    return this.#pushTargets();
  }

  /** Add to {@link WatchOptions.paths}, as {@link setPaths} describes. */
  public add(paths: string | readonly string[]): this {
    const set = new Set(this.#roots);
    for (const p of toList(paths)) {
      set.add(p);
    }
    this.#roots = [...set];
    return this.#pushTargets();
  }

  /** Remove from {@link WatchOptions.paths}, as {@link setPaths} describes. */
  public remove(paths: string | readonly string[]): this {
    const drop = new Set(toList(paths));
    this.#roots = this.#roots.filter((t) => !drop.has(t));
    return this.#pushTargets();
  }

  /** Replace {@link WatchOptions.files} in place, as {@link setPaths} describes. */
  public setFiles(files: string | readonly string[]): this {
    this.#members = new Set(toList(files));
    return this.#pushTargets();
  }

  /** Add to {@link WatchOptions.files}, as {@link setPaths} describes. */
  public addFiles(files: string | readonly string[]): this {
    for (const f of toList(files)) {
      this.#members.add(f);
    }
    return this.#pushTargets();
  }

  /** Remove from {@link WatchOptions.files}, as {@link setPaths} describes. */
  public removeFiles(files: string | readonly string[]): this {
    for (const f of toList(files)) {
      this.#members.delete(f);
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
      if (this.#closing !== null) {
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
        if (this.#closing !== null) {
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
   * collected + coalesced; {@link resume} delivers what came due meanwhile as one
   * batch, inside the call, with any change still inside its debounce (with nothing
   * due, those follow when it expires); {@link flush} delivers through a pause. Handy for muting a build tool's own
   * output writes. A target change while paused drops what it stops watching.
   *
   * Re-entrant: nested `pause()` calls stack — each needs a matching `resume()`.
   */
  public pause(): this {
    if (++this.#pauseDepth === 1) {
      this.#pushHold();
    }
    return this;
  }

  /**
   * Undo one {@link pause}. Delivery resumes only when the last outstanding pause is
   * lifted: what came due meanwhile is delivered as one coalesced batch inside this
   * call, unless an async listener is still running (then when it settles). Pass
   * `force: true` to drop all outstanding pauses at once.
   */
  public resume(force = false): this {
    if (this.#pauseDepth === 0) {
      return this;
    }
    this.#pauseDepth = force ? 0 : this.#pauseDepth - 1;
    if (this.#pauseDepth === 0) {
      this.#pushHold();
    }
    return this;
  }

  /**
   * A clock naming every change delivered so far, to pass to {@link changesSince} later. Read inside a change
   * listener, it names the batch being delivered too. The first read (or {@link changesSince} call) starts keeping the
   * changes delivered (the last 100 000 events), so a clock is cheap to take and a watcher never asked keeps nothing.
   * To name every change on disk now, `await flush()` first.
   */
  public get clock(): string {
    const id = (this.#clockId ??= `${CLOCK_PREFIX}${(++clockIds).toString(36)}`);
    return `${id}:${this.#clockSeq}`;
  }

  /**
   * The changes delivered after `clock` (one {@link clock} read earlier from this watcher), merged per path, and the
   * clock to pass next: see {@link WatchChanges}. Answers from what was delivered, so `await flush()` first for every
   * change on disk. `fresh` is true, with no events, for a clock it cannot answer (another watcher's, not a clock,
   * or older than the last 100 000 events kept): rescan then. Answers after {@link close} too.
   */
  public changesSince(clock: string): WatchChanges {
    const now = this.clock;
    const colon = clock.lastIndexOf(":");
    const seqText = clock.slice(colon + 1);
    const seq = Number(seqText);
    const kept = this.#history.length - this.#historyHead;
    const oldest = this.#clockSeq - kept; // the earliest clock the kept batches answer
    if (clock.slice(0, colon) !== this.#clockId || String(seq) !== seqText || seq < oldest || seq > this.#clockSeq) {
      return { clock: now, fresh: true, events: [] };
    }
    // Each path's first and last event after the clock, keyed by kind too: a kind change is two paths' worth, a git
    // move a third.
    const changed = new Map<string, { first: WatchEvent; last: WatchEvent }>();
    const history = this.#history;
    for (let i = this.#historyHead + (seq - oldest); i < history.length; ++i) {
      for (const event of (history[i] as WatchBatch).events) {
        const type = event.type;
        const key = type === "git" ? `${event.path}\0git` : event.isDir ? `${event.path}\0` : event.path;
        const seen = changed.get(key);
        if (seen === undefined) {
          changed.set(key, { first: event, last: event });
        } else {
          seen.last = event;
        }
      }
    }
    const events: WatchEvent[] = [];
    for (const { first, last } of changed.values()) {
      const before = first.type !== "create";
      if (last.type === "git") {
        events.push(last);
      } else if (last.type === "delete") {
        if (before) {
          events.push(last);
        }
      } else if (!before) {
        events.push(last.type === "create" ? last : { ...last, type: "create" });
      } else if (!last.isDir) {
        events.push(last.type === "update" ? last : { ...last, type: "update" });
      }
    }
    return { clock: now, fresh: false, events };
  }

  /** True while delivery is suspended by one or more {@link pause} calls. */
  public get paused(): boolean {
    return this.#pauseDepth > 0;
  }

  /**
   * Every path the watcher watches: each file under {@link WatchOptions.paths} the rules keep and each
   * {@link WatchOptions.files} member that exists, and with `directories`, each folder under the roots and the roots
   * themselves. Read from the watcher's state, no file system read, once every change made before the call has been
   * delivered (as {@link flush}), so it agrees with the events received; in no set order, before `filter`.
   * Rejects before {@link start} and after {@link close}.
   */
  public async getWatched(): Promise<string[]> {
    const started = this.#started;
    if (!started || this.#closing !== null) {
      throw new Error(started ? "Watcher is closed" : "Watcher is not started");
    }
    const paths = await watchSnapshot(this.#handle, true);
    return !this.#normalizePaths && isWindows ? paths.map(fromPosix) : paths;
  }

  /**
   * Write what the watcher knows of the files it watches, to restore from in a later watcher's
   * {@link WatchOptions.snapshot} (on this machine: inodes are compared). Written from the watcher's state, no file
   * system read, once every change made before the call has been delivered (as {@link flush}): a restore reports
   * each change made after it, once (a change made while the call runs, at least once). With `path`, the snapshot is
   * written there; without, its bytes are returned. Rejects before {@link start} and after {@link close}.
   */
  public writeSnapshot(): Promise<Buffer>;
  public writeSnapshot(path: string): Promise<void>;
  public async writeSnapshot(path?: string): Promise<Buffer | void> {
    const started = this.#started;
    if (!started || this.#closing !== null) {
      throw new Error(started ? "Watcher is closed" : "Watcher is not started");
    }
    const bytes = await watchSnapshot(this.#handle, false);
    if (path === undefined) {
      return bytes;
    }
    await writeFile(path, bytes);
  }

  /**
   * Resolve once every change made on disk before the call has reached the change
   * listeners, without waiting for the debounce: the OS is asked for every event up
   * to now, and what it reports is delivered at once, as one batch. A change the
   * watcher holds back is delivered too: one buffered by {@link pause} (the pause
   * stays), or one queued behind an async `onChange`, whose promise is awaited.
   * Changes made after the call may ride along in the same batch; none is waited for.
   * Called while {@link start}'s baseline is being taken, it resolves once the baseline
   * exists too: from then on every change is reported.
   *
   * Resolves at once before {@link start} and after {@link close}; closing while it
   * waits resolves it. Never rejects: a listener's throw goes to `onError`.
   * The async iterator and {@link once} count as reached once the batch is queued
   * for them. An async `onChange` that awaits `flush()` waits on itself: it never
   * resolves. The wait has no timeout: under heavy OS load events can take seconds;
   * race it with your own timer if you need a bound. With the `"poll"` backend, and
   * `"fsevents"` with a root on another volume than the temp folder or no private temp
   * directory, each call rescans the roots (poll re-stats each listed file rather than its
   * folder). With `"windows"`, a write to a file still held open (by any program, this
   * one too) is reported once it is closed, and not waited for before.
   */
  public async flush(): Promise<void> {
    await watchFlush(this.#handle); // not started or closed: an unknown handle, resolved at once
    // Every change before the call is now delivered: the core waited out a busy listener and
    // delivered through a pause. An async listener may still be settling on that batch.
    const inFlight = this.#inFlight;
    if (inFlight !== null && this.#closing === null) {
      await new Promise<void>((resolve) => {
        this.#closeWaiters.add(resolve);
        void inFlight.then(() => {
          this.#closeWaiters.delete(resolve);
          resolve();
        });
      });
    }
  }

  // --- State (read-only) ---

  /** Armed and receiving events. */
  public get watching(): boolean {
    return this.#started && this.#closing === null;
  }

  /** True once closed. */
  public get closed(): boolean {
    return this.#closing !== null;
  }

  /** The current {@link WatchOptions.paths}, a copy (`[]` when none). */
  public get paths(): readonly string[] {
    return this.#roots.slice();
  }

  /** The current {@link WatchOptions.files}, a copy (`[]` when none). */
  public get files(): readonly string[] {
    return Array.from(this.#members);
  }

  /** The backend in use: {@link WatchOptions.backend} as resolved on this OS (`"default"` and a name
   *  this OS cannot run both resolve to the platform's own) unless `FAST_FS_HASH_WATCH_BACKEND` names
   *  `"default"` or a backend this OS runs (that one then), or `"poll"` once
   *  the watcher swapped to polling the whole tree: at the OS watch or descriptor limit
   *  (`ELIMIT`), or when the backend's own subscription cannot be created or read (at start
   *  too). A watch that fails on one folder (`EBACKEND`, such as a permission error) keeps the
   *  backend named here; the failure goes to `onError`. */
  public get backend(): WatchBackendName {
    return this.#handle >= 0 ? (watchBackend(this.#handle) ?? this.#backend) : this.#backend;
  }

  /**
   * Whether the watcher's ignore rules leave out `path` (relative: against the working directory): `ignore`,
   * `ignoreRules`, the defaults and git's files as the watcher read them (each as the watcher or a query first needs
   * it, and again once the watcher sees it change), judged under its roots as its events are.
   * A root or a `files` member (with `gitTracked`, once `start()`'s read has ended, as `flush()` waits for, a tracked
   * file the watcher watches too) is left out only by an absolute `ignore` path, as is a path outside every root
   * (no rule has a folder to start from there); `filter` is not consulted. Answers before `start()` and after
   * `close()` too.
   * @param isDir the path's kind; omitted, it is read from disk only when a folder-only rule decides (with
   *   `followSymlinks`, a link's target's kind; a missing path is taken as a file).
   */
  public isIgnored(path: string, isDir?: boolean): boolean {
    const abs = toAbsPosix(path);
    const listed =
      this.#members.has(abs) || (this.#gitTracked && this.#handle >= 0 && watchIsListed(this.#handle, abs));
    const roots = listed ? NO_ROOTS : this.#roots; // a listed file: only absolute paths reach it
    return ignoreTest(this.#ignore, abs, roots, isDir, this.#followSymlinks);
  }

  // --- Disposal ---

  /** Teardown; enables `await using`: `close()`, resolving once its OS handles are freed. */
  public [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /** Teardown; enables `using`: `close()`, not waiting for its OS handles to be freed. */
  public [Symbol.dispose](): void {
    void this.close();
  }

  // --- Internals ---

  /** The files as the core takes them: null when none. */
  #nativeFiles(): string[] | null {
    return this.#members.size !== 0 ? Array.from(this.#members) : null;
  }

  /** Tell the core what holds delivery: a pause, or an async listener still settling. */
  #pushHold(): void {
    if (this.#handle >= 0) {
      watchSetHold(this.#handle, this.#pauseDepth !== 0, this.#inFlight !== null);
    }
  }

  #pushTargets(): this {
    if (this.#handle >= 0) {
      watchSetTargets(this.#handle, this.#roots, this.#nativeFiles());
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
    const batch = postProcessBatch(native, this.#filter, this.#normalizePaths);
    const filterError = this.#filterError;
    if (filterError !== undefined) {
      this.#filterError = undefined;
      this.#emitError(filterError.err);
    }
    if (!batch) {
      return;
    }
    // The core holds delivery while paused or while an async onChange settles (#pushHold), so a
    // batch reaching here is due now; async listeners never overlap.
    this.#deliver(batch);
  };

  /**
   * Deliver a batch to every change listener. Sync listeners run inline;
   * listeners returning a promise are awaited (serialized) — until they all
   * settle, the core holds and coalesces further changes. Any throw/rejection is
   * routed to the error listeners.
   */
  #deliver(batch: WatchBatch): void {
    if (this.#closing !== null) {
      return; // never deliver after close (e.g. a buffered flush that settles late)
    }
    if (this.#clockId !== undefined) {
      this.#keep(batch); // before the listeners: a clock read in one names this batch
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
    this.#inFlight = Promise.allSettled(pending).then((results) => {
      this.#inFlight = null;
      if (this.#closing !== null) {
        return; // closed while an async onChange was settling: don't route errors post-close
      }
      for (const r of results) {
        if (r.status === "rejected") {
          this.#emitError(r.reason);
        }
      }
      this.#pushHold(); // what the core held meanwhile and is due is delivered inside this call
    });
    this.#pushHold();
  }

  /** Keep `batch` for {@link changesSince}, dropping the oldest batches past the cap. A kept batch holds its events
   *  once changesSince has read them: the cap bounds both. */
  #keep(batch: WatchBatch): void {
    const history = this.#history;
    history.push(batch);
    ++this.#clockSeq;
    let events = this.#historyEvents + batch.paths.length;
    let head = this.#historyHead;
    while (events > historyMaxEvents && head < history.length) {
      events -= (history[head] as WatchBatch).paths.length;
      history[head++] = undefined;
    }
    if (head * 2 > history.length) {
      history.splice(0, head); // reclaim the dropped prefix: it moves fewer batches than were dropped since the last
      head = 0;
    }
    this.#historyHead = head;
    this.#historyEvents = events;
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
 * ergonomic entry point. Returns the watcher at once, its baseline still being
 * taken: `await watch(options).flush()` waits for it.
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
  /** Paths and globs not to scan, as {@link WatchOptions.ignore} reads them. */
  ignore?: readonly string[];
  /** gitignore lines relative to `root`, as {@link WatchOptions.ignoreRules} reads them; `.git` and, where git's
   *  rules do not apply, `node_modules` are skipped as there. */
  ignoreRules?: readonly string[];
  /** Read git's ignore files, as {@link WatchOptions.gitignore} does. Default true. */
  gitignore?: boolean | undefined;
  /** The environment git's config is found by, as {@link WatchOptions.env} reads it. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Levels of folders below `root` to scan, as {@link WatchOptions.depth} reads it. Default no limit. */
  depth?: number | undefined;
  /** For {@link getWatchEventsSince}: an event is returned only when this returns true, as
   *  {@link WatchOptions.filter}. */
  filter?: WatchFilter | undefined;
  /** Follow symlinks, to folders and files, as {@link WatchOptions.followSymlinks} does: a file several paths reach
   *  is listed under each; a link back to a folder on its own path is not followed. Default false. */
  followSymlinks?: boolean;
  /** For {@link getWatchEventsSince}: emit forward-slash paths. Default true. */
  normalizePaths?: boolean;
  /** For {@link getWatchEventsSince}: give each file `create` and `update` its `size` and `mtimeMs`, from the scan's
   *  own stat, as {@link WatchOptions.alwaysStat} does. Default false. */
  alwaysStat?: boolean;
}

/**
 * Scan `root` and write a snapshot of its file tree (path + stat metadata) to
 * `snapshotPath`. Pair with {@link getWatchEventsSince} to detect changes that
 * happened while nothing was watching. Resolves to `snapshotPath`.
 */
export function writeWatchSnapshot(
  root: string,
  snapshotPath: string,
  options?: WatchSnapshotOptions,
): Promise<string> {
  return watchWriteSnapshot(
    toAbsPosix(root),
    resolve(snapshotPath),
    ignoreCreate(nativeIgnore(options)),
    options?.followSymlinks ?? false,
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
  options?: WatchSnapshotOptions,
): Promise<WatchBatch> {
  const native = await watchEventsSince(
    toAbsPosix(root),
    resolve(snapshotPath),
    ignoreCreate(nativeIgnore(options)),
    options?.followSymlinks ?? false,
    options?.alwaysStat ?? false,
  );
  // postProcessBatch returns null when nothing survived the filter: an empty result.
  // Each no-change result its own, as each other one: a consumer's change to one never reaches the next.
  return (
    postProcessBatch(native, options?.filter, options?.normalizePaths ?? true) ??
    makeWatchBatch([], EMPTY_U8, EMPTY_U8, undefined, undefined)
  );
}

/**
 * Queries what a tree watcher on `root` ignores, without watching: the same rules and git files, each git file read
 * once, as a query first needs it, and kept until {@link GitIgnore.clear}. Where `GIT_CEILING_DIRECTORIES` in
 * `options.env` keeps git started in `root` from the work tree above it, that one's rules do not apply (a watcher does
 * not follow the variable). A `core.excludesFile` that starts with `~user/` or `%(prefix)/`, a path only git resolves,
 * gives no rules, as in a watcher.
 *
 * @example
 * ```ts
 * const rules = new GitIgnore({ root: "/repo" });
 * rules.isIgnored("/repo/dist/app.js"); // true when a .gitignore lists dist/
 * ```
 */
export class GitIgnore {
  readonly #ignore: WatchNativeIgnoreHandle;
  readonly #roots: readonly string[];

  public constructor(options: GitIgnoreOptions = {}) {
    const root = rootOf(options);
    this.#roots = [root];
    this.#ignore = ignoreCreate(nativeIgnore(options), root);
  }

  /**
   * Whether the rules leave out `path` (relative: against the working directory), as {@link Watcher.isIgnored}
   * judges it for a watcher on `root`, but for `GIT_CEILING_DIRECTORIES` (see {@link GitIgnore}); a symlink is judged
   * as itself, as git does.
   * @param isDir the path's kind; omitted, it is read from disk only when a folder-only rule decides (a missing path
   *   is taken as a file).
   */
  public isIgnored(path: string, isDir?: boolean): boolean {
    return ignoreTest(this.#ignore, toAbsPosix(path), this.#roots, isDir, false);
  }

  /** Forget every git file read (`.gitignore` files, `info/exclude`, `core.excludesFile`, git's config) and the folder
   *  `GIT_CEILING_DIRECTORIES` leads to: each is read again as a query next needs it. Call it after any of them
   *  changes. */
  public clear(): void {
    ignoreClear(this.#ignore);
  }
}

/** GitFileStatus by the native status code. */
const GIT_STATUS_NAMES: readonly GitFileStatus[] = [
  "clean",
  "modified",
  "added",
  "deleted",
  "untracked",
  "unmerged",
  "unknown",
  "tracked",
  "ignored",
];

/** The native call's arguments. */
function gitStatusArgs(paths: readonly string[], options: GitStatusOptions | undefined): NativeGitStatusArgs {
  return [rootOf(options), paths.map(toAbsPosix), gitEnv(options?.env ?? process.env), options?.ignored ?? false];
}

/** Whether the ignored are asked for and env's own config, which is not read, may change them. */
function gitIgnoredUntold(options: GitStatusOptions | undefined): boolean {
  return (options?.ignored ?? false) && envConfigDecides(options?.env ?? process.env);
}

/** `untold`: an untracked file's answer is git's to give. */
function gitStatusNames(codes: Uint8Array, untold: boolean): GitFileStatus[] {
  const out = new Array<GitFileStatus>(codes.length);
  for (let i = 0; i < codes.length; ++i) {
    const name = GIT_STATUS_NAMES[codes[i]!]!;
    out[i] = untold && (name === "untracked" || name === "ignored") ? "unknown" : name;
  }
  return out;
}

/**
 * Each of `paths`' state against the git index of the work tree holding `options.root`, in the order given, read
 * without a git process: the index, git's config and the file's stat; its attributes only when git does not trust
 * that stat, its content only when the size does not tell. Reads them again at each call. Runs on the native thread
 * pool.
 *
 * With `options.ignored`, an untracked file git's ignore rules leave out answers `"ignored"`, the ignore files of the
 * folders above such files read too, each once.
 *
 * @example
 * ```ts
 * const [a, b] = await gitStatus(["/repo/src/a.ts", "/repo/src/b.ts"], { root: "/repo" });
 * if (a === "unknown") {
 *   // ask git: `git diff --name-only -- src/a.ts`
 * }
 * ```
 * @param paths Files to ask about (relative: against the working directory).
 * @returns One {@link GitFileStatus} per path.
 */
export async function gitStatus(paths: readonly string[], options?: GitStatusOptions): Promise<GitFileStatus[]> {
  const untold = gitIgnoredUntold(options);
  return gitStatusNames(await nativeGitStatus(...gitStatusArgs(paths, options)), untold);
}

/**
 * Synchronous variant of {@link gitStatus}: blocks the JS thread for the reads.
 * @param paths Files to ask about (relative: against the working directory).
 * @returns One {@link GitFileStatus} per path.
 */
export function gitStatusSync(paths: readonly string[], options?: GitStatusOptions): GitFileStatus[] {
  return gitStatusNames(nativeGitStatusSync(...gitStatusArgs(paths, options)), gitIgnoredUntold(options));
}

/**
 * The state of the git attribute `name` for each of `paths`, in the order given, as `git check-attr name` prints it,
 * read without a git process: `"set"`, `"unset"`, `"unspecified"` or the value the attributes files give it. Macros
 * (`binary`, a file's `[attr]` ones) are expanded. A path need not exist. Reads the files again at each call. Runs on
 * the native thread pool.
 *
 * `null` where only git can tell: a path outside the work tree holding `options.root` (its top folder too), an
 * attribute git computes (`builtin_…`), a `.gitattributes` that is in the index and not on disk, a folder a sparse
 * index collapses, an index that cannot be read, `attr.tree`, a `core.attributesFile` starting with `~user/` or
 * `%(prefix)/`, or an environment that sets `GIT_ATTR_SOURCE`, `GIT_CONFIG_PARAMETERS`, or an `attr`, `core`,
 * `extensions` or `include` key by `GIT_CONFIG_COUNT`. On Windows also where no line nearer than the system attributes
 * file decides, unless `GIT_ATTR_NOSYSTEM` is set: that file is not looked for there.
 *
 * @example
 * ```ts
 * const [a, b] = await gitAttribute(["/repo/logo.png", "/repo/src/b.ts"], "diff", { root: "/repo" });
 * if (a === "unset") {
 *   // `*.png binary` or `*.png -diff`: git diff shows no text for it
 * }
 * ```
 * @param paths Files to ask about (relative: against the working directory).
 * @param name The attribute: letters, digits, `-`, `.` and `_`, not starting with `-`.
 * @returns One state per path.
 * @throws TypeError when `name` is not an attribute name, or a path is given in place of the options.
 */
export async function gitAttribute(
  paths: readonly string[],
  name: string,
  options?: GitTreeOptions,
): Promise<(string | null)[]> {
  const env = options?.env ?? process.env;
  const states = await nativeGitAttribute(rootOf(options), paths.map(toAbsPosix), name, gitEnv(env));
  return envAttributesDecide(env) ? states.map(() => null) : states;
}

/**
 * Synchronous variant of {@link gitAttribute}: blocks the JS thread for the reads.
 * @param paths Files to ask about (relative: against the working directory).
 * @param name The attribute: letters, digits, `-`, `.` and `_`, not starting with `-`.
 * @returns One state per path.
 * @throws TypeError when `name` is not an attribute name, or a path is given in place of the options.
 */
export function gitAttributeSync(paths: readonly string[], name: string, options?: GitTreeOptions): (string | null)[] {
  const env = options?.env ?? process.env;
  const states = nativeGitAttributeSync(rootOf(options), paths.map(toAbsPosix), name, gitEnv(env));
  return envAttributesDecide(env) ? states.map(() => null) : states;
}

/** A git boolean, but for a number with a unit or in another base; git fails on no boolean. */
const GIT_BOOLEAN = /^(?:|true|yes|on|false|no|off|0|[1-9]\d{0,8})$/i;

/** Whether env hands git config, that is not read, under a section `deciding` matches (by default those that can change
 *  which entries are untracked), or that git refuses. */
export function envConfigDecides(
  env: Readonly<Record<string, string | undefined>>,
  deciding = /^(?:core|extensions|include|includeif)\./i,
): boolean {
  const count = Number(env.GIT_CONFIG_COUNT || 0);
  if (
    env.GIT_CONFIG_PARAMETERS ||
    !GIT_BOOLEAN.test(env.GIT_CONFIG_NOSYSTEM ?? "") ||
    !Number.isInteger(count) ||
    count < 0
  ) {
    return true;
  }
  for (let i = 0; i < count; ++i) {
    const key = env[`GIT_CONFIG_KEY_${i}`];
    if (key === undefined || deciding.test(key)) {
      return true;
    }
  }
  return false;
}

/** Whether env can change which attributes a file has. */
function envAttributesDecide(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.GIT_ATTR_SOURCE !== undefined || envConfigDecides(env, /^(?:attr|core|extensions|include|includeif)\./i);
}

/** `options.folders`: a wrong type would silently stand for every folder. */
function foldersOf(
  options: { readonly folders?: readonly string[] | undefined } | undefined,
): readonly string[] | undefined {
  const folders = options?.folders;
  if (folders !== undefined && !Array.isArray(folders)) {
    throw new TypeError("expected folders to be an array of names");
  }
  return folders;
}

/** The native call's arguments; null when env's own config decides. */
function gitUntrackedArgs(options: GitUntrackedOptions | undefined): NativeGitUntrackedArgs | null {
  const root = rootOf(options);
  const folders = foldersOf(options);
  const env = options?.env ?? process.env;
  if (envConfigDecides(env)) {
    return null;
  }
  const indexFile = options?.indexFile;
  return [
    root,
    gitEnv(env),
    indexFile === undefined ? undefined : toAbsPosix(indexFile),
    options?.excludeStandard ?? true,
    options?.ignored ?? false,
    options?.directory ?? false,
    folders,
  ];
}

/**
 * The untracked entries of the work tree holding `options.root`, byte for byte as
 * `git ls-files -z --others --exclude-standard` prints them at its top, without a git process: names from the top in
 * byte order, each ended by a NUL, a nested repository (and, with `directory`, an untracked folder) ending in `/`.
 * Reads the index, the rules and the folders again at each call. Runs on the native thread pool.
 *
 * `null` where only git can tell:
 * - no work tree holds `root` (its real path; `GIT_CEILING_DIRECTORIES` bounds the search as git's), or it is bare, or
 *   `core.worktree` is empty or puts it elsewhere;
 * - the index cannot be read, is split or sparse, is of a version or holds an extension this does not know, marks a
 *   `.gitignore` skip-worktree, or under `core.ignoreCase` holds two names that differ only in case;
 * - `env` sets `GIT_CONFIG_PARAMETERS` (what `git -c` hands the commands it runs), or a `core.`, `extensions.` or
 *   `include` key by `GIT_CONFIG_COUNT`: that config is not read; or its `GIT_CONFIG_NOSYSTEM` is no boolean;
 * - `root` lies in the `.git` folder, in a bare repository or below a `.git` that is no valid git directory, or (but on
 *   Windows) on another file system than the top, unless `GIT_DISCOVERY_ACROSS_FILESYSTEM` is true;
 * - a config file cannot be read or parsed, or has an include only git can follow ({@link gitConfigEntries} names
 *   them), or `env` names a home or a config file by a relative path;
 * - the repository has a format or an extension this library does not read (a later git's, `compatObjectFormat`, a
 *   `refStorage` with a path);
 * - `core.ignoreCase` is no boolean, or `core.excludesFile` has no value, starts with `~user/`, with `~/` where `env`
 *   has no home or, with `excludeStandard`, with `%(prefix)/`;
 * - `ignored` without `excludeStandard`, which git refuses;
 * - a folder the walk enters cannot be read or, on Windows, is a junction, or a link there cannot be read;
 * - a name in `folders` is empty, absolute, holds `.` or `..`, is a symlink, lies in a submodule, or is spelled
 *   otherwise than on disk or in the index;
 * - a name in `folders` lies in a nested repository that is ignored or holds tracked files or, with `ignored` and
 *   `directory`, in an ignored folder: git may list that one whole.
 *
 * @example
 * ```ts
 * const list = await gitUntracked({ root: "/repo" });
 * if (list === null) {
 *   // ask git: `git ls-files -z --others --exclude-standard`
 * }
 * const names = list?.toString().split("\0").slice(0, -1);
 * ```
 * @returns The list, empty when nothing is untracked, or `null` where only git can tell.
 * @throws TypeError when `folders` is no array, or a path is given in place of the options.
 */
export async function gitUntracked(options?: GitUntrackedOptions): Promise<Buffer | null> {
  const args = gitUntrackedArgs(options);
  return args && nativeGitUntracked(...args);
}

/**
 * Synchronous variant of {@link gitUntracked}: blocks the JS thread for the walk.
 * @returns The list, or `null` where only git can tell.
 * @throws TypeError when `folders` is no array, or a path is given in place of the options.
 */
export function gitUntrackedSync(options?: GitUntrackedOptions): Buffer | null {
  const args = gitUntrackedArgs(options);
  return args && nativeGitUntrackedSync(...args);
}

/** The native call's arguments; null when env's own config decides. */
function gitTrackedArgs(options: GitTrackedOptions | undefined): NativeGitTrackedArgs | null {
  const root = rootOf(options);
  const folders = foldersOf(options);
  const env = options?.env ?? process.env;
  if (envConfigDecides(env)) {
    return null;
  }
  const indexFile = options?.indexFile;
  return [
    root,
    gitEnv(env),
    indexFile === undefined ? undefined : toAbsPosix(indexFile),
    folders,
    options?.stage ?? false,
    options?.unchecked ?? false,
  ];
}

/**
 * The files in the index of the work tree holding `options.root`, byte for byte as `git ls-files -z` (with `stage`,
 * `git ls-files -s -z`) prints them at its top, without a git process: names from the top in byte order, each ended by
 * a NUL, an unmerged one once per stage, a submodule as one name. Reads the index again at each call, never a file.
 * Runs on the native thread pool.
 *
 * `null` where git would fail or only git can tell:
 * - no work tree holds `root` (its real path; `GIT_CEILING_DIRECTORIES` bounds the search as git's), or it is bare, or
 *   `core.worktree` is empty or puts it elsewhere;
 * - `root` lies in the `.git` folder, in a bare repository or below a `.git` that is no valid git directory, or (but on
 *   Windows) on another file system than the top, unless `GIT_DISCOVERY_ACROSS_FILESYSTEM` is true;
 * - the index cannot be read, is split or sparse, or is of a version or holds an extension this does not know;
 * - a config file cannot be read or parsed, or has an include only git can follow ({@link gitConfigEntries} names
 *   them);
 * - the repository has a format or an extension this library does not read (a later git's, `compatObjectFormat`, a
 *   `refStorage` with a path);
 * - `core.ignoreCase` is no boolean, or `core.excludesFile` has no value, starts with `~user/` or, where `env` has no
 *   home, with `~/`;
 * - `env` sets `GIT_CONFIG_PARAMETERS` (what `git -c` hands the commands it runs), or a `core.`, `extensions.` or
 *   `include` key by `GIT_CONFIG_COUNT`: that config is not read; or its `GIT_CONFIG_NOSYSTEM` is no boolean, or it
 *   names a home or a config file by a relative path;
 * - a name in `folders` is empty, absolute, or holds `.`, `..` or an empty part.
 *
 * `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE` in `env` are not read: `root` and `indexFile` name
 * what to list. The files are listed even where git refuses the repository for its owner (`safe.directory`).
 *
 * @example
 * ```ts
 * const list = await gitTracked({ root: "/repo" });
 * if (list === null) {
 *   // ask git: `git ls-files -z`
 * }
 * const names = list?.toString().split("\0").slice(0, -1);
 * ```
 * @returns The list, empty when no entry is one asked for or there is no index yet, or `null`.
 * @throws TypeError when `folders` is no array, or a path is given in place of the options.
 */
export async function gitTracked(options?: GitTrackedOptions): Promise<Buffer | null> {
  const args = gitTrackedArgs(options);
  return args && nativeGitTracked(...args);
}

/**
 * Synchronous variant of {@link gitTracked}: blocks the JS thread for the read.
 * @returns The list, or `null` where git would fail or only git can tell.
 * @throws TypeError when `folders` is no array, or a path is given in place of the options.
 */
export function gitTrackedSync(options?: GitTrackedOptions): Buffer | null {
  const args = gitTrackedArgs(options);
  return args && nativeGitTrackedSync(...args);
}

/** Variables that make git read another repository or file than the ones found here. */
const GIT_CONFIG_ELSEWHERE = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY", "GIT_CONFIG"];

/** The entries of GIT_CONFIG_COUNT, which git lists last; null where git fails or only git can tell: one may include a
 *  file, or be a URL a file's `hasconfig:` condition asks for. */
function gitConfigEnvEntries(
  env: Readonly<Record<string, string | undefined>>,
  of: NativeGitConfigFiles,
): GitConfigEntry[] | null {
  const count = env.GIT_CONFIG_COUNT ?? "";
  if (
    GIT_CONFIG_ELSEWHERE.some((name) => env[name] !== undefined) ||
    env.GIT_CONFIG_PARAMETERS ||
    !GIT_BOOLEAN.test(env.GIT_CONFIG_NOSYSTEM ?? "") ||
    !/^\d*$/.test(count)
  ) {
    return null;
  }
  const entries: GitConfigEntry[] = [];
  for (let i = 0; i < Number(count); ++i) {
    const key = /^([a-z\d-]*)(\.[^\n]*)?\.([a-z][a-z\d-]*)$/i.exec(env[`GIT_CONFIG_KEY_${i}`] ?? "");
    const value = env[`GIT_CONFIG_VALUE_${i}`];
    if (key === null || value === undefined || (key[1] === "" && key[2] === undefined)) {
      return null;
    }
    const name = `${key[1]!.toLowerCase()}${key[2] ?? ""}.${key[3]!.toLowerCase()}`;
    // Node reads a byte that is not UTF-8 as U+FFFD
    if (/^include(?:if)?\.|^remote\..*\.url$/.test(name) || (name + value).includes("\u{fffd}")) {
      return null;
    }
    entries.push([name, value]);
  }
  return of === 0 ? entries : [];
}

function gitConfigFiles(options: GitConfigOptions | undefined): NativeGitConfigFiles {
  const local = options?.local;
  return local === "worktree" ? 2 : local ? 1 : 0;
}

/**
 * Every entry of git's config for the work tree holding `options.root`, in the order git reads them, as
 * `git config --list` prints them, read without a git process: the system's, the user's and the repository's files,
 * each `include.path` and each `includeIf` whose condition holds read where it stands, then the entries of
 * `GIT_CONFIG_COUNT`. A key set several times is listed each time: git takes the last one of a single value. Reads the
 * files again at each call. Runs on the native thread pool.
 *
 * `null`, never a part of the list, where git would fail or only git can tell:
 * - git cannot parse a file, or cannot read one (it skips one of the user's own that it may not read), includes nest
 *   past git's limit of 10, or a file holds a NUL character; with `local`, only the repository's files are read: git
 *   fails on the user's and the system's too;
 * - a key or a value is not valid UTF-8, which a string cannot hold;
 * - `root` is no folder, no work tree holds its real path (`GIT_CEILING_DIRECTORIES` bounds the search as git's), or
 *   that lies in a bare repository, in the `.git` folder or below a `.git` that is no valid git directory; with
 *   `local`, the repository has no config file;
 * - the work tree's top is on another file system than `root` (but on Windows) and `GIT_DISCOVERY_ACROSS_FILESYSTEM` is
 *   not true;
 * - the `core.bare` git opens the repository by is no boolean, or its `core.worktree` is empty or leads to no folder
 *   (git itself takes an absolute one whose last folder alone is missing);
 * - the repository has a format or an extension this library does not read (a later git's, `compatObjectFormat`, a
 *   `refStorage` with a path), or only some versions of git know an `includeIf` condition; or a number in one of
 *   these has a unit or another base;
 * - an include path or a `gitdir:` condition starts with `~user/` or `%(prefix)/`, or such a condition starts from a
 *   home that does not resolve;
 * - a `gitdir:` condition matches only the spelling `root` or a linked `.git` gives the git directory, not its real
 *   path: git takes the spelling from the `PWD` it is started with;
 * - an `onbranch:` condition meets a reftable repository, a `HEAD` that is a symlink, or a branch that names another
 *   ref or holds no object id;
 * - a remote's `url` has no value, or stands in a file an `includeIf` includes, where a `hasconfig:` condition asks for
 *   the URLs;
 * - `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_WORK_TREE`, `GIT_OBJECT_DIRECTORY` or `GIT_CONFIG` is set,
 *   `GIT_CONFIG_PARAMETERS` (what `git -c` sets for the processes it starts) is not empty, or `GIT_CONFIG_NOSYSTEM` is
 *   no boolean;
 * - a `GIT_CONFIG_COUNT` entry is one git refuses, includes a file or sets a remote's URL, or the environment names a
 *   home or a config file by a relative path;
 * - the system's file is not known, unless `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_SYSTEM` or `local` is set: no `git` is on
 *   `PATH`, the first one is a script or lies in `/nix/store`, or on Windows, where it is not looked for.
 *
 * Files are read as git 2.45 and later read them: an older one gives a tab inside a value as a space.
 * The repository's files are read even where git refuses them for their owner (`safe.directory`). A git built with
 * another `sysconfdir` than its prefix tells needs `GIT_CONFIG_SYSTEM`.
 *
 * @example
 * ```ts
 * const entries = await gitConfigEntries({ root: "/repo" });
 * const email = entries?.findLast(([key]) => key === "user.email")?.[1];
 * if (entries === null) {
 *   // ask git: `git config --get user.email`
 * }
 * ```
 * @returns The entries, or `null`.
 */
export async function gitConfigEntries(options?: GitConfigOptions): Promise<GitConfigEntry[] | null> {
  const root = rootOf(options);
  const env = options?.env ?? process.env;
  const of = gitConfigFiles(options);
  const last = gitConfigEnvEntries(env, of);
  if (last === null) {
    return null;
  }
  const entries = await nativeGitConfigEntries(root, of, gitEnv(env));
  entries?.push(...last);
  return entries;
}

/**
 * Synchronous variant of {@link gitConfigEntries}: blocks the JS thread for the reads.
 * @returns The entries, or `null` where git would fail or only git can tell.
 */
export function gitConfigEntriesSync(options?: GitConfigOptions): GitConfigEntry[] | null {
  const root = rootOf(options);
  const env = options?.env ?? process.env;
  const of = gitConfigFiles(options);
  const last = gitConfigEnvEntries(env, of);
  if (last === null) {
    return null;
  }
  const entries = nativeGitConfigEntriesSync(root, of, gitEnv(env));
  entries?.push(...last);
  return entries;
}

/** Variables that make git read another repository, or other objects or attributes, than the ones found here. */
const GIT_OBJECTS_ELSEWHERE = [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_REPLACE_REF_BASE",
  "GIT_ATTR_SOURCE",
  "GIT_BASENAME_FACTOR",
];

/** Where env puts the repository's files; null when git looks elsewhere altogether. */
function gitPlaces(env: Readonly<Record<string, string | undefined>>): NativeGitPlaces | null {
  const objects = env.GIT_OBJECT_DIRECTORY;
  const indexFile = env.GIT_INDEX_FILE;
  if (objects === "" || indexFile === "" || GIT_OBJECTS_ELSEWHERE.some((name) => env[name] !== undefined)) {
    return null;
  }
  return [
    objects,
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
    indexFile,
    env.GIT_NO_REPLACE_OBJECTS === undefined,
    !envAttributesDecide(env),
  ];
}

/** GitDiffFormat by the native format code. */
const GIT_DIFF_FORMATS: readonly GitDiffFormat[] = ["raw", "name-only", "name-status"];

/** The statuses a `--diff-filter` lists, empty for all; null where git's versions read it apart. */
function gitDiffFilter(filter: string): string | null {
  if (!/^[ABCDMRTUX*]*$/i.test(filter)) {
    throw new TypeError(`gitDiffTrees: no such filter: ${filter}`);
  }
  if (!/[a-z]/.test(filter)) {
    return filter;
  }
  return /[A-Z*]/.test(filter) ? null : "ABCDMRTUX".replace(new RegExp(`[${filter}]`, "gi"), "") || null;
}

/** The native call's arguments; null where only git can tell. */
function gitDiffTreesArgs(options: GitDiffTreesOptions): NativeGitDiffTreesArgs | null {
  const root = rootOf(options);
  const env = options.env ?? process.env;
  const places = gitPlaces(env);
  const format = GIT_DIFF_FORMATS.indexOf(options.format ?? "raw");
  if (format < 0) {
    throw new TypeError(`gitDiffTrees: no such format: ${options.format}`);
  }
  if (typeof (options.to ?? "") !== "string") {
    throw new TypeError("gitDiffTrees: to must be a string");
  }
  const filter = gitDiffFilter(options.filter ?? "");
  if (places === null || filter === null) {
    return null;
  }
  return [
    root,
    gitEnv(env),
    options.from,
    options.to ?? undefined,
    format,
    filter,
    options.renames ?? false,
    options.folders ?? undefined,
    places,
  ];
}

/**
 * The files that differ between two trees, or between a tree and the index, byte for byte as
 * `git diff --raw --no-abbrev -z --no-renames --ignore-submodules=none <from> <to>` (`--cached <from>` for the index)
 * prints them at the top, in the order of their names, without a git process. Two trees cost what their change costs,
 * as folders equal on both sides are not read; the index is read whole. Git's `diff.*` config is not read. Reads the
 * repository again at each call. Runs on the native thread pool.
 *
 * `null` where only git can tell:
 * - no repository holds `root`, or its format or an extension it uses is not known;
 * - `from` or `to` is not a full object id (a branch's name, a short id), or names no commit, tag or tree;
 * - an object is missing (a partial clone) or damaged, or one to be read, or the list itself, is over 512 MB;
 * - the repository replaces objects (`git replace`), or keeps its refs in reftables, unless `env` sets
 *   `GIT_NO_REPLACE_OBJECTS`;
 * - `env` points git elsewhere (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_CEILING_DIRECTORIES` and the like), or
 *   `GIT_OBJECT_DIRECTORY` is a relative path;
 * - `filter` holds letters of both cases, which git's versions read apart;
 * - a name in `folders` is empty, absolute, or holds `.`, `..` or `//`; on macOS, also one whose letters are apart from
 *   their accents, as git joins them;
 * - for the index: the repository is bare, or the index cannot be read;
 * - with `renames`, a file with CRLF line ends whose `diff` attribute {@link gitAttribute} cannot tell, or names a
 *   driver.
 *
 * Scores with `renames` are those of git 2.44 and later: an older one counts less of a file whose last line has no
 * end.
 *
 * @example
 * ```ts
 * const names = await gitDiffTrees({ root: "/repo", from: before, to: after, format: "name-only" });
 * if (names === null) {
 *   // ask git: `git diff --name-only -z --no-renames --ignore-submodules=none <before> <after>`
 * }
 * const changed = names?.toString().split("\0").slice(0, -1);
 * ```
 * @returns The list, empty when nothing differs, or `null` where only git can tell.
 * @throws TypeError when `format` or a letter of `filter` is none git knows, or `to` is no string.
 */
export async function gitDiffTrees(options: GitDiffTreesOptions): Promise<Buffer | null> {
  const args = gitDiffTreesArgs(options);
  return args && nativeGitDiffTrees(...args);
}

/**
 * Synchronous variant of {@link gitDiffTrees}: blocks the JS thread for the reads.
 * @returns The list, or `null` where only git can tell.
 * @throws TypeError when `format` or a letter of `filter` is none git knows, or `to` is no string.
 */
export function gitDiffTreesSync(options: GitDiffTreesOptions): Buffer | null {
  const args = gitDiffTreesArgs(options);
  return args && nativeGitDiffTreesSync(...args);
}

/** The native call's arguments; null where only git can tell. */
function gitShortIdArgs(id: string, options: GitShortIdOptions | undefined): NativeGitShortIdArgs | null {
  const root = rootOf(options);
  const env = options?.env ?? process.env;
  const places = gitPlaces(env);
  const length = options?.length;
  const set = gitConfigEnvEntries({ ...env, GIT_OBJECT_DIRECTORY: undefined }, 0);
  if (places === null || set === null) {
    return null;
  }
  const abbrevs = set.filter(([key]) => key === "core.abbrev").map(([, value]) => value ?? "");
  const least = length === undefined ? 0 : Math.min(64, Math.max(4, Math.trunc(length) || 0));
  return [root, gitEnv(env), id, least, abbrevs, places];
}

/**
 * The object id `id` as `git rev-parse --short` prints it, without a git process: its first digits, as many as
 * `core.abbrev` asks (unset: as git takes for the number of objects there are, 7 at least), and more while another
 * object of the repository starts with them. The object need not exist. Runs on the native thread pool.
 *
 * `null` where only git can tell: `id` is not a full object id, the config or an objects folder cannot be read as git
 * reads it, or git's versions count the objects apart.
 *
 * @example
 * ```ts
 * const short = await gitShortId("c83326b1f0b5d3a1f1f4a0b8ad3e2a4c8ab0a9d1", { root: "/repo" }); // "c83326b1"
 * ```
 * @param id A full object id.
 * @returns Its first digits, in lower case, or `null`.
 */
export async function gitShortId(id: string, options?: GitShortIdOptions): Promise<string | null> {
  const args = gitShortIdArgs(id, options);
  const short = args && (await nativeGitShortId(...args));
  return short && short.toString("latin1");
}

/**
 * Synchronous variant of {@link gitShortId}: blocks the JS thread for the reads.
 * @param id A full object id.
 * @returns Its first digits, in lower case, or `null` where only git can tell.
 */
export function gitShortIdSync(id: string, options?: GitShortIdOptions): string | null {
  const args = gitShortIdArgs(id, options);
  const short = args && nativeGitShortIdSync(...args);
  return short && short.toString("latin1");
}
