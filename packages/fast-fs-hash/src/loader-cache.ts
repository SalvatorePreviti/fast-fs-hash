/**
 * The two process-global caches a module loader hook wants, as one standalone entry point
 * (`fast-fs-hash/loader-cache`): a file's TEXT, and where a specifier RESOLVED to.
 *
 * One entry rather than two because one caller installs both hooks, in the same worker, at the same
 * moment — and every module this file costs is paid on the boot path of each of them. Separate from the
 * index for the same reason as `./source-map`: parsing the whole package here would cost more than
 * everything these save.
 *
 * @module
 */

import { binding } from "./init-native";

/**
 * A file's text, shared across every isolate in this process.
 *
 * The string points straight at one process-wide buffer instead of each isolate holding its own copy —
 * measured at 5.76 MB of isolate heap per worker for a 2.9 MB artifact, against 0.02 MB through here.
 * That only pays off for text several isolates load, which is exactly what a module load hook sees.
 *
 * `undefined` when the file is missing or unreadable — the caller should just read it itself, so this
 * never throws. The two guards answer `undefined` for the same reason, and mean the same thing:
 *
 * - `minBytes`: skip files too small to share. V8 copies a short string instead of externalizing it,
 *   which drops the last reference and expires the entry, so every call would re-read it for nothing.
 * - `minAgeMs`: skip files written within this window. The cache is keyed on size, mtime and (POSIX)
 *   inode and ctime, which is airtight only where the times have real resolution; on a filesystem that
 *   rounds them, an in-place rewrite of identical length inside one tick would repeat the key. Leave it
 *   0 where the *name* already changes with the content, since then the key cannot lie.
 *
 * The buffer is released when the isolates that used it are gone. Repeated calls for the same path
 * return the same shared text while it is live, and re-read it once its size or mtime (on POSIX, inode
 * or ctime) changes.
 *
 * For text you LOAD — modules, artifacts — not a `readFileSync` replacement. Every buffer V8 keeps a
 * pointer into is pinned for the isolate's lifetime (its finalizer cannot run safely at teardown), so a
 * loop over thousands of files it will not hold on to would pin every one of them.
 */
export function sharedSourceTextSync(path: string, minBytes?: number, minAgeMs?: number): string | undefined {
  return binding.sourceTextSync(path, minBytes, minAgeMs);
}

/**
 * One caller's view of the process-global resolution memo — see {@link sharedResolutions}.
 */
export interface SharedResolutions {
  /**
   * The remembered resolution for `key`, or `undefined` when there is none — or when the file it named
   * is no longer there.
   *
   * Every hit is checked with a `stat` (2µs, against the 56µs walk it replaces) before it is returned,
   * so a dependency that was deleted or moved is never handed back: the entry is dropped and the next
   * caller resolves it properly. What that cannot see is a package appearing NEARER on the walk than the
   * one cached, which takes an install while the process runs — the same contract a bundler's resolver
   * cache has, and what {@link clear} is for.
   */
  get(key: string): string | undefined;
  /**
   * Remember `url` as the resolution for `key`.
   *
   * `path` is the same file as a path, which the caller already has: it is what {@link get} stats, so a
   * lookup never parses a URL. Passing a `path` that is not `url` is how you build a cache that lies.
   *
   * Entries are strong and never expire — outliving the isolate that computed one is the entire point.
   * Bounded at 65536 per namespace, past which nothing further is added — a ceiling for a caller
   * generating keys, not a size any real key scheme reaches.
   */
  set(key: string, url: string, path: string): void;
  /** Forget this namespace's entries, and report how many there were. Never touches another's. */
  clear(): number;
}

/**
 * A named view of the process-global memo of "this specifier, from this place, resolves to this
 * file", shared by every isolate.
 *
 * Node resolves a bare specifier by walking `node_modules` upwards, reading a `package.json` at each
 * level and matching `exports`, and it caches that per ISOLATE. A run that starts a worker per test file
 * pays the whole walk again in every one of them — measured at 56µs per bare specifier — for an answer
 * that is identical in each, because they are all asking about the same tree.
 *
 * `key` is yours to compose, and must carry everything the answer depends on: the specifier, the
 * directory it is resolved from, and the conditions in force. Anything left out is a wrong answer served
 * fast.
 *
 * `name` is what makes that safe to say. Unlike {@link sharedSourceTextSync}, which is keyed by the
 * file's own identity and so can be shared by anyone asking about that file, a resolution means whatever
 * its owner decided — two callers can compose the same key and mean different things by it. Name the key
 * SCHEME, not the instance: two copies of the same resolver should share, two different ones must not
 * collide, and a scheme that changes should take a new name.
 *
 * The returned object is what OWNS the entries: they are strong, and outliving the isolate that
 * computed them is the point, so there is nothing for a garbage collector to reclaim. Opening one pins
 * the namespace to this isolate, and the whole map is freed once every isolate that opened the name has
 * gone. Keep it in a module constant rather than building one per lookup.
 */
export function sharedResolutions(name: string): SharedResolutions {
  const handle = binding.resolutionsOpen(name);
  return {
    get: (key) => binding.resolutionsGet(handle, key),
    set: (key, url, path) => binding.resolutionsSet(handle, key, url, path),
    clear: () => binding.resolutionsClear(handle),
  };
}
