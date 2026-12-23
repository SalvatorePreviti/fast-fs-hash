/**
 * Public types for the fast-fs-hash file watcher.
 *
 * @module
 */

/** What happened to a single path; `"git"` (only with {@link WatchOptions.gitState}): a work tree's git state moved. */
export type WatchEventType = "create" | "update" | "delete" | "git";

/** A single coalesced filesystem change. */
export interface WatchEvent {
  /** Absolute path. Forward-slash + drive-case normalized unless `normalizePaths: false`. */
  readonly path: string;
  /** What happened to the path. A `"git"` event's path is the work tree's top folder, `isDir` true. */
  readonly type: WatchEventType;
  /** True for a directory event (only emitted when `directories: true`, a root's own folder included);
   *  directories never `update`. A path that changes kind gets a `delete` of the old kind, then a `create` of the
   *  new (only the file's with `directories: false`). */
  readonly isDir: boolean;
  /** With {@link WatchOptions.alwaysStat} (or `getWatchEventsSince`'s `alwaysStat`), a file's `create` or `update`:
   *  its size in bytes, as `fs.stat` reported it when the watcher saw the change (the last change, when the batch
   *  merges several; one after the batch went comes in a later batch), or when `getWatchEventsSince` scanned.
   *  `undefined` for a `delete` and a directory event; absent without the option. */
  readonly size?: number | undefined;
  /** With {@link WatchOptions.alwaysStat} (or `getWatchEventsSince`'s `alwaysStat`), a file's `create` or `update`:
   *  its modification time as `fs.Stats`' `mtimeMs` (milliseconds since 1970, negative before it, on Windows too),
   *  as of the change, like `size`.
   *  `undefined` for a `delete` and a directory event; absent without the option. */
  readonly mtimeMs?: number | undefined;
}

/**
 * Which OS mechanism a watcher uses. `"default"` is the platform's own: FSEvents on
 * macOS, inotify on Linux, ReadDirectoryChangesW on Windows, kqueue on FreeBSD,
 * OpenBSD and DragonFly, and `"poll"` anywhere else. A name this OS cannot run
 * resolves to `"default"`; {@link Watcher.backend} reports the one in use.
 * `FAST_FS_HASH_WATCH_BACKEND` overrides {@link WatchOptions.backend}.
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
  /** The coalesced events: one per path, or two for a path that changed kind (the old kind's `delete` first): the
   *  trees' paths the rules keep and the listed `files`; with {@link WatchOptions.gitState}, a `"git"` event for a
   *  work tree's top folder too, which may lie above the roots. */
  readonly events: readonly WatchEvent[];
  /** The changed paths (convenience): `events`' paths, index for index. */
  readonly paths: readonly string[];
  /** True when a bounded async-iterator queue dropped batches (see `maxQueue`):
   *  consumers should full-rescan. Events the OS dropped are recovered by a rescan
   *  and arrive as ordinary events. */
  readonly overflow: boolean;
}

/** What {@link Watcher.changesSince} answers. */
export interface WatchChanges {
  /** The clock to pass next: it names every change delivered so far. */
  readonly clock: string;
  /** True when the clock passed cannot be answered: another watcher's, not a clock, or older than the changes this
   *  watcher keeps (the last 100 000 events). `events` is then empty: rescan what you track. */
  readonly fresh: boolean;
  /** The changes delivered after the clock, merged per path: a `create` for a path that was absent then, a `delete`
   *  for one gone now, an `update` for a file changed or replaced in between, nothing for a path created and deleted
   *  again or a folder replaced; a path that changed kind gets the old kind's `delete`, then the new kind's `create`.
   *  In the order each path first changed; `size` and `mtimeMs` (with `alwaysStat`) are the last change's. One
   *  `"git"` event per work tree whose git state moved ({@link WatchOptions.gitState}). */
  readonly events: readonly WatchEvent[];
}

/** Event filter: return `true` to deliver the event for `path`. Runs in JavaScript on every
 *  file and folder event (never a `"git"` one), after the native layer has walked and watched the path: use
 *  `ignore` to skip a tree.
 *  `path` is always the forward-slash form, even under `normalizePaths: false`, so one filter
 *  works on every platform. */
export type WatchFilter = (path: string, isDir: boolean) => boolean;

/** Code on a `WatchError`. `ELIMIT` = the OS watch or descriptor limit was hit: the
 *  watcher gives back what it held and polls the whole tree from then on;
 *  `EBACKEND` = any other backend failure, such as a folder the process may not read
 *  (its message names the path); `ESNAPSHOT` = {@link WatchOptions.snapshot} cannot be used (the watcher starts
 *  without it). Each is reported once per backend; a file or folder
 *  removed while it is being watched, or a root that does not exist, is no error.
 *  Forward-compatible — treat unknown codes as `EBACKEND`. A change listener that
 *  throws is forwarded as-is (not a WatchError). */
export type WatchErrorCode = "EBACKEND" | "ELIMIT" | "ESNAPSHOT";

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
  /** Directories (watched recursively, by the ignore rules) and/or individual files to watch. A root may not
   *  exist yet, or be removed and created again: a root gone or come is reported as a
   *  `delete` or `create` of its files (and of a folder root itself with `directories`),
   *  and the root is watched again once it exists. A root changing kind gets a `delete`
   *  of the old kind, then a `create` of the new (the folder's half only with
   *  `directories`). A root replaced by
   *  one of the same kind (a folder recreated at its path, a symlink pointed elsewhere) is
   *  watched anew and reported by the files that differ, with no event for a folder root (a
   *  file root as an `update`). On Windows only a root that is a link is checked for more than
   *  its kind (which file or folder it reaches). On a case-insensitive
   *  volume spell roots (and `files`) as on disk, in case and on macOS in Unicode normalization
   *  (`fs.realpathSync.native` gives it): a member spelled otherwise misses its changes with
   *  every backend but `"poll"`; with `"fsevents"` a file root so spelled may miss its saves. */
  paths?: string | readonly string[];

  /**
   * Individual files (or folders, with `directories`, as themselves) to watch whatever the ignore rules say: listed,
   * each overrides them; only an absolute `ignore` path drops one inside it. Each is watched through its folder alone
   * (never that folder's other entries, nor the folders below it), so a few listed files in a large tree cost little.
   * With `paths` too, a batch holds the trees' changes and the listed files'; a file both list is reported once.
   * Changed any time via `setFiles` / `addFiles` / `removeFiles`, `paths` via `setPaths` / `add` / `remove`, on any
   * watcher.
   */
  files?: string | readonly string[];

  /**
   * Paths and globs not to watch, like @parcel/watcher: never walked, watched or reported, nor anything under
   * them, and never watched again by an `ignoreRules` negation.
   *  - an absolute path (`"/srv/app/out"`) names that file or folder, literally, and is the only rule that drops a
   *    root or `files` member inside it;
   *  - a relative string with a glob character (`*?[]{}`) is a glob on the path relative to each root: `*` and `?`
   *    stay within a name, `**` crosses folders, `{a,b}` alternates (`"logs/**"`, `"src/*.{js,ts}"`); `\` escapes
   *    the next character, on Windows too (a leading one included), so its folders are separated by `/`;
   *  - any other relative string is a path under each root, its `.`, `..` and trailing `/` resolved (`"dist"` and
   *    `"./dist/"` are `<root>/dist`, and on Windows `"out\\gen"` is `<root>/out/gen`); one starting with `..` names
   *    nothing.
   * A root listed inside an ignored folder is still watched, as is every `files` member.
   */
  ignore?: readonly string[];

  /**
   * gitignore lines (the `.gitignore` format, git's rules), as a `.gitignore` at each root (under nested roots, the
   * innermost one's match first): a pattern with no `/` but a trailing one (`"*.log"`) matches a name at any depth;
   * a `/` at its start or middle (`"/dist"`, `"src/gen"`) anchors it to the root; a trailing `/` (`"build/"`) matches
   * folders only; `"!pattern"` watches again what an earlier rule ignored, unless a folder above it is ignored; the
   * last matching rule decides. A tree watcher also ignores every `.git`, which no rule watches again, and
   * `node_modules` where git's rules do not apply (outside every work tree, or `gitignore: false`), which
   * `"!node_modules"` watches again. They act on trees only: a listed root or `files` member is always watched.
   */
  ignoreRules?: readonly string[];

  /**
   * Read git's ignore files, as git does, inside a git work tree (a folder holding `.git`, a folder or a worktree's
   * file): each folder's `.gitignore` relative to its folder, deeper ones first, those of a root's parent folders up
   * to the work tree's top included, found as for {@link waitForGit}, then `.git/info/exclude`, then
   * `core.excludesFile` (default
   * `$XDG_CONFIG_HOME/git/ignore` or `~/.config/git/ignore`); a nested repository reads its own; a `.gitignore` that
   * is not a regular file is not read. Under `core.ignoreCase` that tree's git files and `ignoreRules` match ignoring
   * case. Git's config, found by {@link WatchOptions.env} as the watcher is made: the system config of the `git` on
   * `PATH`, or `GIT_CONFIG_SYSTEM` in its place (none under `GIT_CONFIG_NOSYSTEM`), `GIT_CONFIG_GLOBAL` else the XDG
   * `git/config` then `~/.gitconfig`, then the repository's `config` and, under its `extensions.worktreeConfig` with a
   * `core.repositoryformatversion`, `config.worktree`, then the entries of `GIT_CONFIG_COUNT` and of
   * `GIT_CONFIG_PARAMETERS` (what `git -c` hands the commands it runs), later ones winning, each `include.path` read
   * where it stands and each `includeIf` whose `gitdir:`, `gitdir/i:`, `worktree:`, `worktree/i:` (both as git 2.56
   * and later), `onbranch:`, `hostname:` (git 2.98) or `hasconfig:remote.*.url:` condition holds (`HEAD` checked
   * as the config is). None of the environment's entries applies where git fails whatever it is asked (on their
   * count, a key or the quoting, or on a `core.bare` among them or a `GIT_CONFIG_NOSYSTEM` that is no boolean), nor
   * where one is not UTF-8; a relative `include.path` among them, where git fails too, is skipped alone. Each file is
   * read as the watcher first needs it; a `.gitignore` in a watched tree is read again when it changes, what it now
   * ignores reported deleted and what it lets in created and watched, and so is a `.git` made or removed in a watched
   * folder; the files no event of the trees reaches (a `.gitignore` a rule ignores, a root's parent folders, the git
   * directory, `core.excludesFile`, git's config) are checked every half second (with `"poll"`, at each scan) and at
   * each `flush()`. `ignoreRules` outrank them; inside a work tree the `node_modules` default gives way to them. A
   * tracked file under an ignored folder is not watched unless {@link gitTracked}. A listed root or `files` member is
   * watched whatever they say. Default true.
   */
  gitignore?: boolean | undefined;

  /**
   * The environment git's config is found by for {@link WatchOptions.gitignore}, and where git finds the work trees
   * for it, {@link WatchOptions.waitForGit}, {@link WatchOptions.gitState} and {@link WatchOptions.gitTracked}, read
   * as the watcher is made: `HOME` (on Windows, unset, `USERPROFILE`), `XDG_CONFIG_HOME`, `GIT_CONFIG_GLOBAL`,
   * `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_COUNT` with the keys and values it counts,
   * `GIT_CONFIG_PARAMETERS`, `GIT_ATTR_NOSYSTEM`, `PATH` and `DEVELOPER_DIR` (whose `git`'s system files are read),
   * `GIT_CEILING_DIRECTORIES`, `GIT_DISCOVERY_ACROSS_FILESYSTEM`, `SUDO_UID` and `GIT_TEST_ASSUME_DIFFERENT_OWNER`.
   * It replaces `process.env` whole, names matched exactly. Default the calling thread's `process.env`.
   */
  env?: Readonly<Record<string, string | undefined>> | undefined;

  /**
   * How many levels of folders below each root to watch, as chokidar's `depth`: `0` watches the root's own files and
   * folders but nothing in them, `1` one level more. A deeper path is ignored as the ignore rules ignore one (never
   * walked, watched or reported); each root counts from itself, a nested one included, and `files` members are
   * watched at any depth. Negative or `NaN`: no limit; a fraction is rounded down. Default no limit.
   */
  depth?: number | undefined;

  /** Deliver only the events this returns true for; see {@link WatchFilter}. The paths it drops are
   *  still walked and watched, and it runs on every file and folder event: prefer `ignore` where a pattern can say it.
   *  A throw keeps the event it was asked about (no change is lost); a batch's first throw goes to the `error`
   *  listeners. */
  filter?: WatchFilter | undefined;

  /** Debounce window in ms before a batch is delivered. Default 30. */
  debounceMs?: number;
  /** Deliver the first change of a burst immediately (leading edge), then debounce the rest. Default false. */
  leading?: boolean;
  /** Hard cap in ms on how long debouncing may delay a batch. Default 300. */
  maxDebounceMs?: number;
  /**
   * Give each file `create` and `update` event the file's `size` and `mtimeMs` ({@link WatchEvent.size},
   * {@link WatchEvent.mtimeMs}), from the stat the watcher judged the change by: no extra file system call. A
   * `delete` and a directory event carry none. Default false: events hold `path`, `type` and `isDir` only.
   */
  alwaysStat?: boolean;
  /**
   * Milliseconds since 1970 (as `Date.now()` or `fs.Stats`' `mtimeMs`): once the watcher has read the trees at
   * {@link Watcher.start}, each watched file modified at or after it comes as an `update` in the first batch
   * (`await watcher.start().flush()` waits for it), so a tool restarted can catch up on what changed while it was not
   * running. Folders are never reported, nor files deleted meanwhile (use {@link getWatchEventsSince} for those).
   * Only at start: roots added later are not. Default `undefined`: nothing is reported at start.
   */
  since?: number | undefined;
  /**
   * Resume from a snapshot {@link Watcher.writeSnapshot} wrote: its path, or its bytes. Once the watcher has read the
   * trees at {@link Watcher.start}, the first batch reports each file (and folder, with `directories`) created,
   * changed or deleted since the snapshot, once, as the net change (`await watcher.start().flush()` waits for it), so
   * a tool restarted catches up on what changed while it was not running. Only the paths both the snapshot's
   * watcher and this one watch are compared. A snapshot that cannot be read, is not one, or was taken with other
   * ignore options (`ignore`, `ignoreRules`, `gitignore`, `depth`, `env`), `followSymlinks`, `directories` or
   * `gitTracked` is reported through `onError` (`ESNAPSHOT`) and the watcher starts without it. Not with
   * {@link since}.
   * Default `undefined`.
   */
  snapshot?: string | Uint8Array | undefined;
  /**
   * Hold delivery while git holds the index of a work tree holding the roots (`index.lock` exists in its git
   * directory, as while `git checkout` writes the files), so the changes git makes under one lock arrive as one batch
   * once it is released, at most 50 ms after (or `debounceMs`, if longer), instead of one batch per `maxDebounceMs`.
   * The work tree is the one git started in each root (or listed file's folder) finds: the innermost folder holding
   * `.git` at or above it, a link on the way followed out of a repository or into one, which goes by its real path
   * unless the root's own path holds it. It is found as the watcher
   * starts and at each target change (with {@link gitState} or {@link gitTracked}, every half second as well, and a
   * target change made before `start()` ends at its end); repositories nested inside a tree are not checked.
   * `flush()` delivers through the hold. A lock left behind by a git process that crashed holds delivery until it is
   * removed (git itself refuses to run until then).
   * Default false.
   */
  waitForGit?: boolean;
  /**
   * Report a `"git"` event, naming the work tree's top folder, when the git state of a work tree holding the roots
   * moves with no file written: HEAD names another branch or commit, the branch HEAD names moves (a commit, a reset,
   * `git update-ref`, loose or packed), or the index changes (a file staged or unstaged). A loose or packed ref
   * rewritten or packed with the commit it held is no move; in a reftable repository a table of its shared refs, or of
   * the work tree's own, written or compacted is one (`git pack-refs` too). The work trees are found as for
   * {@link waitForGit}, checked every half second and at each `flush()`, so a flush delivers a move made before it;
   * one made or removed later (`git init`, `.git` deleted) is reported too. A root added before `start()` ends
   * has its work tree's state taken when the start ends. {@link filter} is not asked about it.
   * Default false.
   */
  gitState?: boolean | undefined;
  /**
   * Watch the files git tracks under the tree roots that git's own ignore files (`.gitignore`, `info/exclude`,
   * `core.excludesFile`) ignore, as {@link files} are watched, since git never ignores a tracked file; {@link ignore}
   * and {@link ignoreRules} still apply to them. Each work tree's index is read at start and again when it or the
   * rules change, checked every half second and at each `flush()`: a file it starts tracking there is reported
   * created, one it stops tracking deleted. A rule change alone reports none of them: a tracked file a new rule
   * ignores is watched before and after.
   * Default false.
   */
  gitTracked?: boolean | undefined;

  /** Poll interval in ms for the poll/brute-force backend. Default 50. */
  pollIntervalMs?: number;

  /** Emit forward-slash, absolute, drive-case-normalized paths. Default true. */
  normalizePaths?: boolean;
  /** Follow symlinks inside the roots, to folders and files. Default false: a symlink in a tree is a file itself,
   *  whatever it points at, by its own `lstat` metadata: `create` when made, `update` when pointed elsewhere (as
   *  `ln -sf` does), `delete` when removed. Following, a file reachable by several paths (two links to one folder)
   *  is reported under each; a link back to a folder on its own path (a cycle) is not followed. A root or a listed
   *  member (`files`) that is a symlink is followed either way. A followed link is read again when it changes
   *  itself; a change further along what it resolves through (another link on the way re-pointed) is always seen by
   *  `"poll"`; the other backends may see it only at the next change of the roots. */
  followSymlinks?: boolean;
  /**
   * Also emit directory create/delete events (`isDir: true`), a folder root's own
   * included. Directories never emit `update`. Default false (file events only).
   * Supported by all backends.
   */
  directories?: boolean;
  /** The OS mechanism to watch with; see {@link WatchBackend}. Default `"default"`,
   *  the platform's own. A name this OS cannot run falls back to `"default"`.
   *  The environment variable `FAST_FS_HASH_WATCH_BACKEND`, when it holds `"default"` or a backend
   *  this OS runs (case ignored) as the watcher is made, replaces this option: a user can force
   *  `"poll"` (a network mount, a container) in every tool built on this watcher. Any other value
   *  is ignored. */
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
  /** Close the watcher on abort, as `close()` (a baseline still being taken finishes off the JS thread, unused);
   *  already aborted, `start()` throws and closes it. */
  signal?: AbortSignal;

  /** Change listener (may also be attached later via `.on("change", …)`). */
  onChange?: WatchChangeListener;
  /** Error listener: a change listener's throw or rejection (as-is), and a `WatchError` for a folder the process
   *  may not read, a watch limit or a backend failure (see `WatchErrorCode`). */
  onError?: WatchErrorListener;
}
