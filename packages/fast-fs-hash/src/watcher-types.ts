/**
 * Public types for the fast-fs-hash file watcher.
 *
 * @module
 */

/** What happened to a single path. */
export type WatchEventType = "create" | "update" | "delete";

/** A single coalesced filesystem change. */
export interface WatchEvent {
  /** Absolute path. Forward-slash + drive-case normalized unless `normalizePaths: false`. */
  readonly path: string;
  /** What happened to the path. */
  readonly type: WatchEventType;
  /** True for a directory event (only emitted when `directories: true`); directories never `update`. */
  readonly isDir: boolean;
}

/**
 * Which OS mechanism a watcher uses. `"default"` is the platform's own: FSEvents on
 * macOS, inotify on Linux, ReadDirectoryChangesW on Windows, kqueue on FreeBSD,
 * OpenBSD and DragonFly, and `"poll"` anywhere else. A name this OS cannot run
 * resolves to `"default"`; {@link Watcher.backend} reports the one in use.
 *
 * - `"poll"`: periodic stat scans. Correct everywhere, including network mounts where
 *   OS events are unreliable, at the cost of latency and CPU.
 * - `"kqueue"` on macOS: an opt-in, not recommended. kqueue watches a tree by opening
 *   every file and directory in it. Its watchers together hold at most half the process's
 *   descriptor limit; a tree needing more reports `ELIMIT` and is polled from then on.
 *   Prefer `"default"`.
 */
export type WatchBackend = "default" | WatchBackendName;

/** A backend {@link Watcher.backend} can report: {@link WatchBackend} without `"default"`. */
export type WatchBackendName = "fsevents" | "inotify" | "kqueue" | "windows" | "poll";

/** A debounced, coalesced batch delivered to `onChange`. */
export interface WatchBatch {
  /** Per-path merged events in this batch. In `files`-set mode, only members are present. */
  readonly events: readonly WatchEvent[];
  /** Distinct changed paths (convenience; 1:1 with `events` by path). */
  readonly paths: readonly string[];
  /** True when a bounded async-iterator queue dropped batches (see `maxQueue`):
   *  consumers should full-rescan. Events the OS dropped are recovered by a rescan
   *  and arrive as ordinary events. */
  readonly overflow: boolean;
}

/** Predicate ignore rule: return `true` to drop a delivered event for `path`.
 *  Runs JS-side on delivered events (like a `RegExp` rule) — it filters output
 *  but, unlike glob/path rules, does not prune the watched tree. `path` is always
 *  the forward-slash form, even under `normalizePaths: false`, so one rule matches
 *  on every platform. */
export type WatchIgnorePredicate = (path: string, isDir: boolean) => boolean;

/** A single ignore rule: a bare name, glob, path prefix, `RegExp`, or predicate. */
export type WatchIgnoreRule = string | RegExp | WatchIgnorePredicate;

/** Code on a `WatchError`. `ELIMIT` = the OS watch or descriptor limit was hit: the
 *  watcher gives back what it held and polls the whole tree from then on;
 *  `EBACKEND` = any other backend failure, such as a folder the process may not read
 *  (its message names the path). Each is reported once per backend; a file or folder
 *  removed while it is being watched, or a root that does not exist, is no error.
 *  Forward-compatible — treat unknown codes as `EBACKEND`. A change listener that
 *  throws is forwarded as-is (not a WatchError). */
export type WatchErrorCode = "EBACKEND" | "ELIMIT";

/** Change listener. May be async: if it returns a promise the watcher awaits it
 *  and won't deliver the next (coalesced) batch until it settles, so async
 *  handlers never overlap. A throw/rejection is routed to {@link WatchErrorListener}.
 *  The return type is `unknown` because only its thenability is inspected — any
 *  other value is ignored, so concise bodies like `(b) => n++` stay valid. */
export type WatchChangeListener = (batch: WatchBatch) => unknown;
/** Error listener (backend failure, or a change listener that threw/rejected).
 *  May be async; a rejection from it is swallowed (never re-enters error handling). */
export type WatchErrorListener = (error: Error) => unknown;

/** Everything {@link watch} accepts: what to watch, what to ignore, and how events are batched. */
export interface WatchOptions {
  /** Directories (watched recursively) and/or individual files to watch. A root may not
   *  exist yet, or be removed and created again: each such change is reported as a
   *  `delete` or `create` of the root (a folder root's own event, `directories` or not)
   *  and of its files, and the root is watched again once it exists. */
  paths?: string | readonly string[];

  /**
   * The known set of files we actually care about. When set:
   *  - batches are filtered to members (non-members never wake `onChange`);
   *  - if `paths` is omitted, recursive roots are auto-derived from this set.
   * Fully dynamic — change any time via `setFiles` / `add` / `remove`.
   */
  files?: readonly string[];

  /**
   * Ignore rules, any mix of:
   *  - a bare name like `"node_modules"` or `".git"` → ignored anywhere in the tree;
   *  - a glob like `"**​/*.log"` (`*?[]{}` metachars) → matched on the root-relative path;
   *  - a path containing a separator like `"src/generated"` → absolute prefix (tree-pruned);
   *  - a `RegExp` → tested against the absolute forward-slash event path;
   *  - a predicate `(path, isDir) => boolean` → dropped when it returns true.
   * `RegExp`/predicate rules filter delivered events only; name/glob/path rules
   * also prune the watched tree. Both see forward-slash paths regardless of
   * {@link WatchOptions.normalizePaths}.
   */
  ignore?: readonly WatchIgnoreRule[];

  /** Debounce window in ms before a batch is delivered. Default 30. */
  debounceMs?: number;
  /** Deliver the first change of a burst immediately (leading edge), then debounce the rest. Default false. */
  leading?: boolean;
  /** Hard cap in ms on how long debouncing may delay a batch. Default 300. */
  maxDebounceMs?: number;

  /** Poll interval in ms for the poll/brute-force backend. Default 50. */
  pollIntervalMs?: number;

  /** Emit forward-slash, absolute, drive-case-normalized paths. Default true. */
  normalizePaths?: boolean;
  /** Follow symlinked directories into the watch. Default false. */
  followSymlinks?: boolean;
  /**
   * Also emit directory create/delete events (`isDir: true`). Directories never
   * emit `update`. Default false (file events only). Supported by all backends.
   */
  directories?: boolean;
  /** The OS mechanism to watch with; see {@link WatchBackend}. Default `"default"`,
   *  the platform's own. A name this OS cannot run falls back to `"default"`. */
  backend?: WatchBackend;

  /**
   * Max batches buffered for a pull-based `for await` consumer before the oldest
   * are dropped and the next yielded batch is flagged `overflow` (a recoverable
   * "rescan" signal, not silent loss). Bounds memory when the consumer lags the
   * event stream — each queued item is one debounce window's coalesced batch.
   * Default 4096.
   */
  maxQueue?: number;

  /** Keep the process alive while watching. Default false (all uv handles `unref`'d). */
  ref?: boolean;
  /** Abort an in-flight `start()` / scan and close the watcher. */
  signal?: AbortSignal;

  /** Change listener (may also be attached later via `.on("change", …)`). */
  onChange?: WatchChangeListener;
  /** Error listener (root deleted, permission denied, backend failure). */
  onError?: WatchErrorListener;
}
