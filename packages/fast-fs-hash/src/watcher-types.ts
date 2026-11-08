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
  /** True for a directory event (only emitted when `directories: true`, a root's own folder included);
   *  directories never `update`. A path that changes kind gets a `delete` of the old kind, then a `create` of the
   *  new (only the file's with `directories: false`). */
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
  /** The coalesced events: one per path, or two for a path that changed kind (the old kind's `delete` first). In
   *  `files`-set mode, only members are present. */
  readonly events: readonly WatchEvent[];
  /** The changed paths (convenience): `events`' paths, index for index. */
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
   *  exist yet, or be removed and created again: a root gone or come is reported as a
   *  `delete` or `create` of its files (and of a folder root itself with `directories`),
   *  and the root is watched again once it exists. A root changing kind gets a `delete`
   *  of the old kind, then a `create` of the new (the folder's half only with
   *  `directories`). A root replaced by
   *  one of the same kind (a folder recreated at its path, a symlink pointed elsewhere) is
   *  watched anew and reported by the files that differ, with no event for a folder root (a
   *  file root as an `update`). On Windows a symlink root pointed elsewhere keeps its old
   *  watch, and one linking to a file is watched as the link itself. On a case-insensitive
   *  volume spell roots (and `files`) as on disk: with `"fsevents"` a member spelled otherwise
   *  misses its changes, a file root so spelled may miss its saves. */
  paths?: string | readonly string[];

  /**
   * The known set of files we actually care about. When set:
   *  - batches are filtered to members (non-members never wake `onChange`);
   *  - the roots are derived from this set (each member's folder); `paths` is not used.
   * Changed any time via `setFiles` / `add` / `remove`; a watcher created with `files` keeps watching a set
   * (`setPaths` throws), one created without keeps watching roots (`setFiles` throws).
   */
  files?: readonly string[];

  /**
   * Ignore rules, any mix of:
   *  - a bare name like `"node_modules"` or `".git"` → ignored anywhere in the tree;
   *  - a glob like `"**​/*.log"` (`*?[]{}` metachars) → matched on the path relative to the outermost
   *    watched root containing it (in files-set mode, on a member's absolute path); a folder it matches
   *    is ignored with everything under it, a root listed inside it included;
   *  - a path containing a separator like `"src/generated"` → absolute prefix (tree-pruned, a root listed
   *    inside it included);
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
  /** Follow symlinks inside the roots, to folders and files. Default false. A file reachable by several
   *  paths (two links to one folder, a link to a folder in the root) is reported under each, so links nested in
   *  linked folders multiply its events; a link back to a folder on its own path (a cycle) is not followed (on
   *  Windows not detected). A root or a listed member (`files`) that is a symlink, to a folder or a file, is
   *  followed either way (on Windows, a link to a folder only). A link is read again when it changes itself; a change
   *  further along what it resolves through (another link on the way re-pointed) is always seen by `"poll"`; the
   *  other backends may see it only at the next change of the roots. */
  followSymlinks?: boolean;
  /**
   * Also emit directory create/delete events (`isDir: true`), a folder root's own
   * included. Directories never emit `update`. Default false (file events only).
   * Supported by all backends.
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
  /** Error listener: a change listener's throw or rejection (as-is), and a `WatchError` for a folder the process
   *  may not read, a watch limit or a backend failure (see `WatchErrorCode`). */
  onError?: WatchErrorListener;
}
