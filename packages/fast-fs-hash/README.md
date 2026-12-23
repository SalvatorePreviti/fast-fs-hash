# fast-fs-hash

[![npm](https://img.shields.io/npm/v/fast-fs-hash)](https://www.npmjs.com/package/fast-fs-hash)
[![GitHub](https://img.shields.io/github/license/SalvatorePreviti/fast-fs-hash)](https://github.com/SalvatorePreviti/fast-fs-hash)
[![API Docs](https://img.shields.io/badge/docs-API-blue)](https://salvatorepreviti.github.io/fast-fs-hash/)

If you ever needed to check whether a set of files changed — to invalidate a cache,
skip redundant builds, or trigger incremental CI — **fast-fs-hash** is for you.

It hashes hundreds of files in milliseconds using [xxHash3-128](https://github.com/Cyan4973/xxHash)
via a native C++ addon with SIMD acceleration.

[xxHash3](https://en.wikipedia.org/wiki/XxHash) is a **non-cryptographic** hash function — it is not
suitable for security purposes, but it is more than enough for cache invalidation, deduplication, and change detection, which is what this library is designed for.

It also ships a **native, cross-platform [file watcher](#file-watcher)** — recursive OS-event
watching (FSEvents / inotify / ReadDirectoryChangesW / kqueue) with built-in debounce, coalescing,
a "watched-set" change signal, and stat-metadata change confirmation (size/mtime/inode).

**Zero external dependencies.** Requires Node.js >= 22.

---

## Contents

- Start here
  - [Installation](#installation)
  - [API at a glance](#api-at-a-glance)
- Headline features
  - [FileHashCache](#filehashcache--binary-cache-invalidation) — binary cache invalidation for build tools
  - [File Watcher](#file-watcher) — native recursive watching, debounce, coalescing, watched-set signal
- Hashing
  - [xxHash128](#xxhash128--direct-hashing) — buffers, strings, files, streaming
- Reading files fast
- Filesystem helpers
  - [File Comparison](#file-comparison) — byte-exact `filesEqual`, `filesEqualSync`
  - [Values Kept per File](#values-kept-per-file) — `get(path, compute)`, computed again only when the file changes
  - [Atomic File Writes](#atomic-file-writes) — temp + rename, and a write that skips an unchanged file
  - [Clone a Tree](#clone-a-tree) — a file or folder copied whole, copy-on-write where the disk can
  - [Find Project Root](#find-project-root) / [Find Nearest Project Files](#find-nearest-project-files)
  - [Find Nearest File](#find-nearest-file) — walk up for a named file, optionally reading it in the same pass
  - [Count Files](#count-files) / [Directory Stats](#directory-stats)
  - [Prune Files](#prune-files) — retention policies for cache directories, including node's compile cache
  - [Global Leases](#global-leases) — run a chore at most once per interval, process-wide
  - [File Locks](#file-locks) — one holder at a time across processes, for any number of keys in one file
- Other
  - [LZ4 Block Compression](#lz4-block-compression)
  - [Utility Functions](#utility-functions) · [Environment Variables](#environment-variables)
  - [Building from source](#building-from-source) · [Acknowledgements](#acknowledgements) · [License](#license)

---

## API at a glance

Every export, grouped by the job it does. Each links to its section.

| Task                                          | API                                                                                                                    |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Cache a build on a file set**               | [`FileHashCache`](#filehashcache--binary-cache-invalidation)                                                           |
| **React to file changes**                     | [`watch`, `Watcher`, `WatchError`](#file-watcher)                                                                      |
| **Read a git repository, no git process**     | [`GitRepository`](#git-repositories)                                                                                   |
| **Detect changes while you were not running** | [`writeSnapshot` + `snapshot`, `writeWatchSnapshot`, `getWatchEventsSince`](#snapshot--since-offline-change-detection) |
| **Hash a buffer or string**                   | [`digestBuffer`, `digestBufferRange`, `digestString`](#hash-buffers-and-strings)                                       |
| **Hash files**                                | [`digestFile`, `digestFilesParallel`, `digestFilesSequential`](#hash-files)                                            |
| **Hash without allocating**                   | [`…To` variants](#zero-allocation-to-variants)                                                                         |
| **Hash incrementally**                        | [`XxHash128Stream`](#streaming-class)                                                                                  |
| **Digest → hex**                              | [`hashToHex`, `hashesToHexArray`, `digestFileToHex`, `digestFilesToHexArray`](#hex-string-convenience)                 |
| **Compare two files**                         | [`filesEqual`, `filesEqualSync`](#file-comparison)                                                                     |
| **Write a file atomically**                   | [`writeFileAtomic`, `writeFileAtomicSync`](#atomic-file-writes)                                                        |
| **Copy a folder whole**                       | [`cloneTree`](#clone-a-tree)                                                                                           |
| **Locate a project root**                     | [`findProjectRoot`, `findNearestProjectFiles`](#find-project-root)                                                     |
| **Find the nearest file walking up**          | [`findNearestFile`](#find-nearest-file)                                                                                |
| **Count / measure a directory**               | [`countFiles`, `dirStats`](#count-files)                                                                               |
| **Enforce cache retention**                   | [`pruneFiles`, `removeFiles`](#prune-files)                                                                            |
| **Reclaim node's compile cache**              | [`pruneNodeCompileCache`](#prunenodecompilecache)                                                                      |
| **Run a chore once per interval**             | [`tryLease`, `withLease`](#global-leases)                                                                              |
| **Let one process at a time do it**           | [`LockFile`](#file-locks)                                                                                              |
| **Compress a block**                          | [`lz4CompressBlock`, `lz4DecompressBlock`, `lz4ReadAndCompress`](#lz4-block-compression)                               |
| **Normalize paths**                           | [`toRelativePath`, `normalizeFilePaths`, `findCommonRootPath`](#utility-functions)                                     |
| **Keep a value while its file is unchanged**  | [`FileValueCache`](#values-kept-per-file)                                                                              |
| **Release pool memory**                       | [`threadPoolTrim`](#utility-functions)                                                                                 |

Most functions have a `…Sync` counterpart where a synchronous version makes sense
(`findProjectRootSync`, `countFilesSync`, `dirStatsSync`, `cloneTreeSync`, `pruneFilesSync`, `removeFilesSync`,
`pruneNodeCompileCacheSync`, `findNearestFileSync`, `findNearestProjectFilesSync`), as has
each method of `GitRepository`.

---

## Installation

```bash
npm install fast-fs-hash
```

**Requires Node.js >= 22.**

The native addon is **prebuilt** for common platforms via platform-specific optional
dependencies. When you run `npm install`, npm automatically installs only the
package matching your current OS and architecture.

Supported platforms: **macOS**, **Linux** (glibc & musl), **Windows**, **FreeBSD** — both **x64** and **arm64**.

On x64, optimized variants for **AVX2** and **AVX-512** are included and selected automatically at load time via native CPUID detection. Set `FAST_FS_HASH_ISA=avx2|avx512|baseline` to choose one; a variant the CPU cannot run is never loaded (a warning names the one used instead).

**CI note:** Some CI configurations disable optional dependencies by default
(e.g. `npm install --no-optional` or `--omit=optional`). To get the native addon
in CI, either allow optional dependencies or install the platform package explicitly:

```bash
npm install @fast-fs-hash/fast-fs-hash-node-linux-x64-gnu
```

---

## FileHashCache — Binary cache invalidation

`FileHashCache` reads, validates, and writes a compact binary cache file that tracks per-file
stat metadata (inode, mtime, ctime, size) and content hashes (xxHash3-128).

On the next run it re-stats every tracked file and compares — files whose stat matches are
skipped entirely (no re-read), giving near-instant validation for large file sets.

### Why use FileHashCache?

Build systems, code generators, and CI pipelines often produce output that depends on many
input files. Recomputing that output on every run is expensive — even when nothing changed.

`FileHashCache` solves this by persisting a fingerprint of all input files between runs.
On the next invocation, it checks whether any input changed in **sub-millisecond time**
(stat-only, no re-reading). If nothing changed, you skip the expensive step entirely.

**Common use cases:**

- **Incremental builds**: track source files → skip compilation when inputs are unchanged
- **Generated output caching**: store a compiled bundle, generated types, or processed assets
  alongside the cache — rebuild only when dependencies change
- **CI artifact caching**: validate whether a cached artifact is still fresh before uploading
  or downloading a new one
- **Multi-step pipelines**: each stage writes its own cache file, checked independently
- **Standalone hashing & compression**: the same fast native **xxHash3-128** and **LZ4** that
  power the cache are exported directly — hash buffers, strings, or files, or LZ4-compress data
  on their own

The cache file also supports **user data** — opaque binary payloads stored alongside the
file hashes. This lets you embed build output manifests, dependency graphs, or configuration
snapshots directly in the cache, so a single `open()` tells you both "did anything change?"
and "what was the previous result?" — no separate metadata files needed.

**Why it's fast — and safe:**

- **Stat-first validation** — a warm check is one `stat()` per file (**O(n)**), not a read + hash
  of every byte (**O(Σ file sizes)**); only files whose stat changed are re-hashed. Typically
  10-100× faster for warm caches.
- **Fast native XXH3 + LZ4** — SIMD xxHash3-128 (AVX2/AVX-512 auto-dispatch) and LZ4, run on a
  work-stealing thread pool in a single `open → fstat → read` pass with overlapped readahead and
  zero-copy buffers — multiple GB/s per core. Both are exported as standalone APIs too.
- **Concurrency-safe** — an OS-level `flock` (exclusive to write, shared to read) means no build
  ever sees a half-written cache, with cancellable, `lockTimeoutMs`-bounded acquisition and no
  lockfiles to leak. `lock()` exposes the same lock as a standalone cross-process mutex.

### FileHashCache benchmarks (705 files, ~24 MiB)

<!-- FHC_BENCHMARKS:START -->

**Native (C++ addon):**

| Scenario           | Mean                  | Hz         | Files/s           | Throughput |
| ------------------ | --------------------- | ---------- | ----------------- | ---------- |
| no change          | 0.5 ms (548.4 µs)     | 1 824 op/s | 1 285 603 files/s | —          |
| 1 file changed     | 0.8 ms (825.9 µs)     | 1 211 op/s | 853 575 files/s   | —          |
| many files changed | 2.6 ms (2 620.7 µs)   | 382 op/s   | 269 014 files/s   | 9.4 GB/s   |
| no existing cache  | 12.4 ms (12 405.0 µs) | 81 op/s    | 56 832 files/s    | 2.0 GB/s   |
| overwrite          | 12.5 ms (12 503.6 µs) | 80 op/s    | 56 384 files/s    | 2.0 GB/s   |

<!-- FHC_BENCHMARKS:END -->

<!-- BENCH_ENV:START -->

> Node.js v24.19.0, Vitest 4.x — Apple M4 Max, macOS 25.6.0 (arm64), with anti-virus.
>
> _Results vary by hardware, file sizes, and OS cache state._

<!-- BENCH_ENV:END -->

### FileHashCache API

A long-lived cache that tracks file content hashes with exclusive OS-level locking.
Create the instance once, then call `open()` on each build cycle. Configuration
(files, version, fingerprint) is set via the constructor, setters, or `configure()`.

### Example: Build cache with dynamic file list

The typical usage: the file list is only known after a build step. Open without files
(reuses the list from the previous cache on disk), then set the new file list before writing.
Only omitted or `null` files reuse the disk's list: `files: []` tracks no files.
Use `compressedPayloads` (LZ4-compressed inside the cache body) or
`uncompressedPayloads` (stored raw, readable without decompression) to store
arbitrary build metadata alongside the cache.

```ts
import { FileHashCache } from "fast-fs-hash";

const cache = new FileHashCache({
  cachePath: ".cache/build.fsh",
  rootPath: ".",
  version: 1,
});

export async function build() {
  using session = await cache.open();
  const status = session.status;

  // `statsDirty` is a hit too: every file re-hashed identical, only its stat moved.
  if ((status === "upToDate" || status === "statsDirty") && session.compressedPayloads.length > 0) {
    const cached = JSON.parse(session.compressedPayloads[0].toString());
    if (status === "statsDirty") {
      await session.write(); // record the fresh stats; the payloads are kept
    }
    return cached;
  }

  const result = await runBuild();

  cache.configure({ files: result.getSourceFiles().map((f) => f.fileName) });

  await session.write({
    compressedPayloads: [Buffer.from(JSON.stringify(result.output))],
  });

  return result.output;
}
```

### Example: Simple build cache with known files

When the file list is known upfront, pass it to the constructor:

```ts
import { globSync } from "node:fs";

import { FileHashCache } from "fast-fs-hash";

const cache = new FileHashCache({
  cachePath: ".cache/build.fsh",
  rootPath: ".",
  files: globSync("src/**/*.ts"),
  version: 1,
});

using session = await cache.open();

if (session.status === "upToDate" || session.status === "statsDirty") {
  console.log("Build cache is fresh — skipping.");
  if (session.status === "statsDirty") {
    await session.write(); // the content held, only stats moved: record them
  }
} else {
  console.log("Files changed — rebuilding...");
  await runBuild();
  await session.write();
}
```

### API Reference

**Constructor:** `new FileHashCache({ cachePath, files?, rootPath?, version?, fingerprint?, lockTimeoutMs?, touchOnUse? })`

**Cache configuration** (mutable between and during calls: `open()`, `lock()`, `overwrite()` and a session's
`write()` (onto its own file) run on the configuration as it was when they were called, `resolve()` on its
session's, so a change made while one is in flight applies to the next; nothing throws because a call is in flight):

- **`configure(opts)`** — set multiple config fields at once: `cachePath`, `files`, `rootPath`, `version`, `fingerprint`, `lockTimeoutMs`, `touchOnUse`
- Setters: `cache.cachePath`, `cache.files`, `cache.rootPath`, `cache.version`, `cache.fingerprint`, `cache.lockTimeoutMs`, `cache.touchOnUse`
- **`rootPath`** — a change keeps every tracked file (its path is re-encoded against the new root; files outside
  it are dropped, see `filesOutsideRoot`); `null` or `""` detects the root again from the tracked files.
- **`touchOnUse`** — stamp the cache file's mtime on every hit so it records last _use_; pairs with `pruneFiles({ maxAgeMs })` to make an LRU. See [Last-used, not last-written](#last-used-not-last-written-touchonuse). Default `false`.
- `needsOpen` — `true` when config changed since last open, `invalidate()` marked files dirty, or the cache was
  never opened. Without a [`watch()`](#live-cache-invalidation-with-filehashcachewatch), a file can change on disk
  while it is `false`: `open()` stats every entry whatever it says.

**`cachePath`** is settable so a single instance — and the watcher it owns — can outlive a change of
cache file. That is the content-addressed layout where the filename carries a fingerprint: without it,
every fingerprint change forces a new `FileHashCache`, which means tearing down and re-baselining the
watcher on every build (measured 2.2 ms → 0.6 ms per build for 700 files). Relative values resolve
against `rootPath`. Assigning a different path discards everything known about the previous file, so
the next `open()` re-validates from scratch; assigning the current path is a no-op. A session or write
in flight keeps the file it locked, and the cache's next call waits for it.

```ts
const cache = new FileHashCache({
  cachePath: `.cache/build-${hash}.fsh`,
  files,
  rootPath,
});
cache.watch(); // one watcher, created once

// next build: same instance, same watcher, new cache file
cache.cachePath = `.cache/build-${newHash}.fsh`;
```

**Cache properties (read-only):**

- `fileCount` — number of configured files
- `busy` — `true` while an async cache operation (`open`/`lock`/`overwrite`) is in flight
- `activeSession` — the `FileHashCacheSession` holding the lock, or `null` (never a `lockFailed` one: a failed
  `open()` leaves the live session in place)

**Cache methods:**

- **`open(signal?)`** — acquires an exclusive lock, reads from disk, validates version/fingerprint, stat-matches entries (every entry, unless a `watch()` vouches for the rest). Returns a `FileHashCacheSession`.
- **`lock(signal?)`** — acquires the exclusive lock **without** reading or parsing the cache file (no entries, no payloads, no stat loop). Returns a lock-only `FileHashCacheSession` (`status === 'missing'`, `lockOnly === true`). Use it when you only need cross-process mutual exclusion on the cache path. Calling `write(options)` on the returned session writes a fresh cache reusing the already-held lock — equivalent to `overwrite()` but without a release / re-acquire round-trip. See [Lock-only sessions](#lock-only-sessions).
- **`overwrite(options?)`** — writes a brand-new cache without reading the old one. Options: `payloadValue0..3`, `compressedPayloads`, `uncompressedPayloads`, `signal`, `lockTimeoutMs`.
- **`invalidate(paths)`** / **`invalidateAll()`** — mark files as dirty for the next open (`needsOpen` turns `true`). `open()` stats only the dirty files while a `watch()` whose baseline exists vouches for the rest; otherwise it stats every entry.
- **`isLocked()`** / **`waitUnlocked(timeout?, signal?)`** — check or wait for lock.
- **`checkCacheFile()`** — sync stat check if the cache file on disk changed since last open.

**Session properties (read-only, from disk):**

- `status` — see [Cache status](#cache-status) below
- `lockOnly` — `true` when opened via `cache.lock()`: the session holds only the OS lock and carries no cache data. Its disk-backed accessors (`compressedPayloads`, `uncompressedPayloads`) return empty, `needsWrite` is `false`, and `resolve()` throws. `files` lists the files configured when `lock()` was called (status is `'missing'`)
- `cache` — the parent `FileHashCache`
- `needsWrite` — `true` if the session holds the lock and the status indicates changes
- `configChanged` — `true` if cache config was modified since this session was opened
- `wouldNeedWrite` — `true` if either files changed on disk or config changed
- `busy` / `disposed` — async operation state
- `files`, `fileCount` — the files the session opened (a later change of the cache's `files` applies at `write()`); a session without cache data (lock-only, `lockFailed`) describes the files configured when `lock()` or `open()` was called; `version`, `rootPath`
- `diskVersion` — the user `version` (u32) read from the on-disk header. Differs from `version` only when `status === 'staleVersion'`; lets migration code identify which old format to parse.
- `payloadValue0..3` — four f64 numeric values read from disk
- `compressedPayloads` — array of LZ4-compressed binary Buffer payloads read from disk
- `uncompressedPayloads` — array of raw binary Buffer payloads readable without LZ4 decompression

#### Cache status

| Status           | Disk readable?    | Entries trustable?             | Payloads readable? | Action                                                                 |
| ---------------- | ----------------- | ------------------------------ | ------------------ | ---------------------------------------------------------------------- |
| `'upToDate'`     | Yes               | Yes                            | Yes                | None                                                                   |
| `'statsDirty'`   | Yes               | Yes (content unchanged)        | Yes                | A hit: write to record the fresh stats                                 |
| `'changed'`      | Yes               | Partially (some files changed) | Yes                | Re-hash changed files, write                                           |
| `'stale'`        | Yes (well-formed) | No (fingerprint mismatch)      | Yes                | Discard entries, optionally migrate payloads, write                    |
| `'staleVersion'` | Yes (well-formed) | No (`version` differs)         | Yes                | As above, plus check `session.diskVersion` for version-aware migration |
| `'missing'`      | No                | —                              | No                 | Write fresh                                                            |
| `'lockFailed'`   | —                 | —                              | —                  | Retry later                                                            |

A session opened with another file list than the disk's keeps the disk's payloads and the entries of the files both lists hold. `'stale'` and `'staleVersion'` both keep the on-disk buffer readable so callers can migrate `compressedPayloads` / `uncompressedPayloads` / `payloadValueN` across config changes. `'missing'` covers genuinely unreadable files (no file, truncated header, bad magic, or bytes a crash or failed write left torn: each write ends with a checksum of the file) — never thrown, always reported via this status so callers can recover by writing fresh.

A file changed within one timestamp tick of its stat could change again inside that tick and keep its stat. Such a file
is re-verified by its content before its stat is trusted again: so the first open after a write can be `'statsDirty'`
for files changed within a tick before the session's open, or during the session. The tick is 20 ms, or 2 s on a
volume with whole-second times (HFS+, FAT); `FAST_FS_HASH_RACY_TICK_MS` sets it.

**Session methods:**

- **`write(options?)`** — hashes unresolved entries, compresses, writes to disk, releases lock. Can only be called once. Options: `payloadValue0..3`, `compressedPayloads`, `uncompressedPayloads`, `signal`. On a lock-only session (`lockOnly === true`) it writes a fresh cache from the supplied options, reusing the already-held lock.
- **`resolve(signal?)`** — completes stat + hash for ALL files the session opened, returns `FileHashCacheEntries`. Can be called before `write()`. See below.
- **`close()`** — releases the lock. Also called automatically by `using`. A session never closed holds the lock while its cache is reachable (`cache.activeSession` can still close it); once both are garbage-collected the lock is freed, at a time the GC decides.

**Static methods:**

- `FileHashCache.isLocked(cachePath)` — check if locked by another process
- `FileHashCache.waitUnlocked(cachePath, lockTimeoutMs?, signal?)` — wait for unlock

**Lock behavior:**

- Cross-process exclusive lock via `flock(2)` (POSIX) / `LockFileEx` (Windows)
- Cross-thread safe: per-OFD semantics on POSIX and per-handle on Windows make
  `worker_threads` in the same process serialize correctly against each other
- Crash-safe: automatically released when the process dies
- `lockTimeoutMs`: `-1` = block forever (default), `0` = non-blocking, `>0` = timeout ms
- When lock fails: `status === 'lockFailed'`. Calling `write()` falls back to `overwrite()`.
- Cancellable via `AbortSignal` on `open()`, `overwrite()`, and `waitUnlocked()`

### Inspecting per-file changes with `resolve()`

After `open()`, the session knows the aggregate status but not which specific files
changed. Call `resolve()` to complete stat + hash for every file and get per-file metadata.

**Note:** `resolve()` stats and hashes every unresolved file on the thread pool. This has
a cost proportional to the number of changed files. Use it only when you need per-file
information — for simple "changed → rebuild all" workflows, just check `session.status`.

```ts
using session = await cache.open();

if (session.status !== "upToDate") {
  const entries = await session.resolve();

  for (const entry of entries) {
    if (entry.changed) {
      console.log(`Changed: ${entry.path} (${entry.size} bytes, hash: ${entry.contentHashHex})`);
    }
  }

  await session.write();
}
```

Each `FileHashCacheEntry` provides:

- `path` — absolute file path
- `size` — file size in bytes
- `mtimeMs` / `ctimeMs` — modification / change time in ms
- `changed` — `true` if content differs from the cached version (or is a new file)
- `contentHash` — 16-byte xxHash3-128 as a Buffer (zero-copy view), the bytes `digestFile` gives for the same file; all zeros for a file that could not be read (deleted, unreadable)
- `contentHashHex` — 32-char hex string (lazy, computed on first access)

`FileHashCacheEntries` supports `get(index)`, `find(path)`, and iteration, in the order of `session.files`: sorted by
path and deduplicated, not the order the files were given in, so look a file up with `find(path)`.
The result is cached — subsequent calls to `resolve()` return the same snapshot.

### Lock-only sessions

`cache.lock()` acquires the cross-process lock **without** reading or parsing
the cache file — no entries, no payloads, no stat loop. Use it when you only
need mutual exclusion on the cache path, or to write a fresh cache while holding
the lock the whole time (no release / re-acquire between deciding and writing).

```ts
using session = await cache.lock();

if (session.status === "lockFailed") {
  // another holder owns the lock — retry later
} else {
  // session.lockOnly === true, session.status === "missing"
  // write a fresh cache reusing the already-held lock:
  await session.write({ payloadValue0: Date.now() });
}
```

The returned session carries no disk-backed cache data: `compressedPayloads`
and `uncompressedPayloads` return empty, `needsWrite` is `false`, and
`resolve()` throws. `files` still reflects the configured file list (status is
`'missing'`). `close()` (or `using`) releases the lock as usual.

---

## File Watcher

A first-class, native, cross-platform file watcher with a high-level design tuned for incremental
build tools. It watches recursive directory roots (or a known **set of files**) and delivers
**batched, coalesced, debounced** change events to a callback.

### Highlights

- **Native OS backends** — FSEvents (macOS), inotify (Linux), ReadDirectoryChangesW (Windows),
  kqueue (BSD), with a portable **poll** fallback. Same `.node`, no extra packages.
- **Watched-set "signal" mode** — pass the known `files` set and get one coalesced `onChange` per
  debounce window, fired only when a set member actually changed. Replaces hand-rolled membership
  loops + debounce timers.
- **Content-aware** — stat-metadata gating suppresses no-op saves (touch, rewrite-in-place,
  formatters that change nothing) so you don't rebuild for nothing.
- **Dynamic set updates** — `setPaths`/`add`/`remove` (the trees) and `setFiles`/`addFiles`/`removeFiles`
  (the listed files) change a live watcher in place: kept paths go on being watched, added ones are baselined,
  no change is lost.
- **Built-in debounce + coalescing** — `debounceMs` / `maxDebounceMs` / `leading`, per-path merge
  (create+delete cancels, a file's delete+create → update).
- **git's ignore rules, natively** — every `.gitignore`, `info/exclude` and `core.excludesFile`, as git
  reads them; `watcher.isIgnored(path)` answers the same queries, before `start()` too.
- **Normalized paths** — forward-slash, absolute, comparable by identity to bundler ids.
- **Lifecycle for dev servers** — `unref` by default (holds the process open only while a `flush()` or `close()`
  is pending), idempotent `close()` (its promise resolves once the OS resources are freed), `Symbol.dispose` /
  `Symbol.asyncDispose`, `AbortSignal`.

### Basic usage

```ts
import { watch } from "fast-fs-hash";

// `watch(options)` constructs and starts in one call; it returns at once, the baseline taken off the JS thread.
const w = watch({
  paths: "./src",
  ignore: ["dist"], // paths and globs, like @parcel/watcher
  ignoreRules: ["*.log"], // gitignore lines, above the repository's own .gitignore files
  onChange(batch) {
    for (const ev of batch.events) {
      console.log(ev.type, ev.path); // "create" | "update" | "delete", absolute forward-slash path
    }
  },
});

// …later
w.close();
```

Or use the class directly (`new Watcher(options)` then `w.start()`), and consume events
however you like — a callback, `for await (const batch of w)`, or `await w.once("change")`.

`start()` returns at once: the baseline (what is in each root, or each member, so a later change can be told apart)
is taken on a native thread, never blocking JavaScript. A change made before the baseline reads its path is part of
it, not an event. `await w.flush()` after `start()` resolves once the baseline is taken, and every change after that
is reported: await it before making a change you must see, or before trusting that nothing changed
(`await w.start().flush()` does both in one line). Changes after the baseline flow without it.

A file is updated when its size, mtime or inode (on Windows, a followed link's target's or an unfollowed link's own) changes. A write keeping its size within one tick
of the volume's timestamps (HFS+ and FAT keep whole seconds, exFAT 10 ms, NTFS and ext4 their kernel clock's) changes
none of them. `"kqueue"` and `"inotify"` report it from the write they see, when the file was last read within that
tick of its mtime; `"poll"`, which sees no write, and `"fsevents"` and `"windows"`, whose write flag or record may be of
a write already read, compare such a file's content while it is within the tick. On macOS an mtime finer than a millisecond is taken as
APFS's, where no two writes share one: a network volume whose server stamps from a coarser clock is not covered. On
`"poll"` and `"fsevents"` a metadata change alone in that window reports an update when it leaves the file unreadable,
whose content they cannot compare, as on `"windows"` a record read while a writer holds the file without read sharing.
`"windows"` compares files up to 1 MiB; a larger one read again within the tick at an equal stat reports an update, a
write or not. When a backend falls back to `"poll"`
(an OS limit, or a volume or stream that cannot be watched), a file it read within that tick whose tick is still open,
or that it had no watch on, may hold such a write: poll's first scan reports it updated, written or not (after
`"windows"` and `"fsevents"`, every file read within its tick).

### Watched-set signal mode (the headline for build tools)

Pass the exact files you care about; get one debounced signal only when a member really changes:

```ts
const w = new Watcher({
  files: inputFiles, // each watched through its own folder
  debounceMs: 30,
  onChange() {
    rebuild(); // fires once per debounced burst, only if a member actually changed
  },
});
w.start();

// After each rebuild the input set may shift — update it live:
w.setFiles(nextInputFiles);
```

`paths` and `files` go together: the trees are watched by the ignore rules, every listed file whatever they say
(a file both list is reported once, in the same batches). `setPaths`, `add` and `remove` change the trees,
`setFiles`, `addFiles` and `removeFiles` the files, on any watcher. A target change acts on each path as `start()` and
`close()` would, a path moving between a tree and the listed files being kept:

- a path kept is watched as if no call happened: no change lost, none reported twice;
- a path added has its existing files baselined silently, and every change from the call on is reported (one made
  while the call runs is either baselined or reported); a call made before `start()`'s baseline is taken applies once
  it is, the added path then baselined as `start()` baselines;
- a path removed reports no change made after the call; one made just before it may still arrive, once;
- a file the call makes ignored is reported deleted, and one it makes no longer ignored created (a root added or
  dropped moves what relative `ignore` entries and `ignoreRules` are relative to).

The `"fsevents"` and `"poll"` backends scan only what a change adds (an added root's tree, an added member), and
`"fsevents"` a root whose real path or outermost root changed, or any root added or dropped when a rule is anchored
(a relative `ignore` entry, or an `ignoreRules` line with a `/` before its end, other than a `**/name` one); `"fsevents"` re-walks every root when
`followSymlinks` is set for trees, and for listed files when a root was removed or replaced since the last
check. `"kqueue"`, `"inotify"` and `"windows"` re-watch only the tree of a root added, dropped, or whose real path
or outermost root changed, and for listed files only those added or removed and the folders holding them; they
re-watch every root, with `followSymlinks` for trees, and when a root was removed or replaced since the last check
(`"kqueue"` re-opening a descriptor per file and folder, for listed files per folder and file; `"inotify"` re-adding
a watch per folder, for listed files per folder and listed link, and re-reading every listed file; `"windows"`
re-opening a handle per root, re-walking every tree root and re-stating every listed file). A watcher holding both
`paths` and `files` (or gaining or losing its files) is re-walked whole at each target change, and at each root
moved, on every backend but `"poll"`.

### Ignore rules

Two options say what not to watch. What either ignores is never walked, watched or reported, nor is anything under
it. A path you list is always watched, whatever they say: a root, a nested one included (no folder above it hides
it), and every `files` member; only an absolute `ignore` path drops one inside it.

`ignore` reads paths and globs like [@parcel/watcher](https://github.com/parcel-bundler/watcher), and nothing
watches again what it names:

- an absolute path (`"/srv/app/out"`) names that file or folder, literally;
- a relative string with a glob character (`*?[]{}`) is a glob on the path relative to each root: `*` and `?` stay
  within a name, `**` crosses folders, `{a,b}` alternates (`"**/*.log"`, `"src/*.{js,ts}"`); `\` escapes the next
  character, on Windows too (a leading one included), so its folders are separated by `/`;
- any other relative string is a path under each root, its `.`, `..` and trailing `/` resolved (`"dist"` and
  `"./dist/"` are `<root>/dist`, a file or a folder, and on Windows `"out\\gen"` is `<root>/out/gen`); one starting
  with `..` names nothing, where `path.resolve` may land back inside the root.

`ignoreRules` takes gitignore lines (the `.gitignore` format), matched as git does, as a `.gitignore` at each root
(under nested roots, the innermost one's match first), with a vendored globstar matcher
([wildmatch](https://github.com/davvid/wildmatch), BSD 3-Clause) that gives git's results on every OS:

- a pattern with no `/` but a trailing one (`"vendor"`, `"*.log"`) matches a name at any depth;
- a `/` at the start or in the middle (`"/dist"`, `"src/generated"`) anchors it to the root;
- a trailing `/` (`"build/"`) matches folders only; `\` escapes the next character;
- `"!pattern"` watches again what an earlier rule ignored, unless a folder above it is ignored; the last matching rule
  decides.

`gitignore` (default `true`) reads git's own ignore files in every git work tree a root is in or holds (a folder
holding `.git`, a folder or a worktree's file; above a root, only one git finds from there, as for `waitForGit`): each folder's `.gitignore`, relative to its folder, deeper files
first, those of a root's parent folders up to the work tree's top included; then `.git/info/exclude` (a worktree's
from its common git directory); then `core.excludesFile` (unset: `$XDG_CONFIG_HOME/git/ignore`, else
`~/.config/git/ignore`; `~/` is the home, a relative path is relative to the work tree's top, a missing file behind
`:(optional)` counts as unset). A nested repository reads its own files only; a `.gitignore` that is not a regular file (a symlink, a FIFO) is not read. Under
`core.ignoreCase` (git sets it in a repository it makes on a case-insensitive file system, as on macOS and Windows by
default) that tree's git files and `ignoreRules` match ignoring case. Git's config is read as git reads it, from the
system config of the first `git` on `PATH`: Apple's `/usr/bin/git` first reads its developer folder's
`usr/share/git-core/gitconfig`, then each git its prefix's `etc/gitconfig` (`/etc` for `/usr`, Homebrew's prefix for its
Cellar), or the file `GIT_CONFIG_SYSTEM` names in its place; none on Windows nor under `GIT_CONFIG_NOSYSTEM`. A script there
that does nothing but `exec` another git is followed, a relative folder is passed over, with no `git` there the file is `/etc/gitconfig`, and with no
`PATH` git is looked for where `exec` looks (a git built with another sysconfdir, as Nix builds it on macOS, needs `GIT_CONFIG_SYSTEM`). Then `GIT_CONFIG_GLOBAL`, else `$XDG_CONFIG_HOME/git/config` (or
`~/.config/git/config`) then `~/.gitconfig`, then the repository's `config` (and `config.worktree` under its
`extensions.worktreeConfig` where it sets a `core.repositoryformatversion`, as git takes no extension without one), then
the entries of `GIT_CONFIG_COUNT` and of `GIT_CONFIG_PARAMETERS` (what `git -c` hands the commands it runs),
later ones winning. None of these entries applies where git fails whatever it is asked (on their count, a key or the
quoting, or on a `core.bare` among them or a `GIT_CONFIG_NOSYSTEM` that is no boolean), nor where one is not UTF-8; a
relative `include.path` among them, where git fails too, is skipped alone. Each `include.path` is read where it stands, a relative path from
its file's folder, `~/` the home (an include 10 levels deep is the last followed, where git stops with an error), and
so is each `includeIf` whose `gitdir:`, `gitdir/i:`, `worktree:`, `worktree/i:` (both as git 2.56 and later), `onbranch:`, `hostname:` (git 2.98 and later) or `hasconfig:remote.*.url:` condition holds for the
work tree, as git decides it (a `gitdir:` pattern matches the git directory's real path or the spelling the watcher
was given; another condition never holds). An included file is checked as the other config files are, and so is
`HEAD` when an `onbranch:` condition read it: a checkout applies the other branch's config. `ignoreRules` outrank git's files, so `"!dist/"` is an exception to the
repository's rules. A file git tracks is not ignored by git, though its rules match it: with `gitTracked: true`
each work tree's index is read and such a file is watched as `files` are (see below); without, it is not watched. `HOME`,
`XDG_CONFIG_HOME`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_COUNT` with the keys and values it counts, `GIT_CONFIG_PARAMETERS`, `GIT_ATTR_NOSYSTEM`, `PATH` and `DEVELOPER_DIR`, and the discovery variables `GIT_CEILING_DIRECTORIES`, `GIT_DISCOVERY_ACROSS_FILESYSTEM`, `SUDO_UID` and `GIT_TEST_ASSUME_DIFFERENT_OWNER` (which also decide the work trees of `waitForGit`, `gitState` and `gitTracked`, `gitignore` on or off), are read from the `env` option when the watcher is made or the snapshot
function called; it replaces `process.env` whole (a variable it lacks is unset), so a service can apply each client's
git config. Unset, they are the calling thread's `process.env` (a worker's own). Each file is read as the watcher
first needs it. A `.gitignore` in a watched tree is read again when it changes: what it now ignores is reported
deleted, what it no longer ignores created and watched. A `.git` made or removed in a watched folder starts or ends a work tree there, reported the same way, and each file of the trees under it that stays watched is reported `update`: its work tree changed, though it did not; so too when the work tree git finds for a root moves with no `.git` made or removed (a ceiling, an owner, `safe.directory`) (a nested repository's `.git` removed hands its files to the outer work tree, which `GitRepository.status` then answers for; a repository deeper inside keeps its own). One made or removed while no root reached the folder (before `start()`, or
before `setPaths()` adds its root) reports nothing, as a root added reports none of its files; one above roots
already watched reports their files `update`, none of those the added root brings. The files no
event of the trees reaches (a `.gitignore` a rule ignores, which git still reads; a `.gitignore` or `.git` in a root's
parent folders; `info/exclude`, `core.excludesFile`, git's config) are checked with the roots, every half second
(with `"poll"`, at each scan) and at each `flush()`, and a change applies the same way. A rewrite of the same
size can go unseen where its mtime is set back, the machine's clock is, or a server stamps the files by a clock that is
not this machine's.

A tree watcher also ignores `node_modules` where no git rules apply (outside every work tree, or with `gitignore:
false`; inside one, the repository's rules decide): `ignoreRules: ["!node_modules"]` watches it again, and a root
listed inside it is watched anyway. As git does, it ignores every `.git`, which no rule watches again (list one as a
root to watch it). The rules act on the trees: a listed file is watched whatever they say.

`depth`, as chokidar's, bounds how deep a tree is watched: `0` watches a root's own files and folders but nothing in
them, `1` one level more. A deeper path is left out as the rules leave one out (never walked, watched or reported).
Each root counts from itself, a nested one included, and a `files` member is watched at any depth.

`filter: (path, isDir) => boolean` decides in JavaScript which events are delivered (true keeps one). It runs on every
file and folder event, and the paths it drops are still walked and watched: prefer `ignore` where a pattern can say it.

### Asking what is ignored

`watcher.isIgnored(path, isDir?)` says whether the watcher's rules leave a path out (`filter` aside), judged under its
roots as its events are, with git's files as the watcher read them (each as its walk or a query first needs it, and
again once the watcher sees it change); it answers before `start()` and after `close()` too. A root or a `files` member
(with `gitTracked`, once `start()`'s read has ended, as `await watcher.flush()` waits for, a tracked file it
watches too) is left out only by an absolute `ignore` path, as is a path outside every root (no rule has a folder to start from
there). Without `isDir`, the path's kind is read from disk only when a folder-only
rule decides (with `followSymlinks`, a link's target's kind); a missing path is taken as a file.

It answers before `start()` too, so a watcher never started only judges paths. [`GitRepository.isIgnored`](#git-repositories)
answers by git's rules alone.

### Git repositories

`GitRepository` reads the git repository a folder is in without running git; the one program it may start is that of a
[`filter`](#git-filters) the repository's files are under. Each method answers as the git command it
stands for, started in `root`, or `null` (a path's status: `"unknown"`) where git would fail or only git can tell: never
a guess, so ask git then, but not in [a repository you do not trust](#git-filters). Every method has a `…Sync` twin
that blocks the JS thread.

```ts
import { GitRepository } from "fast-fs-hash";

const repository = new GitRepository({ root: "/repo" }); // reads no file yet

await repository.info(); // { top: "/repo", gitDir: "/repo/.git", commonDir: "/repo/.git", bare: false, objectFormat: "sha1" }
await repository.status(["/repo/src/a.ts", "/repo/notes.txt"]); // ["modified", "untracked"]
const [head] = (await repository.refs(["HEAD"])) ?? []; // { name: "HEAD", oid: "5f1c…", target: "refs/heads/main" }
```

| Method                         | As                                                   | Answer                                                  |
| ------------------------------ | ---------------------------------------------------- | ------------------------------------------------------- |
| `info()`                       | `git rev-parse`                                      | where the repository is, `bare`, its `objectFormat`     |
| `status(paths, options?)`      | `git diff`, `git ls-files --others`                  | [a state](#git-status-of-named-files) per path          |
| `attribute(paths, name)`       | `git check-attr`                                     | `"set"`, `"unset"`, `"unspecified"` or a value, each    |
| `blobIds(paths)`               | `git hash-object`                                    | the id of each file's blob, or `null`                   |
| `isIgnored(paths)`             | `git check-ignore --no-index`                        | a boolean per path, by git's rules alone                |
| `tracked(options?)`            | `git ls-files -z`                                    | a `Buffer` of [names](#git-tracked-and-untracked-files) |
| `untracked(options?)`          | `git ls-files -z --others --exclude-standard`        | a `Buffer` of [names](#git-tracked-and-untracked-files) |
| `search(texts, options?)`      | `git grep -l -z -F`                                  | a `Buffer` of [names](#git-tracked-and-untracked-files) |
| `searchLines(texts, options?)` | `git grep -n -z -I -F`                               | a `Buffer` of [lines](#git-tracked-and-untracked-files) |
| `searchLineRecords(texts)`     | `git grep -n -z -I -F`                               | `{ path, line, text }` per line                         |
| `changes(options?)`            | `git status --porcelain -z --no-renames`             | a `Buffer` of [changes](#git-changes-in-the-work-tree)  |
| `config({ local }?)`           | `git config --list`                                  | `[key, value]` pairs in git's order                     |
| `refs(names)`                  | `git rev-parse`                                      | `{ name, oid, target }` or `null` per name              |
| `refList({ prefix }?)`         | `git for-each-ref`                                   | the refs at and below `prefix`                          |
| `worktrees()`                  | `git worktree list --porcelain`                      | the main work tree, then the linked ones                |
| `diff(options?)`               | `git diff --raw --no-abbrev -z --no-renames <from>`  | a `Buffer` of [changes](#git-differences-of-a-tree)     |
| `diffRecords(options?)`        | `git diff -p`                                        | [files and their hunks](#git-differences-as-records)    |
| `shortId(rev, options?)`       | `git rev-parse --short`                              | the first digits of the id `rev` names                  |
| `shortIds(revs, options?)`     | `git rev-parse --short`, each                        | as `shortId`, or as `resolve`, each                     |
| `resolve(revisions)`           | `git rev-parse --verify`                             | an id, `null` (none) or `undefined` (ask git), each     |
| `read(revisions)`              | `git cat-file --batch`                               | `{ id, type, data }`, or as `resolve`, each             |
| `writeObjects(objects, opts?)` | `git hash-object -w`                                 | the ids of [the objects written](#git-objects-written)  |
| `writeIndex(from)`             | `git read-tree`, `git update-index --refresh`        | `true`: [the index is written](#git-index-written)      |
| `resetWorkTree(tree)`          | `git read-tree --reset -u`                           | `true`: [files reset](#git-work-tree-reset)             |
| `tree(revision, options?)`     | `git ls-tree --full-tree -z`                         | a `Buffer` of `<mode> <type> <id>\t<path>` records      |
| `tree(rev, { recursive })`     | `git ls-tree --full-tree -r [-t] -z`                 | every file below; with `trees: true` (`-t`) folders too |
| `mergeBases(left, right)`      | `git merge-base --all`                               | the ids of the best common ancestors                    |
| `mergeTree(ours, theirs)`      | `git merge-tree --write-tree`                        | `{ tree, conflicts }`: [a merge](#git-merge)            |
| `isAncestor(a, b)`             | `git merge-base --is-ancestor`                       | whether `b` descends from `a`, or is it                 |
| `aheadBehind(left, right)`     | `git rev-list --left-right --count <left>...<right>` | `{ ahead, behind }`                                     |
| `log(options?)`                | `git log --format=%H`                                | the commits' ids                                        |
| `log({ maxParents: 0 })`       | `git log --format=%H --max-parents=0`                | those of the commits with no parent; 1: `--no-merges`   |
| `log({ before })`              | `git log --format=%H --before=<date>`                | those committed by then, in ms since 1970               |
| `log({ since })`               | `git log --format=%H --since=<date>`                 | those from then on, past no older one                   |
| `log({ ancestryPath })`        | `git log --format=%H --ancestry-path`                | of a range, those that descend from a commit of `not`   |
| `log({ boundary })`            | `git rev-list --boundary`                            | then their parents left out, each id after a `-`        |
| `logRecords(options?)`         | `git log --name-status`                              | `{ id, boundary, files }` per commit, what it changed   |
| `logRecords({ fields })`       | `git log --format="%H %P %T %ct"`                    | of `parents`, `tree`, `commitTime`, `files` those named |
| `mergedInto(revision)`         | `git for-each-ref --merged`                          | the refs whose commit the revision leads to             |
| `refsContaining(revision)`     | `git for-each-ref --contains`                        | the refs whose commit is it or descends from it         |

`log({ message })` takes a text. For an expression, as `git log -E --grep`, test what `read()` gives, `m` making `^` and
`$` those of a line as in git, and `i` being its `-i`:

```ts
const ids = (await repository.log({ not: "origin/main" })) ?? [];
const commits = (await repository.read(ids)) ?? [];
const fixes = ids.filter((_, i) => {
  const text = commits[i]?.data.toString() ?? "";
  return /^fix(\(.+\))?:/im.test(text.slice(text.indexOf("\n\n") + 2)); // past the headers
});
```

Objects asked the same `root` with the same environment share one state in the process, in any thread, each with its
own `revalidate` and `filters`. That state lives as long as any of them: a long-lived process answering short requests
holds one object per repository, as one made for each request may read everything again. The first call finds the repository and reads its config, later ones only
check that the files these came from did not move, and read them again when they did. So it is with the ignore files
`isIgnored()`, `status()`, `untracked()` and, with `untracked`, `search()`, `searchLines()` and `searchLineRecords()` read. The index is checked at each call and its parse kept while it is
unchanged; the refs, the objects and the attributes files are read at each call. Any number of
calls may run at once. `clear()` forgets what was read from the disk, for every object sharing its state, the `git` found on its `PATH` and its system files too; the environment a filter's program gets is each object's own, and only this one's is read again.

What an object keeps (the config, the parsed index, the ignore rules of each folder asked about, the commits read) is
counted in the memory V8 is told of, so the GC sees its weight. `dispose()` (or `using`, through `Symbol.dispose`)
gives it back at once rather than when the object is collected; a call under way, of any method, holds what it reads
and ends with its answer, the memory coming back when the last call under way ends. Every call after throws
`Error("GitRepository is disposed")` (an async one rejects), the same kind of error a closed `Watcher` throws;
disposing again does nothing. `clear()` lets go the same way.

The packs and the commit-graph of an objects store, and the commits read from them, are kept once for the process:
every `GitRepository` reading the same objects folders (alternates included), in any thread, shares them, by whatever
path it was asked, from a linked work tree too. They are kept while one of those objects or a call holds them, told
to the GC once in each thread, and `clear()` on any of those objects forgets them for all. The same holds for a work
tree's index and the ignore rules of its folders below the top: every `GitRepository` on that work tree (by its git
directory and top), from any folder in it or any environment, shares them. So does a `Watcher` with its `gitignore`
rules, until its `close()`, but for those its `kqueue` backend reads from a folder it holds open, which are its own.
After a `clear()`, the ignore rules another object still holds stay counted until it lets them go: at its next
`isIgnored()`, `status()`, `untracked()`, `search(text, { untracked: true })`, `searchLines(text, { untracked: true })` or `searchLineRecords(text, { untracked: true })` call, which reads them again, or its `dispose()`.

With `revalidate: false` nothing kept is checked until `clear()`, for many questions on one moment; what an object
sharing its state read before this one was made is checked once (but where git keeps its system config, asked of git
once until a `clear()`, with `revalidate: true` too), what it read since is taken, never older, and the ignore files are read again after a `clear()` of any object
on the same work tree too. Beside a started `Watcher` (with its `gitignore` rules, the default) on that work tree, in
any thread, it answers by each ignore file the watcher finds changed (a `.gitignore`, `info/exclude`, the file
`core.excludesFile` names), from its next call on, which then checks every ignore file it needs, one the watcher does not
watch too; a changed config waits for `clear()` still:

```ts
const moment = new GitRepository({ root: "/repo", revalidate: false });
files.filter((file) => !moment.isIgnoredSync([file])[0]); // each ignore file is read once
```

The `env` option (default `process.env`, read at the construction and at `clear()`; what the programs of
[git filters](#git-filters) get of it, at the first need of one, or the first `blobIds()` or `resetWorkTree()` where the config names one) is the environment git would run with. `GIT_DIR`,
`GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_REF_STORAGE_FORMAT` (`GIT_REFERENCE_BACKEND` before git 2.98, still read), `GIT_CONFIG`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`,
`GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_BASENAME_FACTOR`, `GIT_CEILING_DIRECTORIES`, `GIT_DISCOVERY_ACROSS_FILESYSTEM` and `SUDO_UID` (whose
repositories root opens beside its own) are followed, and the config `GIT_CONFIG_COUNT` and `GIT_CONFIG_PARAMETERS`
(what `git -c` hands the commands it runs) add to the files'. Objects replaced by `git replace`, grafts and shallow
clones are followed as git follows them, with `core.useReplaceRefs`, `GIT_NO_REPLACE_OBJECTS`, `GIT_REPLACE_REF_BASE`,
`GIT_GRAFT_FILE` and `GIT_SHALLOW_FILE`. `GIT_OBJECT_STORAGE_FORMAT` (git 2.98) is not read.
`HOME`, `XDG_CONFIG_HOME`, `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_SYSTEM` may be relative, to where git is as it reads them, and
`PWD` spells `root` for a `gitdir:` include where it names that folder.

A revision is whatever git takes for one: `HEAD~2`, `main@{upstream}`, `v1^{commit}`, `main:src/a.ts`, `:2:a`, and by the
reflog `main@{1}`, `main@{yesterday}` or `@{-1}`, the branch checked out before. Of `:/text` and `^{/text}`, whose `text`
is a regular expression, one with a special character (`^$.[]|()*+?{}\`) is answered on macOS (git 2.39 and
later) and on Linux with glibc alone, where git is built with the system's `regcomp`: with musl and on Windows it
brings an engine of its own.

Where `git config --list` fails, whatever the reason, `config` gives what it could read, so its list may be short, and
nothing in it says so; its documentation says where it is `null`. For the other methods, and for `config` in the first
two cases, there is no answer where

- `root` is no folder or in no repository, or the repository has a format or an extension this library does not read;
- the repository belongs to another user and `safe.directory` does not name it, or it is found by its own folder where
  `safe.bareRepository` is `explicit` (git 3's default, not followed), as git judges both: by the system's, the user's and
  the environment's config, never the repository's own, and not where `GIT_DIR` names it;
- `GIT_COMMON_DIR` is relative and git goes from `root` to another folder as it starts (the top of the work tree that
  holds `root`, or the folder of the `.git` it found), `GIT_REF_STORAGE_FORMAT` names no format git knows,
  `core.worktree` leads nowhere, or git refuses the entries of
  `GIT_CONFIG_COUNT` or `GIT_CONFIG_PARAMETERS`;
- for `status`, `blobIds`, `isIgnored`, `untracked`, `search`, `searchLines`, `searchLineRecords`, `changes`, `diff` and `diffRecords` against the work tree, and for `attribute` but
  in a bare repository: there is no work tree. A repository kept apart from its files (`core.worktree`,
  `GIT_WORK_TREE`) has one;
- a config file the method reads cannot be read or parsed, or has an include only git can follow. `isIgnored`
  still answers beside a line that does not parse in the user's, the system's or an included file: every path, but none
  where that file names `core.ignoreCase`, `core.precomposeUnicode` or an include, or any file has a `hasconfig:`
  condition, and only those another rule ignores where it names `core.excludesFile` (a later file that sets the key
  undoes this);
- a small file of git's own the method reads (a config file, `.gitmodules`, `info/grafts`, `shallow`, a work
  tree's `locked`) is over 512 MiB, or a line of `packed-refs` or of a reflog over 16 MiB, for which git names no
  limit. The index and `packed-refs` are read at any size memory holds, and git's own limits are followed, as 1 MiB
  for a `.git` file. `worktrees` is null too where a work tree's path or lock reason is longer than 2^28 − 16 bytes,
  V8's longest string on 32 bits;
- git refuses a value of the config, or a boolean of the environment, the command asked reads, such as
  `core.fileMode=maybe` or `core.abbrev=2` (`config` lists them).
  `isIgnored`, `tracked`, `untracked`, `search`, `searchLines`, `searchLineRecords`, `attribute`, `status`, `blobIds`, `changes`, `diff` and `diffRecords` answer all the same where the answer
  does not rest on that key, but where an object is replaced: on `push.default` it does not, on `core.ignoreCase` it
  may. `diff` rests on the same keys whatever it compares, and on none of `changes`' own, such as `diff.renames`.

Of the config, `info`, the refs, `worktrees` and the methods on revisions read the repository's own files and the
environment's entries alone, so what is wrong with the user's goes unseen there: a value git refuses in the user's, the
system's or an included file (`push.default=foo`, `core.disambiguate=foo`), on which git's commands that open the
repository (all but `config`) die, or a line there that does not parse, on which they all die, gets an answer from
them, and a `core.maxTreeDepth` set there does not limit `tree`, as judging it would read those files on every call;
`config({ local: true })` reads what those files include too, but not the user's or the system's, so it answers
where git config fails on a line there that does not parse. `shortId`, `shortIds`, `logRecords` with `files`, it or `log`
with `message`, `@{upstream}`, `@{push}` and a short id of several objects that nothing says the type of read it all, as
every other method, and so do the methods on revisions where an object is replaced.

Two answers differ from git's, each only with a `packed-refs` made or damaged by hand, as judging them would read
`packed-refs` on every call: `refs` and the methods on revisions answer a name whose own file is found first (`HEAD`,
`refs/heads/main`) where `packed-refs` is damaged, where git reads it on to warn of an ambiguous name and dies; and
they do not find a ref named outside `refs/` that a `packed-refs` claiming to be sorted holds out of order, other
than first or last.

A damaged repository gets no answer: where a method reads a file the repository reads (an alternate's too) that is not
as git wrote it (an object whose file or pack entry is there but does not read, a pack or its `.idx` that does not
parse, a commit-graph whose commit has a parent outside it, an index that is empty or does not parse, a split index
whose shared file is gone or does not parse), it throws `GitRepositoryDamagedError` (the async one rejects), its
`code` `"EDAMAGED"`, with the `path` of that file, which may lie outside the repository (an alternate's), and the
`object` id where one is to blame. So it does for an object a tree, commit, tag or the index names, along the chain git
follows from that name (a tag to its object, a commit to its tree), nothing on it replaced:

- an object of it gone from a store holding every object git finds (`object` the one gone, `path` the repository's
  objects folder);
- an object of another type than the one before it says (a commit's tree that is a blob, a tag that says commit of a
  tree), or a folder's entry naming anything but a tree (its mode says tree, as an object before would: a commit or a
  tag there is damage too, as `git fsck` finds) (`object` the entry's, where the chain starts at a tree's or the
  index's entry, else the one mistyped; `path` the objects folder holding it);
- a tree, commit or tag whose bytes do not parse.

Repair the repository with git (`git fsck` tells what is wrong) and ask again. An object named by its id or a ref that
is missing, or that leads to an object of no type the method takes (a tag of a blob asked for a tree), is no damage: the
method answers `null`, as it does where a file cannot be opened now, where a partial clone may fetch the object (a
`.promisor` pack, or a promisor remote configured: `remote.<name>.promisor`, `remote.<name>.partialCloneFilter` or
`extensions.partialClone`), or where replace refs lead on.

Each method's own cases are in its JSDoc. Of a folder a sparse index holds as one entry, `attribute` answers as git 2.43
and later, which read its `.gitattributes`.

#### Git status of named files

| Answer        | Meaning                                                                                                                                                                                                                                                                                                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"clean"`     | content and mode are the index's, or git does not compare them (assume-unchanged, skip-worktree)                                                                                                                                                                                                                                                                                   |
| `"modified"`  | other content, another type or, with `core.fileMode`, another executable bit; a submodule with any change; or a file whose stat changed, or that is racy, git cannot open to tell                                                                                                                                                                                                  |
| `"added"`     | added with `git add -N`                                                                                                                                                                                                                                                                                                                                                            |
| `"deleted"`   | in the index, gone from disk (or a plain folder there now)                                                                                                                                                                                                                                                                                                                         |
| `"untracked"` | not in the index; an ignored one too, unless `ignored: true` asks to tell them apart; a folder with nothing tracked in it that holds such a file, or that is or holds another repository                                                                                                                                                                                           |
| `"ignored"`   | only with `ignored: true`: left out by git's ignore rules; a folder where the rules leave out all it holds                                                                                                                                                                                                                                                                         |
| `"unmerged"`  | a conflict                                                                                                                                                                                                                                                                                                                                                                         |
| `"tracked"`   | a folder, or a path gone, with entries below it                                                                                                                                                                                                                                                                                                                                    |
| `"absent"`    | neither on disk nor in the index, nor below a submodule or a sparse index's folder: missing, through a file or a missing folder, ignored or not, in `.git`; `git status` lists nothing there and `git ls-files` matches nothing; a folder with no file in it, which git does not see                                                                                               |
| `"unknown"`   | only git can tell: in another repository the index has no file of, a submodule git fails on, a touched file whose `required` [`filter`](#git-filters) fails, or whose filter may not be started, in a sparse index's folder it cannot read, in a folder you may not enter (nor list, for a file there not in the index), a file that changes at each of three reads, and all above |

A file is read only when its size and time cannot tell, and compared as git would store it: line ends (`text`, `eol`,
`core.autocrlf`), `ident`, `working-tree-encoding` and Git LFS's pointer are worked out here, another `filter` by its
program. What only git can tell the JSDoc of `GitFileStatus` lists under `"unknown"`. `changes()` calls a file that nothing
converts, of another length than the index recorded, modified without reading it, as `git status` does. One that is
converted it reads, as git 2.98 and later: an older `git status` lists it for its length alone, though it converts to
the index's content.

`blobIds()` gives what `git hash-object` prints for a file on disk, tracked or not: the id of the content git's filters,
encoding, line ends and `ident` make of it, a link's being that of the file it leads to. It reads no index, so under
`text=auto` or `core.autocrlf` a CRLF the index's copy has is converted, where `git add` and `status()` keep it. It is
`null` for a folder, a submodule, a device, a FIFO or a socket, what is not there or cannot be read, and a path outside
the work tree; on Windows also for a link and a path through a symlinked folder.

Paths given to `status`, `blobIds`, `attribute` and `isIgnored` may lead
to the top of the work tree through a link, as git takes them; through a link beside it to a folder below the top they
are outside. A linked folder in the work tree `blobIds` follows, as git does.

#### Git why null

`onNull` is told of each call that answers `null` as a whole, just before it does: the method, and the reason.

```ts
const repository = new GitRepository({
  root: "/repo",
  onNull: (method, reason) => console.warn(`${method}: ${reason}`), // resetWorkTree: config core.filemode
});
```

The reason starts with what stands in the way (`config` and the key where one is known, `attribute`, `index`, `in the way` and the path…); the
rest of it is for a person or a log, and may change in any release. It is `"unknown"`, never a guess, where the call
cannot tell: for now, in every method but `writeIndex()`, `resetWorkTree()` and, for the config it writes by,
`writeObjects()` and `mergeTree()` with `write`. What `onNull` throws goes to `process.emitWarning`, and the answer stays
`null`.

#### Git filters

A file under a `filter` attribute is what `filter.<name>.clean` or `filter.<name>.process` of git's config makes of it
(to write one, `filter.<name>.smudge` or that `process`).
**No such program is started unless you ask**, as a repository's own config can name any command:

```ts
const repository = new GitRepository({ root: "/repo", filters: true }); // starts its filters' programs, as git does
const untrusted = new GitRepository({ root: "/downloads/repo" }); // starts no program
```

Without `filters: true`, a touched file under such a filter has no answer: `"unknown"`, `null` from `blobIds()`, or
`null` for the whole call. Git LFS's own filter is worked out without its program in both cases, unless only that can
tell a file. Nothing in git's config turns the programs on. As git, `GitRepository` reads no config of a repository
another user owns, but with `filters: true` one you unpacked or copied runs what its `.git/config` says: ask for them
in a repository you trust alone.

**git itself runs these programs**, so asking git where this library gives no answer (`"unknown"`, `null`) starts them
after all. In a repository you do not trust, leave the answer unknown and do not ask git. Its ownership check does not
help there: a repository you unpacked or copied is your own.

With `filters: true`, `blobIds()` starts that program for each such file; `status()`, `changes()` and `diff()` start
it as git 2.98 does, for a file whose size or time is not the index's (an older `git status` starts none where the
size moved), once a call (again for one that changes meanwhile, or once a call's converted files pass 64 MiB); one
`process` serves all files of a call and ends with it.

**`filters: true` starts smudge filters too**, not only those that tell whether a file changed: `resetWorkTree()`
runs `filter.<name>.smudge` once for each file it writes, or one `process` for them all. One that fails leaves the
file as the repository has it; where `filter.<name>.required` is set, or a `process` breaks git's protocol, the call
ends there with an error of the code `"EIO"`, the files before it written.

For those questions a filter that fails leaves the file as it is on disk; one of `filter.<name>.required` leaves the
question with no answer, as git ends there. `diff()` and `changes()` are `null` too where a `process` gives up
(`status=abort`) and a file it had converted was compared by likeness for a rename, or is too long to be kept (64 MiB
a call): git reads such a file again, as it is.

Nothing else is ever started: no diff driver, `textconv` or hook.

A program that hangs hangs the call, as it does git; a `…Sync` method waits for it on the JS thread. Each call that waits
for one keeps a thread of the native pool, of at most 32, from everything else this library does. A program still running
at `process.exit()` may outlive the process. On Windows none is started.

#### Git tracked and untracked files

Both give names from the top of the work tree in byte order, each ended by a NUL. A folder a sparse index holds as one
entry is read from its tree, by `untracked` only where something is on disk at its name; `null` where such a tree is to
be read and it is not there (a partial clone). Unlike git, `untracked` with `directory` lists whole (`in/`) an
untracked folder holding a linked work tree whose record's `commondir` is one git dies on (empty, unreadable, or a
path below a missing folder), where git dies looking into it, as judging it would ask each folder listed whole for a `.git`:

```ts
const names = (await repository.tracked({ folders: ["src"] }))?.toString().split("\0").slice(0, -1);
const left = await repository.untracked({ ignored: true, directory: true });
```

| Option            | Default    | Meaning                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `folders`         | everything | literal names from the top or absolute ones in it, `.`, `..` and empty parts taken off as git does: only what is at or under one is listed, but with `ignored` and `directory` also an ignored folder whose name is the start of one or starts with one, a nested repository only where asked for whole, `ig` beside `ig/w` not counting (as git 2.98); one ending in `/` is a folder's alone |
| `pathspecs`       | everything | [git's pathspecs](#git-pathspecs), as after `--` in `git ls-files`; not beside `folders`; with `ignored` and `directory`, as git does, an ignored folder is listed unmatched where one of them, up to its first wildcard, starts as its name does or its name as that, a repository only where asked for whole, `ig` beside `ig/w` not counting (as git 2.98)                                 |
| `indexFile`       | git's own  | the index to read                                                                                                                                                                                                                                                                                                                                                                             |
| `stage`           | `false`    | `tracked`: `--stage`, the mode, the object id and the stage before each name                                                                                                                                                                                                                                                                                                                  |
| `unchecked`       | `false`    | `tracked`: only the entries `git status` compares with nothing on disk (assume-unchanged, skip-worktree)                                                                                                                                                                                                                                                                                      |
| `excludeStandard` | `true`     | `untracked`: `.gitignore`, `info/exclude` and `core.excludesFile` leave entries out                                                                                                                                                                                                                                                                                                           |
| `ignored`         | `false`    | `untracked`: the entries left out, in place of the others                                                                                                                                                                                                                                                                                                                                     |
| `directory`       | `false`    | `untracked`: an untracked folder is one entry, its name ending in `/`                                                                                                                                                                                                                                                                                                                         |

`search` names the files whose text holds one of some strings, or each of them on any of its lines (`allTexts`): whole words (`words`), in any case (`ignoreCase`: of ASCII letters and, in a UTF-8 locale, most accented ones of Latin-1),
without the binary files (`binary: false`), in the index's content (`index`) or with the untracked files (`untracked`), or in a commit (`revision: "HEAD"`, its files named without git's `HEAD:`),
stopped by a `signal`. A file whose stat is the index's is searched in the blob a pack has, not opened:

```ts
const users = await repository.search(["useCallback", "useMemo"], { words: true, binary: false, pathspecs: ["*.ts"] });
```

`searchLines` gives the lines that hold one, of the files that are not binary, as `git grep -n -z -I -F` prints them:
the name, a NUL, the line's number, a NUL, the line and a `\n`. It takes the options of `search` but `binary`, as does
`searchLineRecords`, which gives the same lines as records:

```ts
const lines = await repository.searchLineRecords("TODO", { words: true, untracked: true });
for (const { path, line, text } of lines ?? []) {
  console.log(`${path}:${line}: ${text}`);
}
```

#### Git changes in the work tree

`changes()` reads the index once, then at the same time compares `HEAD` with it and asks the disk for each file it has,
and looks for untracked files. On macOS a folder that has the index's names, all of them and no other, is usually not
opened.

```ts
const changes = await repository.changes({ untracked: "all", folders: ["packages/a"] });
const dirty = changes && changes.length > 0; // null: ask git
```

| Option             | Default       | Meaning                                                                                                                                                     |
| ------------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `untracked`        | `"normal"`    | git's `--untracked-files`: `"all"`, `"normal"` (an untracked folder is one entry) or `"no"`                                                                 |
| `folders`          | everything    | only these files and folders, literal names from the work tree's top or absolute ones in it, `.`, `..` and empty parts taken off as git does                |
| `pathspecs`        | everything    | [git's pathspecs](#git-pathspecs), as after `--` in `git status`; not beside `folders`                                                                      |
| `ignored`          | `false`       | `true`: also `!! ` entries, what an ignore rule matches, a folder as one, as `git status --ignored=matching`; not with `untracked: "no"`                    |
| `ignoreSubmodules` | as configured | `"none"`, `"untracked"` or `"dirty"`, as `--ignore-submodules`, whatever is configured: `"none"` tells one's own untracked files with `untracked: "no"` too |
| `renames`          | `false`       | `true`: those git status finds by itself, as `status.renames`, `diff.renames` and their `renameLimit` have it                                               |

An entry is two letters, a space, a name and a NUL. With `renames`, one whose letters have an `R` (renamed) or, under
`status.renames` `copies`, a `C` (copied) is followed by its old name and a NUL: `R  new\0old\0`.

Of a submodule's changes it leaves out what `diff.ignoreSubmodules`, `submodule.NAME.ignore` and `.gitmodules` have git
status pass over, unless `ignoreSubmodules` says what; with `untracked: "no"`, its own untracked files too, but where
`submodule.NAME.ignore` or `.gitmodules` is `none`.

#### Git differences of a tree

`diff()` compares a commit or a tree with the work tree, the index or another one. Against the work tree it reads the
index once, then at the same time compares the tree with it and asks the disk for each file it has, and reads only files
whose stat does not show them unchanged, as git's does. Two commits cost what their change costs, not the repository: a folder equal on both sides is not read.

```ts
const branch = await repository.diff({ from: "main", mergeBase: true, untracked: true, format: "name-only" });
const changed = branch?.toString().split("\0").slice(0, -1);
const staged = await repository.diff({ to: { index: true }, format: "name-status", renames: true });
const unstaged = await repository.diff({ from: { index: true }, format: "name-only" });
const between = await repository.diff({ from: "v1", to: "v2", folders: ["packages/a"] });
```

| Option             | Default       | Meaning                                                                                                                                                              |
| ------------------ | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `from`             | `"HEAD"`      | the old side: a revision, or `{ index: true }` for what is not staged, as `git diff` with no revision                                                                |
| `mergeBase`        | `false`       | `--merge-base`: the old side is the common ancestor of `from` and of `to`, or `HEAD`                                                                                 |
| `to`               | the work tree | the new side: a revision, or `{ index: true }` for what is staged                                                                                                    |
| `untracked`        | `false`       | a revision against the work tree: files git neither tracks nor ignores are added, as by `git add -N`; a list of names: those at or below one                         |
| `format`           | `"raw"`       | `"raw"`, `"name-only"`, `"name-status"`, `"numstat"`, `"raw-numstat"` (lines added, removed), `"hunks"` or `"patch"`                                                 |
| `context`          | `3`           | `-U<n>` for `"patch"` and `diffRecords`: the unchanged lines shown around each change; `Infinity` for the whole file                                                 |
| `algorithm`        | as configured | `--diff-algorithm`: `"myers"`, `"minimal"`, `"patience"` or `"histogram"`, whatever `diff.algorithm` and a file's driver say                                         |
| `binary`           | `false`       | `--binary`, for `"patch"`: a binary file's data too, which `git apply` takes back, forward and `-R`                                                                  |
| `srcPrefix`        | `"a/"`        | `--src-prefix`, for `"patch"` and `diffRecords`: what stands before the old side's name, whatever the config has                                                     |
| `dstPrefix`        | `"b/"`        | `--dst-prefix`: before the new side's                                                                                                                                |
| `ignoreSubmodules` | `"untracked"` | `--ignore-submodules`: `"none"`, `"untracked"`, `"dirty"` or `"all"`, any change of one but where the index or a revision has a file made a submodule or the reverse |
| `filter`           | all           | `--diff-filter`: the status letters to list, in lower case those to leave out of them, as git 2.36 and later                                                         |
| `renames`          | `false`       | `-M -l0`: pair deleted and added files at least half alike, with git's score                                                                                         |
| `folders`          | everything    | files and folders, literal names from the top or absolute ones in the work tree, `.`, `..` and empty parts taken off as git does; `[]` lists nothing                 |
| `pathspecs`        | everything    | [git's pathspecs](#git-pathspecs), as after `--` in `git diff`; not beside `folders`                                                                                 |

A submodule is compared as with `--ignore-submodules=untracked`, git's own default, or as `ignoreSubmodules` says, whatever the config has, and a file
whose stat alone moved is left out. The changes are in the order `diff.orderFile` gives, as git's. The answer is `null`
where the last `diff.orderFile` names a file git cannot read and a change is found, where an order file is from the home or git's install folder or `:(optional)` with a stat that fails but for its absence, where a revision names no object there is (a partial clone),
where there is no merge base or more than one, where a name `untracked` lists is neither new nor tracked, nor a folder of such
files (gone, ignored, in a submodule), where against the index or the
work tree under `core.sparseCheckout` lines are counted, or deleted files compared with added ones for `renames`, and
the blob the index has of a changed file is replaced, where against the work tree or the index `from` is left out or
`mergeBase` asked and `HEAD` has no commit yet, but for `{ index: true }` without
`mergeBase`, which then compares the index with nothing, and against the work tree where `changes()` is (but for what is configured of `status` and of submodules, and for a pathspec with an empty part), or where the content of a
file would decide that `status()` calls `"unknown"`, as only git can tell what it converts to, or where `core.bigFileThreshold` is a value git refuses, git drops a change of the stat alone and then refreshes the index it can lock, hashing a file whose stat changed. The formats that count lines, as `git diff --numstat`, and `"hunks"`, which lists each file's changed lines as
`git diff -U0` heads its hunks (`@@ -1,2 +1,3 @@`), are also `null`, where a file is counted, for the index of a repository with
no work tree, where `diff.default.binary`, `funcname` or `xfuncname` is set, where `diff.algorithm` names none git knows or the `algorithm` of a counted file's driver has no value, where `diff.indentHeuristic` is no boolean, where `core.bigFileThreshold` is a
value git refuses and git reads it (against the index or the work tree, where git may fail as it hashes a racy file;
between revisions, at a side judged binary by its size, which no `diff` attribute decides), where a side counted is
over 1023 MiB (git fails there too), where the `git` on `PATH` does not tell where the system's config is (a script that does more than `exec` another; never told on Windows; `GIT_CONFIG_SYSTEM` and
`GIT_CONFIG_NOSYSTEM` unset: the other formats then read no `diff.*` entry of that file), and for
a file so converted;
`"hunks"` also for a submodule where the last value of
`diff.submodule` git knows is `diff` (under `log` a submodule has no hunks).

The lines are found by the algorithm `algorithm` says, else the one `diff.algorithm` names (`myers`, `minimal`, `patience` or `histogram`) or
`diff.<driver>.algorithm` does for a file's `diff` attribute, which git then keeps for the files after it. Those of
`histogram` are git 2.54's and later, which looks again for equal lines in a hunk it moved.

`"patch"` is the text `git diff -p` prints, in a Buffer as a file's bytes may be no UTF-8:

```ts
const patch = await repository.diff({ from: "main", format: "patch", context: 1, renames: true });
```

It is byte for byte that of one command run without `GIT_DIFF_OPTS`, however the user's config has git show a patch (prefixes, context, colours,
external programs, `textconv`):

```text
git -c core.quotePath=false -c diff.suppressBlankEmpty=false diff -p --full-index -U<context>
  --inter-hunk-context=0 --src-prefix=<srcPrefix> --dst-prefix=<dstPrefix> --submodule=short --no-color
  --no-ext-diff --no-textconv --ignore-submodules=<ignoreSubmodules> (-M -l0 | --no-renames) <sides> -- <paths>
```

A binary file is one line, `Binary files <srcPrefix><name> and <dstPrefix><name> differ`. With `binary: true` the command has `--binary` and
the file's data is there in its place, both sides', so that `git apply` gives back every byte, and `git apply -R` too:

```ts
const backup = await repository.diff({ format: "patch", binary: true });
```

With `srcPrefix` and `dstPrefix` one patch holds the changes of several repositories, each with the paths it has in the
outer one, which `git apply` takes there. It is made without `renames`, as git writes the two names of a rename with no
prefix:

```ts
const inside = await library.diff({ format: "patch", srcPrefix: "a/lib/", dstPrefix: "b/lib/" });
```

Only a binary file's data differs from git's, as another library deflates it and finds its deltas. A file past
`core.bigFileThreshold` is in it like any other, as in git's; `git apply` refuses a patch of about 1 GiB.

From the index an unmerged file is a `U`, then the change of your side of it, where there is one, with the patch of
`git diff --ours`: the combined one (`diff --cc`) git shows unasked is not given. With `renames` the answer is `null` where
a deleted file pairs with an unmerged one.

A hunk is headed as git heads it, by the rule of the language the file's `diff` attribute names (`*.py diff=python`):
`bash`, `cpp`, `csharp`, `css`, `dts`, `elixir`, `golang`, `html`, `ini`, `java`, `kotlin`, `markdown`, `perl`, `php`,
`python`, `r`, `ruby`, `rust` and `swift`. The rules are those of git 2.98.

`"patch"` is `null`, beside where the formats that count lines are, where only git can tell the heading of a hunk, looked
for in a file edited past its first lines: the `diff` attribute names another of git's languages (`ada`, `bibtex`,
`fortran`, `fountain`, `matlab`, `objc`, `pascal`, `scheme`, `tex`); the driver has a `diff.<driver>.xfuncname` or
`funcname`, one of a language above too; the line a language's rule finds has bytes that are no UTF-8, or letters or
spaces past ASCII where the rule asks for one, which git reads by its locale; or a line the rule is asked of has a NUL.
Files added or deleted, and `context: Infinity`, need no heading and have an answer, though git would refuse the driver's
expression. It is `null` too where a filter makes a text of an empty file, or its program gave up on some files, where the blob of a binary file
is replaced, and past the memory there is.

#### Git differences as records

`diffRecords()` tells what the patch shows with nothing to parse: a record a file, with its hunks. It takes the options
of `diff()` but `format` and `binary`, and `text: true` for the patch too, made in the same pass, which the records then point into.
With `untracked`, `untrackedApart: true` tells the untracked files as `git status -uall` does: each on its own, no rename's
new side and beside the deletion of a tracked file whose name it has, and the repositories among them in `nested`, by name.

```ts
const changed = await repository.diffRecords({ from: "main", renames: true, text: true });
for (const { status, path, oldPath, binary, hunks, textStart, textEnd } of changed?.files ?? []) {
  const patch = changed?.text?.subarray(textStart, textEnd); // the file's part, from "diff --git" on
  for (const { heading, runs } of hunks) {
    // each run, the lines changed without those around them: oldStart, oldCount, newStart, newCount
  }
}
```

| Field                  | Meaning                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`               | git's letter: `A`, `D`, `M`, `R`, `T` (another kind of file) or, with the index a side, `U` (unmerged)                                      |
| `path`, `oldPath`      | the names, never quoted; `oldPath` is `null` for a file not renamed                                                                         |
| `oldMode`, `newMode`   | git's modes (`0o100644`); 0: no file, or an unmerged one's new side `to` the index; `0o160000`: a submodule                                 |
| `binary`               | git shows no lines of a side, taken for binary; the other side of a `T` may have a hunk                                                     |
| `untracked`            | the index does not hold the file: git status' `?`, with the option `untracked`                                                              |
| `unread`               | with `untrackedApart`, an untracked file the user may not read, its `hunks` empty; on Windows the answer is `null`                          |
| `hunks`                | the four numbers of the `@@` line, its `heading` and the `runs` changed; a count of 0 starts at the line before                             |
| `moved`                | of a hunk, with the option `moved: true`: the changed lines that were moved, `{ old, new }`, each a list of `{ start, count }`; else `null` |
| `textStart`, `textEnd` | of a file and of a hunk: its bytes in `text`, 0 and 0 without it                                                                            |

`moved` has the lines `git diff --color-moved=blocks --color-moved-ws=allow-indentation-change` marks: blocks of at least 20
letters and digits that were taken out in one place and put in at another, reindented or not, in any of the files the
call lists, those of `untracked` too. Each side is told by its own match. With `moved` the answer is also `null` where git refuses
`core.whitespace` or a changed file's `whitespace` attribute, and, on Windows, where a changed line is indented by a tab
and no file of the repository or the user sets that attribute: git's system attributes are not known there.

A file whose stat alone moved is not listed. Renames are looked for among all the files, however many: a
`diff.renameLimit` of the config is not read. With `context: 0` the changed lines are those of `git diff -U0`, which at
times differ from those `--numstat` and any other `context` tell; `runs` leave the context out, so the default serves
for the changed lines alone. The answer is `null` where the patch is, but for a heading only git finds: that hunk's
`heading` is `null` then, and so is `text`, and all else is told.

#### Git merge

`mergeTree()` merges two commits as `git merge-tree --write-tree` does, touching no ref, index or file, and gives the id
of the tree the merge makes and the paths in conflict, each from the top of the tree whatever `root` is:

```ts
const merged = await repository.mergeTree("main", "feature");
// { tree: "8d0e…", conflicts: ["src/a.ts"] }, no conflicts for a clean merge
```

- The sides are any names of commits, or ids. `base` is a commit or tree to merge from in place of their merge base
  (`--merge-base`), and then the sides may be trees too.
- A text in conflict is in the tree with git's markers, labelled with the names you gave. `favor: "theirs"`
  (`-X theirs`) takes the lines of `theirs` there; a file deleted on one side and changed on the other stays a conflict.
- Nothing is written: **the id may name no object of the repository**. It tells whether the merge gives a tree you know,
  such as the target's own. To read the tree or commit it, ask with `write: true`: the objects the merge makes are
  written as `writeObjects()` writes by default, texts with markers too, and none where the answer is `null`.
- `null` is for git to do: several merge bases or none, a rename the answer hangs on, a file added in a folder the other
  side deleted, a symlink, submodule or binary file changed on both sides, a file against a folder, a `merge` driver,
  `merge.default`, `merge.renormalize`, conflicts under another `merge.conflictStyle`, and trees of old git with modes
  such as `100664` where the merge takes a folder whole.

#### Git objects written

`writeObjects()` writes blobs, trees, commits and tags into the repository without a git process, and gives their ids in
order. It changes no ref, no index and no file of the work tree:

```ts
const [file] = repository.writeObjectsSync([{ type: "blob", data: Buffer.from("hello\n") }])!;
const entry = Buffer.concat([Buffer.from("100644 hello.txt\0"), Buffer.from(file, "hex")]);
const [tree] = repository.writeObjectsSync([{ type: "tree", data: entry }])!;
```

- `data` is stored byte for byte. What `git hash-object` refuses (a tree out of order, a commit without its author, an
  entry macOS or Windows may take for `.git`) and an object over 1 GiB throw a `TypeError` before anything is written. Whether the objects a tree, commit or tag names
  are there is not checked: they may come in the same call, in any order.
- It writes as git does in a repository in use: a file for each new object, or one pack from `fetch.unpackLimit` or
  `transfer.unpackLimit` (100) on, synced as `core.fsync` and `core.fsyncMethod` say, with `core.sharedRepository`'s
  modes. By default git syncs a pack and not a file of one object, which a power cut may then lose; so here.
- An object already there, in a pack or an alternate too, is not written but made young, as git's upkeep deletes one no
  ref leads to once it is two weeks old. It is written again where it cannot be made young (another user's file, a cruft
  pack), or where a power cut left its file empty or its pack cut.
- `{ fresh: true }` is for a repository you have just made, such as a test's fixture: three new objects or more are one
  pack, two files, nothing waits for the disk, and that config is not followed. In a repository in use many small packs
  would pile up.
- A pack ends past 64 MiB, and another begins.
- A file that cannot be written throws an `Error` with the system's `code`; the call may be made again. Where the process
  is killed half way, git reads all it had.

#### Git index written

`writeIndex()` writes the index of a repository that has none, without a git process: of a tree, by its id or a commit's,
or of the entries given. git then finds each file on disk that is its entry's unchanged, with no refresh, also in the
second it was written in:

```ts
repository.writeIndexSync(tree); // or, with the ids of blobs written before:
repository.writeIndexSync([{ path: "hello.txt", mode: 0o100644, id: file }]);
```

- An index that is there is never replaced, nor one git is about to write: both throw an `Error` with the `code`
  `"EEXIST"`. To write another, remove the index first. The index's folder must be there: none is made (`"ENOENT"`).
- Write the objects first: an entry whose blob is not in the repository throws a `TypeError` before anything is written,
  as does a path git refuses. A submodule's commit need not be there. Where a tree, one of a folder in it or
  an entry's blob is gone that a partial clone may fetch, the answer is `null` and nothing is written.
- For now it is for a repository you have just made: a sparse checkout is not followed, and a file only a filter's
  program can tell looks changed until `git status` or
  `git update-index --refresh` has asked it.

#### Git work tree reset

`resetWorkTree()` brings the files of the work tree and its index to a tree, by its id or a commit's, without a git
process. **It overwrites and deletes files**: each one the index lists becomes the tree's, or goes. HEAD does not move.

```ts
if (repository.resetWorkTreeSync(commit) === null) {
  execFileSync("git", ["read-tree", "--reset", "-u", commit], { cwd: root }); // nothing was changed: it is for git
}
```

- A file the index does not list is never changed or deleted, ignored or not. Where one is in the way of a file of the
  tree, the answer is `null`; git would delete it.
- Line ends, `ident` and encodings are git's, by the attributes and the config.
- The index keeps its version; a split one is written as one file, which git splits again where it is told to.
- Of a submodule, only its folder is made, and removed where empty: what it holds is never changed. A file or a link
  put in its place gives `null`.
- A file marked skip-worktree that is the tree's by the index is left as it is, as by git: a change of it stays.
- `null`, with nothing changed, for a file whose filter has a `smudge` or a `process` and `filters` is not `true` (or
  a `clean` alone, where only that can tell whether the file changed), or is `required` and has neither, submodules
  under `submodule.recurse` or that become a file, as a folder holding one, a sparse checkout, a `post-index-change`
  hook, `core.ignoreStat`, a changed file marked assume-unchanged or skip-worktree that would be replaced or deleted,
  replaced objects, names that may be one file on disk (on macOS any that is not ASCII); where an object is gone that
  a partial clone may fetch; where `root` is below the work tree's top; and always on Windows.
- [`onNull`](#git-why-null) tells which of these it was.
- An id that is no tree throws a `TypeError`, a locked index an `Error` with the `code` `"EEXIST"`, an object the tree
  names that is gone `GitRepositoryDamagedError`: nothing was changed. A file the system will not write half way throws an
  `Error` with its `code`: the files done so far stay, the index is the one of before, as git leaves them. So does,
  with the code `"EIO"`, a filter that is `required` and fails, or any whose `process` breaks git's protocol: git fails
  there too, so mend the filter first.
- A process that ends meanwhile, by a signal or `process.exit()`, leaves `.git/index.lock`, as any writer killed:
  delete it, or the next call throws `"EEXIST"`. A smudge filter's program can make that a long while. A worker thread
  that ends leaves none.
- A file the tree does not have that the system will not delete stays, untracked, and the call goes on, as git's does.
- It is for a repository you have just made, with no other program changing the tree meanwhile.

#### Git pathspecs

`tracked()`, `untracked()`, `search()`, `searchLines()`, `searchLineRecords()`, `changes()`, `diff()` and `diffRecords()` take in `pathspecs` what git takes after `--`, read and matched as git does from the top of the
work tree: a file, a folder (all below it) or a pattern, with any magic, long or short. Folders no pathspec
leads to are not read but, with `ignored`, as git does, `untracked()` reads an ignored folder whose name starts as a
pathspec does before its first wildcard, or the other way round.

```ts
const sources = await repository.diff({
  from: "main",
  untracked: true,
  pathspecs: [":(glob)src/**/*.ts", ":(exclude)*.test.ts"],
});
```

| Pathspec                       | Asks for                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------- |
| `src`, `src/`                  | the folder and all below it (without the `/`, a file too)                                          |
| `*.ts`, `src/*.ts`             | the names it matches at any depth: here `*` crosses `/`                                            |
| `:(glob)src/**/*.ts`           | `*` stays in a name, `**` crosses folders                                                          |
| `:(literal)a*b`                | a name, its `*`, `?` and `[` as they are                                                           |
| `:(icase)readme*`              | in any case of ASCII letters                                                                       |
| `:(exclude)*.lock`, `:!*.lock` | all the others ask for but these; everything but these where none asks                             |
| `:(top)src`, `:/src`           | the same, `..`, `.` and `//` not resolved                                                          |
| `:(attr:x -y z=1 !w)src`       | those whose attributes are so; an untracked folder that is not ignored entered only if its own are |

`folders` are literal names alone, and `folders: []` is nothing where `pathspecs: []` is everything. The answer is `null`
where git refuses a pathspec (an empty one, one out of the work tree, an unknown magic), for `attr:` of a built-in
attribute (`builtin_`), where the system's attributes cannot be read, or in the git directory of a repository with a
work tree but for a search of a `revision`, for `attr:` in a search with `untracked` or in one of a `revision` asked from outside the
work tree, and for a `prefix:` past the first wildcard or with `icase`, which are not covered. `untracked()`, and `changes()` where it looks for
untracked files, are also `null` by one with an empty part (`:(top)a//b`) where the folder before that part is there,
as git fails there. `GIT_LITERAL_PATHSPECS`,
`GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS` and `GIT_ICASE_PATHSPECS` count as for git, never for `folders`.

In a folder a sparse index holds as one entry, `pathspecs` and `folders` find what they name, as git does with
`git -c index.sparse=false`; without it git matches only the entry: the folder's own name lists all in it, a name in it nothing.

### Dispose

```ts
// The class exposes the standard disposal symbols. With a transpiler (TypeScript,
// esbuild, …) or a Node that supports the syntax, `using` auto-closes it:
using w = new Watcher({ paths: "./src", onChange }).start();
// ...auto-closed at scope exit.
// `await using` also waits until the OS resources are freed, as `await w.close()` does.
// Otherwise call w.close() (or w[Symbol.dispose]()) explicitly — the methods work on Node 22.
```

### Snapshot / since (offline change detection)

A watcher can save what it knows and a later one resume from it: the restarted watcher's first batch holds each file
created, changed or deleted since the snapshot, once (the net change: a file edited then deleted is one `delete`).

```ts
import { Watcher } from "fast-fs-hash";

const w = new Watcher({ paths: "./src", onChange });
await w.start().flush();
// …before exiting:
await w.writeSnapshot(".cache/watch.snap"); // or: const bytes = await w.writeSnapshot();
await w.close();

// …on the next run:
const next = new Watcher({ paths: "./src", onChange, snapshot: ".cache/watch.snap" }); // or snapshot: bytes
await next.start().flush(); // the first batch: what changed while nothing ran
```

`writeSnapshot()` reads no file system: it serializes the watcher's state once every change made before the call has
been delivered, so a restore reports each change made after it once (one made during the call, at least once). The
restore is folded into the walk `start()` makes anyway, and compares only the paths both watchers watch (other roots or
files are fine). A snapshot that cannot be read, is not one, or was taken with other ignore rules, `followSymlinks`, `directories` or
`gitTracked` options goes to `onError` as `ESNAPSHOT`, and the watcher starts without it. It holds inodes: restore it on the machine
that wrote it. `await w.getWatched()` lists every path the watcher watches, read the same way.

Without a running watcher, detect what changed under one root:

```ts
import { writeWatchSnapshot, getWatchEventsSince } from "fast-fs-hash";

await writeWatchSnapshot("./src", ".cache/watch.snap");
// …later, or on the next run:
const batch = await getWatchEventsSince("./src", ".cache/watch.snap"); // create/update/delete since
```

Change detection is stat-metadata based (size / mtime / inode) — more accurate than mtime-only. With
`{ alwaysStat: true }`, `getWatchEventsSince` gives each file `create` and `update` its `size` and `mtimeMs`, as the
watcher's option does.

Both calls walk the tree in one native pass, reading each entry's type, mtime, inode and size from the
directory enumeration itself rather than issuing a `stat` per file. This is the same walk the poll
backend runs on every interval, there on one native thread; on every platform but Windows, these calls, a
polling watcher's start and any call that waits for its scan (`flush()`, `writeSnapshot()`) list folders ahead on up to
three more.

<!-- WATCH_SNAPSHOT_BENCHMARKS:START -->

**writeWatchSnapshot (~5000 files):**

| Scenario                           | Mean                  | Hz       | Relative         |
| ---------------------------------- | --------------------- | -------- | ---------------- |
| native                             | 3.4 ms (3 364.9 µs)   | 297 op/s | **15.7× faster** |
| Node.js (sync, readdir + statSync) | 33.8 ms (33 804.8 µs) | 30 op/s  | **1.6× faster**  |
| Node.js (async, readdir + stat)    | 53.0 ms (52 982.7 µs) | 19 op/s  | baseline         |

**getWatchEventsSince — unchanged tree (~5000 files):**

| Scenario                       | Mean                  | Hz       | Relative        |
| ------------------------------ | --------------------- | -------- | --------------- |
| native                         | 3.7 ms (3 740.4 µs)   | 267 op/s | **9.1× faster** |
| Node.js (sync, re-walk + diff) | 34.1 ms (34 060.7 µs) | 29 op/s  | baseline        |

<!-- WATCH_SNAPSHOT_BENCHMARKS:END -->

### Live cache invalidation with `FileHashCache.watch()`

Bind a watcher to a [`FileHashCache`](#filehashcache--binary-cache-invalidation) to turn it into a
live incremental-build primitive. Changes to tracked files auto-invalidate the cache; the next
`open()` re-validates authoritatively (so a no-op save never forces a rebuild, and no file is read
twice). It's lock-safe — the cache's lock is only ever on the cache file, never on the source files,
so the watcher never contends with `open()`/`write()`.

The cache owns the watcher (one at a time) and keeps the watched set in sync with
`configure({ files })` automatically — reach it via `cache.watcher` for `pause`/`ref`, and stop with
`cache.closeWatcher()`. The watcher takes its baseline in the background, and a change made before it is taken
raises no event: so `watch()` marks every file dirty, and again once the baseline exists (`await
cache.watcher.flush()` tells when). `needsOpen` is then `true`, and the next `open()` re-stats every entry once. From
then on an `open()` stats only the files the watcher marked dirty; after `closeWatcher()`, or once the watcher has
closed on its own, every `open()` stats every entry again.

```ts
const cache = new FileHashCache({
  cachePath: ".cache/build.fsh",
  files: sourceFiles,
});
using session = await cache.open();
await session.write();

cache.watch({ onChange: () => rebuild() }); // watches the tracked set; invalidates on change
// cache.configure({ files: nextFiles }) updates the watched set automatically.
// cache.watch({ extraFiles: ["tsconfig.json"] }) also watches files outside the set.

cache.closeWatcher(); // when done
```

### Watcher options

| Option           | Type                                  | Default       | Description                                                                                                                                   |
| ---------------- | ------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `paths`          | `string \| string[]`                  | —             | Directories (recursive) and/or files to watch.                                                                                                |
| `files`          | `string[]`                            | —             | Files watched whatever the rules say, each through its own folder alone.                                                                      |
| `ignore`         | `string[]`                            | —             | Paths and globs not to watch, like @parcel/watcher.                                                                                           |
| `ignoreRules`    | `string[]`                            | —             | gitignore lines; a tree also skips `.git`, and `node_modules` outside a repo.                                                                 |
| `gitignore`      | `boolean`                             | `true`        | Read git's ignore files and config (`core.excludesFile`, `core.ignoreCase`).                                                                  |
| `env`            | `Record<string, string \| undefined>` | `process.env` | Where git's config and work trees are found, for `gitignore`, `waitForGit`, `gitState`, `gitTracked` (`HOME`, `GIT_CEILING_DIRECTORIES`...).  |
| `depth`          | `number`                              | —             | Levels of folders below each root to watch (`0`: the root's own entries).                                                                     |
| `filter`         | `(path, isDir) => boolean`            | —             | Delivers events it returns true for (still walked, watched); a throw keeps its event, the batch's first to `onError`.                         |
| `debounceMs`     | `number`                              | `30`          | Debounce window before a batch is delivered.                                                                                                  |
| `maxDebounceMs`  | `number`                              | `300`         | Hard cap on how long debouncing may delay a batch.                                                                                            |
| `leading`        | `boolean`                             | `false`       | Deliver the first change of a burst immediately, then debounce.                                                                               |
| `waitForGit`     | `boolean`                             | `false`       | Hold delivery while git holds the roots' work tree index: a checkout arrives as one batch. See below.                                         |
| `gitState`       | `boolean`                             | `false`       | Report a `"git"` event when the roots' work tree's HEAD, its branch or the index moves. See below.                                            |
| `gitTracked`     | `boolean`                             | `false`       | Watch the files git tracks that git's own ignore files ignore, as `files` are. See below.                                                     |
| `alwaysStat`     | `boolean`                             | `false`       | Give each file `create`/`update` event its `size` and `mtimeMs`. See below.                                                                   |
| `since`          | `number`                              | —             | Report at start each file modified at or after it (ms since 1970) as an `update`. See below.                                                  |
| `snapshot`       | `string \| Uint8Array`                | —             | Resume from `writeSnapshot()`'s path or bytes: report at start what changed since. See [Snapshot](#snapshot--since-offline-change-detection). |
| `normalizePaths` | `boolean`                             | `true`        | Emit forward-slash, absolute paths.                                                                                                           |
| `followSymlinks` | `boolean`                             | `false`       | Follow symlinks: every path to a file. Else a symlink is a file itself. A symlink root or member: always.                                     |
| `directories`    | `boolean`                             | `false`       | Also emit directory create/delete (`isDir`). Supported on all backends.                                                                       |
| `backend`        | `WatchBackend`                        | `"default"`   | The OS mechanism; see [Watcher backends](#watcher-backends).                                                                                  |
| `pollIntervalMs` | `number`                              | `50`          | Poll interval for the poll/fallback backend.                                                                                                  |
| `maxQueue`       | `number`                              | `4096`        | Max batches buffered for a `for await` consumer before oldest drop→overflow.                                                                  |
| `ref`            | `boolean`                             | `false`       | Keep the process alive while watching.                                                                                                        |
| `signal`         | `AbortSignal`                         | —             | Close the watcher on abort, as `close()`; already aborted, `start()` throws.                                                                  |
| `onChange`       | `(batch) => void`                     | —             | Change listener (also attachable via `.on("change", …)`).                                                                                     |
| `onError`        | `(err) => void`                       | —             | Error listener.                                                                                                                               |

Each `onChange` receives a `WatchBatch`: `{ events: { path, type, isDir }[], paths: string[], overflow: boolean }`.
There is no rename event: a file moved is a `delete` of its old path and a `create` of its new one, and so is a folder
moved, for each file in it and, with `directories`, for the folder itself. A path inside a root that changes kind (a
folder replaced by a file, or back) is a `delete` of the old kind, then a `create` of the new, so a batch may name it
twice; with `directories` off only the file's half is reported. Within one batch a file deleted and created again is
an `update`, and a folder deleted and created again reports only its files' changes.

With `alwaysStat: true`, each file `create` and `update` event also carries `size` (bytes) and `mtimeMs` (as
`fs.Stats.mtimeMs`), from the stat the watcher judged the change by, with no extra file system call: the values as of
the change, the last one when a batch merges several. A `delete` and a folder event have both `undefined`.

With `since` (milliseconds since 1970, as `Date.now()`), a tool restarted catches up: once `start()` has read the trees,
each watched file modified at or after it comes as an `update` in the first batch (`await w.start().flush()` waits for
it). Folders and files deleted meanwhile are not reported (a `snapshot` reports those), nor roots added later.

The `Watcher` can also be consumed by pulling — `for await (const batch of w)` or `await w.once("change")` —
paused/resumed (`w.pause()` / `w.resume()`, re-entrant), and started/stopped without blocking (`w.start()` /
`w.close()`, whose promise resolves once the OS resources are freed: closed during the baseline, once its walk ends).
While paused, events keep coalescing. `await w.flush()` resolves once every change made before the call has reached the
listeners, without waiting for the debounce: it delivers through a pause (which stays) and waits for an async `onChange` in
flight. Each `flush()` rescans the roots with the `"poll"` backend (re-stating each listed file rather than its folder),
and with `"fsevents"` for a root on another volume than the temp folder or when no private temp directory can be made.
With `"windows"`, a write to a file still held open (by any program, this one too) is reported once it is closed, as
Windows reports it only then: a `flush()` before does not wait for it.

A consumer that is not always listening (one restarted, or one that polls) can ask a running watcher what changed since
a point instead of rescanning: `w.clock` names every change delivered so far, and `w.changesSince(clock)` answers the
changes delivered after it, merged one per path (`create`, `update` or `delete`, as the path was before and is now; a path that changed kind gets
the old kind's `delete`, then the new kind's `create`),
with the clock to pass next. `await w.flush()` first to include every change on disk. A watcher keeps the changes only
from the first `clock` read or `changesSince` call, the last 100 000 events; a clock older than that, another watcher's or not a clock gets
`fresh: true` and no events: rescan then.

```ts
let clock = w.clock;
// ... later
await w.flush();
const { events, fresh, clock: next } = w.changesSince(clock);
clock = next;
```

With `waitForGit: true`, nothing is delivered while git holds the index of the work tree holding a root or listed file
(its `index.lock` exists, as during `git checkout`): what changed meanwhile arrives as one batch once git releases it,
at most 50 ms after (or `debounceMs`, if longer), so a listener rebuilding on changes never sees a half-switched
branch. The work tree is the innermost folder holding `.git` at or above each root, where git finds it under `env`, `gitignore` on or off (a link on the way followed as git started there does: none, or another, where it leads out of that folder, and where it leads into a repository that one, named by its real path unless the root's own path holds it, its rules applied to the root's paths as spelled; no higher than
`GIT_CEILING_DIRECTORIES`, nor onto another volume without `GIT_DISCOVERY_ACROSS_FILESYSTEM`, and none another user owns
unless `safe.directory` names it), found at `start()` and at each
change of the roots (with `gitState` or `gitTracked`, every half second as well, and a change made before `start()` ends at its end); a repository nested inside a tree is not checked. `flush()` delivers through the hold. A lock
left behind by a crashed git process holds delivery until it is removed, as it stops git itself.

With `gitState: true`, a batch also carries a `"git"` event, its `path` the work tree's top folder (`isDir` true), when
that work tree's git state moves with no file written: HEAD names another branch or commit, the branch it names moves (a
commit, a reset, `git update-ref`, loose or packed), or the index changes (a file staged or unstaged). A consumer
keeping git's answer for the tree asks git again only then. A loose or packed ref rewritten or packed with the commit it
held, and git's own index refresh (as `git status` makes), are no move; in a reftable repository a table of its shared
refs, or of the work tree's own, written or compacted is one (`git pack-refs` too). The work trees are found as for
`waitForGit`, checked every half second and at each `flush()`, so a flush delivers a move made before it; one made or
removed later (`git init`, `.git` deleted) is reported too. A root added before `start()` ends has its work tree's
state taken when the start ends. `filter` is not asked about it; `changesSince` merges a work tree's moves into
one `"git"` event.

With `gitTracked: true`, a file the index of a root's work tree tracks under the roots that git's own ignore files
ignore (`git ls-files -ci`, as `gen/` holding a file added with `git add -f`) is watched as a `files` entry is;
`ignore`, `ignoreRules` and `depth` still apply to it, and a submodule's files are not read. The index is read at
`start()` and again when it or the rules change, checked as for `gitState`: a file it starts tracking there (`git add
-f`, a checkout) is reported `create`, and one it stops tracking (`git rm --cached`, `git rm`) `delete`. A rule
change alone reports neither: a tracked file a new rule ignores, or one a rule stops ignoring, is watched before and after.

A root may come and go, and its own path is reported as any path in it is: one removed (deleted, moved away, or removed
with its parent folder) as a `delete` of each file under it, one missing at start or created again later as a `create`
of its files, watched from then on; a folder root's own `delete` and `create` come with `directories`, as any folder's.
A root that changes kind (a folder replaced by a file, or back) gets the old kind's `delete`, then the new kind's
`create`, the folder's half only with `directories`. A root replaced by one of the same kind is watched anew and
reported by what changed: a folder recreated at its path or a symlink pointed elsewhere by the files that differ, with
no event for the folder itself; a file saved by renaming over it as an `update`; a symlink root to a file as the file it
points at. A root whose folder moves while its path still reaches it (moved with a symlink left at its path, a symlink
above it re-pointed) goes on being watched, with no event. With `"fsevents"`, a folder above every root renamed, moved with a
symlink left at its path, or renamed away and back is seen on APFS at the next check of the roots (below), on another
volume at the next `flush()`, what changed under the root until then reported as created, updated or deleted; on APFS an
entry created, renamed or removed directly in that folder after the rename and before that check can hide it, and what
changed while it was away is then missed. On Windows only a root that is a symlink or junction is checked for more than
its kind (which file or folder it reaches). On a case-insensitive volume (macOS and Windows by default), spell roots and listed files as they are on disk, in case and, on macOS, in Unicode normalization
(`fs.realpathSync.native` gives that spelling): a listed file spelled otherwise misses its changes with every backend
but `"poll"`; with `"fsevents"` a file root so spelled may miss its saves, and an ignore rule spelled otherwise than on
disk may drop a save that names the file in the rule's spelling. Every backend checks each root twice a second, at each
`flush()` and at each target change. With `followSymlinks`, a symlink in a tree whose target is missing (to a folder or
a file) is checked with the roots, and so is a listed file that is such a symlink, whatever
`followSymlinks` says: once it resolves, what is behind it is reported as created and watched from then on. Of a
listed file's folder outside the trees, only the listed files are reported.

Without `followSymlinks` (the default), a symlink in a tree is a file itself, as git tracks it, whatever it points at (a
file, a folder, nothing): reported by its own metadata as `lstat` reads it (`size` and `mtimeMs` with `alwaysStat`), as
created when made, updated when pointed elsewhere (removed and made again, as `ln -sf` does) and deleted when removed;
nothing behind it is watched through it.

With `followSymlinks`, a file is reported under every path that reaches it, as `find -L` lists it: two symlinks to one
folder report its files under both. A symlink to a folder on its own path (a cycle) is not followed. Each path costs
its own entries in the baseline and its own events, so symlinks nested inside symlinked folders multiply them; a walk
of a root still reads a folder once however many symlinked paths reach it (once more when a path without a symlink
reaches it too), and kqueue opens each file once. A followed
symlink is read again when it changes itself. A change further along what it resolves through (another symlink on the
way re-pointed, a folder on its target's path renamed and made again) is always seen by `"poll"`; the other backends may
see it only at the next change of the roots.

### Watcher backends

`backend` picks the OS mechanism; `w.backend` reports the one in use. `"default"` (the default) is the platform's own:
FSEvents on macOS, inotify on Linux, ReadDirectoryChangesW on Windows, kqueue on FreeBSD, OpenBSD and DragonFly. A name
the OS cannot run falls back to `"default"`.

The environment variable `FAST_FS_HASH_WATCH_BACKEND` overrides `backend` for every watcher made while it is set, so a
user can force polling in any tool built on this watcher (a network mount, a container, WSL):
`FAST_FS_HASH_WATCH_BACKEND=poll`. It takes `default` or a backend the OS runs, case ignored; any other value (a
backend of another OS too) is ignored.

On Windows:

- A watched folder, or any folder above it, can be renamed or deleted while watched; the watcher picks it up again.
- Renaming a folder above a watched one can fail with `EPERM` for a moment: right after a change inside it (tens of
  milliseconds; `flush()` ends it), while another program holds the folder open exclusively (and up to half a second
  after), and always on volumes without oplocks (FAT, some network shares). Other Windows watchers behave the same.
- A folder another program has locked is watched again once it can be opened; what changed meanwhile is reported then.
- A root on a volume without change notifications is polled instead (an `EBACKEND` error says so).

Known limits: with `followSymlinks`, a link to the folder of a listed file outside the trees, or to a folder in it,
reports only changes directly in that folder (`"poll"` reports them all); without it, `"kqueue"` on a system that cannot
open a symlink itself (neither `O_SYMLINK` nor `O_PATH`, as on OpenBSD) does not report the symlinks in a tree.
`"kqueue"` never reports a new mtime alone (`touch -h`) on a tree's symlink that is the folder of a listed file. A root
whose notifications fail for another reason is retried twice a second, unwatched and unreported until then.

On macOS, a watcher over the home folder (or `~/Library`) should list the home's `Library/Containers` and
`Library/CloudStorage` in `ignore` (absolute: `path.join(os.homedir(), "Library", "Containers")`): even a stat inside
another app's container, or a folder a file provider (OneDrive, Dropbox) manages, makes macOS 14 and later ask the user
for access to that app's data, again at each start of the process.

A root at `/` with `"fsevents"` receives every file event of the machine. Under load macOS drops some (every fraction
of a second to a few seconds), and the watcher answers each drop by scanning every root again: give such a root
`ignoreRules` or `ignore` that leave only the folders wanted, or each drop walks the whole disk and a `flush()` waits
for it.

On a network volume (NFS, SMB) the event backends may miss the changes made from other machines; `"poll"` sees them.

| `backend`    | Where                              | Notes                                                                              |
| ------------ | ---------------------------------- | ---------------------------------------------------------------------------------- |
| `"default"`  | everywhere                         | The platform's own; recommended.                                                   |
| `"fsevents"` | macOS                              | The macOS default.                                                                 |
| `"inotify"`  | Linux                              | The Linux default.                                                                 |
| `"windows"`  | Windows                            | ReadDirectoryChangesW; the Windows default.                                        |
| `"kqueue"`   | FreeBSD, OpenBSD, DragonFly, macOS | The BSD default. On macOS an opt-in, **not recommended**: see below.               |
| `"poll"`     | everywhere                         | Periodic stat scans (`pollIntervalMs`): for network mounts with unreliable events. |

> **kqueue on macOS is not recommended.** kqueue watches a tree by opening every file and directory in it. Its
> watchers together hold at most half the process's descriptor limit; a tree needing more reports `ELIMIT` and is
> polled from then on. Use `"default"` (FSEvents) unless you have a specific reason.

With `debounceMs: 0` a change reaches `onChange` as soon as the backend reads it; a larger `debounceMs` delivers the
batch that long after its last event (`maxDebounceMs` at most after its first). Measured by
[`scripts/watch-latency.mjs`](../../scripts/watch-latency.mjs) on an Apple Silicon Mac (macOS 26, APFS), the median
from creating a file to its event is under 2 ms with `"kqueue"`, a few ms with `"fsevents"` (1.4-11 ms over runs,
varying with fseventsd's scheduling) and about half of `pollIntervalMs` with `"poll"`, against 1.5-9 ms for Node's
`fs.watch`. For a burst of 300 new files written by another process, the median burst has its last event within
5 ms of its last file with `"kqueue"`, within 14 ms with `"fsevents"` and within `pollIntervalMs` with `"poll"`;
`fs.watch` takes up to about 47 ms, by where the burst falls in libuv's 50 ms window.

### Watcher errors

`onError` receives a `WatchError` for backend problems — an `Error` subclass with a `code`:

| `code`      | Meaning                                                                                                                                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EBACKEND`  | Any other backend failure: a folder the process may not read (the message names it); a subscription that failed, after which the watcher polls the whole tree, as at `ELIMIT`.                                                |
| `ELIMIT`    | The OS watch or descriptor limit was hit (inotify's `fs.inotify.max_user_watches`, kqueue's descriptors): the watcher gives back every watch it held and polls the whole tree from then on; `watcher.backend` reads `"poll"`. |
| `ESNAPSHOT` | The `snapshot` option cannot be used (unreadable, not a snapshot, or taken with other ignore, `followSymlinks`, `directories` or `gitTracked` options): the watcher starts without it.                                        |

Each code is reported once per backend. A file or folder removed while it is being watched, or a root that does not
exist, is no error. Codes are forward-compatible: treat an unknown code as `EBACKEND`.

```ts
import { watch, WatchError } from "fast-fs-hash";

watch({
  paths: "src",
  onChange: (b) => rebuild(b.paths),
  onError: (err) => {
    if (err instanceof WatchError && err.code === "ELIMIT") {
      // Out of OS watch slots: the watcher now polls. Raising fs.inotify.max_user_watches
      // or ignoring large folders (node_modules) brings OS events back at the next start.
      console.error("watch limit reached, polling:", err.message);
    } else {
      console.error(err);
    }
  },
});
```

A change listener that throws is forwarded to `onError` as its **original** error, not wrapped in
`WatchError` — so `instanceof WatchError` distinguishes "the watcher failed" from "your handler threw".
An `onError` that itself rejects is swallowed, so error handling can never re-enter itself.

Events the OS drops (its event queue overflowing under load) are neither errors nor lost: the watcher
rescans and delivers what changed as ordinary events. `overflow: true` marks only a `for await` consumer
that fell more than `maxQueue` batches behind; see
[Snapshot / since](#snapshot--since-offline-change-detection) for resynchronizing after one.

---

## xxHash128 — Direct hashing

When you don't need a persistent cache file — or you want raw xxHash3-128 digests to
compare yourself — use the digest functions directly. `FileHashCache` uses them under the
hood, but they are fully usable on their own.

### File hashing benchmarks

<!-- HASHFILE_BENCHMARKS:START -->

**large file (~197.3 KB):**

| Scenario             | Mean              | Hz          | Throughput | Relative        |
| -------------------- | ----------------- | ----------- | ---------- | --------------- |
| native               | 0.04 ms (42.8 µs) | 23 364 op/s | 4.6 GB/s   | **6.6× faster** |
| Node.js crypto (md5) | 0.3 ms (280.6 µs) | 3 564 op/s  | 703 MB/s   | baseline        |

**medium file (~49.9 KB):**

| Scenario             | Mean              | Hz          | Throughput | Relative        |
| -------------------- | ----------------- | ----------- | ---------- | --------------- |
| native               | 0.03 ms (27.1 µs) | 36 902 op/s | 1.8 GB/s   | **4.2× faster** |
| Node.js crypto (md5) | 0.1 ms (113.6 µs) | 8 806 op/s  | 439 MB/s   | baseline        |

**small file (~1.0 KB):**

| Scenario             | Mean              | Hz          | Relative        |
| -------------------- | ----------------- | ----------- | --------------- |
| native               | 0.02 ms (21.7 µs) | 46 157 op/s | **2.8× faster** |
| Node.js crypto (md5) | 0.06 ms (60.9 µs) | 16 423 op/s | baseline        |

<!-- HASHFILE_BENCHMARKS:END -->

### Parallel file hashing (705 files)

<!-- BENCHMARKS:START -->

| Scenario             | Mean                  | Hz      | Throughput | Relative        |
| -------------------- | --------------------- | ------- | ---------- | --------------- |
| native               | 12.6 ms (12 625.2 µs) | 79 op/s | 2.0 GB/s   | **3.0× faster** |
| Node.js crypto (md5) | 38.4 ms (38 382.3 µs) | 26 op/s | 644 MB/s   | baseline        |

<!-- BENCHMARKS:END -->

### In-memory buffer hashing

<!-- HASH_BUFFER_BENCHMARKS:START -->

**64 KB buffer:**

| Scenario           | Mean              | Hz           | Throughput | Relative         |
| ------------------ | ----------------- | ------------ | ---------- | ---------------- |
| native XXH3-128    | 0.001 ms (1.5 µs) | 689 260 op/s | 45.2 GB/s  | **52.0× faster** |
| Node.js crypto md5 | 0.08 ms (75.5 µs) | 13 247 op/s  | 868 MB/s   | baseline         |

**1 MB buffer:**

| Scenario           | Mean                | Hz          | Throughput | Relative         |
| ------------------ | ------------------- | ----------- | ---------- | ---------------- |
| native XXH3-128    | 0.02 ms (22.6 µs)   | 44 291 op/s | 46.4 GB/s  | **51.9× faster** |
| Node.js crypto md5 | 1.2 ms (1 171.6 µs) | 854 op/s    | 895 MB/s   | baseline         |

<!-- HASH_BUFFER_BENCHMARKS:END -->

### Hash files

```ts
import { digestFilesParallel, hashToHex } from "fast-fs-hash";

const digest = await digestFilesParallel(["package.json", "src/index.ts", "src/utils.ts"]);
console.log("Aggregate:", hashToHex(digest));
```

Sequential variant (feeds files into a single running hash):

```ts
import { digestFilesSequential, hashToHex } from "fast-fs-hash";

const digest = await digestFilesSequential(["package.json", "src/index.ts"]);
console.log(hashToHex(digest));
```

### Hash a single file

```ts
import { digestFile, hashToHex } from "fast-fs-hash";

const digest = await digestFile("package.json");
console.log(hashToHex(digest));
```

### Hex string convenience

```ts
import { digestFileToHex, digestFilesToHexArray } from "fast-fs-hash";

// Single file → 32-char hex string
const hex = await digestFileToHex("package.json");

// Multiple files in parallel → per-file hex strings
const hexes = await digestFilesToHexArray(["src/a.ts", "src/b.ts"], 8);
```

| Function                                                    | Description                                                             |
| ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| `digestFileToHex(path, throwOnError?)`                      | Hash a file → 32-char hex string. Wrapper around digestFile + hashToHex |
| `digestFilesToHexArray(paths, concurrency?, throwOnError?)` | Hash files in parallel → per-file hex strings. Default concurrency 8    |

### Hash buffers and strings

```ts
import { digestBuffer, digestString } from "fast-fs-hash";

const d1 = digestBuffer(myBuffer);
const d2 = digestString("hello world");
console.log(d2.toString("hex"));
```

Range variant hashes a slice: `digestBufferRange(input, offset, length?)`.

### Zero-allocation `…To` variants

Every `digest*` function has a `…To` sibling that writes the 16-byte digest into
a caller-provided `out` buffer (at `outOffset`, default 0) instead of allocating
a fresh `Buffer`, and returns `out`. Use these on hot paths to avoid per-call
allocation — e.g. packing many digests into one large buffer.

```ts
import { digestBufferTo, digestFileTo } from "fast-fs-hash";

const out = Buffer.allocUnsafe(32);
digestBufferTo(a, out, 0); // first 16 bytes
digestBufferTo(b, out, 16); // next 16 bytes
await digestFileTo("package.json", out, 0); // async file variant
```

| Function                                                          | Writes into `out` the digest of…             |
| ----------------------------------------------------------------- | -------------------------------------------- |
| `digestBufferTo(input, out, outOffset?)`                          | a whole buffer                               |
| `digestBufferRangeTo(input, offset, length, out, outOffset?)`     | a buffer slice                               |
| `digestStringTo(input, out, outOffset?)`                          | a UTF-8 string                               |
| `digestFileTo(path, out, outOffset?, throwOnError?)`              | a file (async)                               |
| `digestFilesSequentialTo(paths, out, outOffset?, throwOnError?)`  | files hashed sequentially (async)            |
| `digestFilesParallelTo(paths, out, outOffset?, concurrency?, …?)` | files hashed in parallel, aggregated (async) |

### Streaming class

For combining file hashes with extra data (config, environment, etc.):

```ts
import { XxHash128Stream } from "fast-fs-hash";

const h = new XxHash128Stream();
h.addString("my-config-v2");
await h.addFiles(["src/index.ts", "src/utils.ts"]);
console.log(h.digest().toString("hex"));
```

**Busy guard:** Async methods (`addFile`, `addFiles`, `addFilesParallel`) mark the instance
as busy while the native worker thread is processing. During this time, calling any
synchronous method or starting another async operation will throw an error. Always `await`
each async call before invoking another method. Use the `busy` getter to check:

```ts
const h = new XxHash128Stream();
const promise = h.addFile("large.bin");
console.log(h.busy); // true — async operation in flight
// h.addString("oops"); // would throw!
await promise;
console.log(h.busy); // false — safe to use again
```

**Seeding:** `new XxHash128Stream(seedLow?, seedHigh?)` seeds the hash with two
32-bit halves (default `0`); the current seed is exposed via the `seedLow` /
`seedHigh` fields.

**Full method list:**

| Method                                      | Description                                                         |
| ------------------------------------------- | ------------------------------------------------------------------- |
| `addBuffer(input)`                          | Feed a whole buffer (sync)                                          |
| `addBufferRange(input, offset, length?)`    | Feed a buffer slice (sync)                                          |
| `addString(input)`                          | Feed a UTF-8 string (sync)                                          |
| `addFile(path, throwOnError?)`              | Read and feed a file (async)                                        |
| `addFiles(paths, throwOnError?)`            | Read and feed files sequentially (async)                            |
| `addFilesParallel(paths, concurrency?, …?)` | Read and feed files in parallel (async)                             |
| `digest()`                                  | Finalize → 16-byte `Buffer` (does not consume state)                |
| `digestTo(out, outOffset?)`                 | Finalize into a caller-provided buffer (zero-alloc), returns `out`  |
| `reset(seedLow?, seedHigh?)`                | Reset to empty, optionally reseed — reuse the instance              |
| `clone()`                                   | Deep-copy the current hashing state into a new independent instance |
| `XxHash128Stream.hash(input)` _(static)_    | One-shot digest of a buffer or string                               |

The class also mirrors the standalone functions as statics (`XxHash128Stream.digestBuffer`, `.digestFile`, `.digestFilesParallelTo`, …). The `IXxHash128Functions` type describes this shared surface.

---

## LZ4 Block Compression

fast-fs-hash exposes the [LZ4](https://github.com/lz4/lz4) block compression API used internally
for the cache file format. Both synchronous and asynchronous (pool-thread) variants are available.

LZ4 block format does **not** embed the uncompressed size — the caller must store it alongside the
compressed data and pass it to the decompression function.

<!-- LZ4_BENCHMARKS:START -->

**compress 64 KB:**

| Scenario                | Ratio | Mean              | Hz           | Throughput | Relative        |
| ----------------------- | ----- | ----------------- | ------------ | ---------- | --------------- |
| native LZ4              | 0.7%  | 0.003 ms (3.1 µs) | 327 294 op/s | 21.4 GB/s  | **8.7× faster** |
| Node.js deflate level=1 | 1.0%  | 0.03 ms (26.6 µs) | 37 611 op/s  | 2.5 GB/s   | baseline        |

**decompress 64 KB:**

| Scenario        | Mean              | Hz           | Throughput | Relative        |
| --------------- | ----------------- | ------------ | ---------- | --------------- |
| native LZ4      | 0.003 ms (3.2 µs) | 313 523 op/s | 20.5 GB/s  | **3.3× faster** |
| Node.js deflate | 0.01 ms (10.4 µs) | 96 340 op/s  | 6.3 GB/s   | baseline        |

**compress 1 MB:**

| Scenario                | Ratio | Mean              | Hz          | Throughput | Relative        |
| ----------------------- | ----- | ----------------- | ----------- | ---------- | --------------- |
| native LZ4              | 0.4%  | 0.04 ms (35.8 µs) | 27 941 op/s | 29.3 GB/s  | **9.8× faster** |
| Node.js deflate level=1 | 0.7%  | 0.4 ms (352.4 µs) | 2 838 op/s  | 3.0 GB/s   | baseline        |

**decompress 1 MB:**

| Scenario        | Mean              | Hz          | Throughput | Relative        |
| --------------- | ----------------- | ----------- | ---------- | --------------- |
| native LZ4      | 0.03 ms (31.7 µs) | 31 553 op/s | 33.1 GB/s  | **3.0× faster** |
| Node.js deflate | 0.09 ms (93.7 µs) | 10 667 op/s | 11.2 GB/s  | baseline        |

<!-- LZ4_BENCHMARKS:END -->

```ts
import { lz4CompressBlock, lz4DecompressBlock, lz4CompressBound } from "fast-fs-hash";

const input = Buffer.from("Hello, LZ4!");
const compressed = lz4CompressBlock(input);
const decompressed = lz4DecompressBlock(compressed, input.length);
console.log(decompressed.toString()); // "Hello, LZ4!"
```

### LZ4 API

| Function                                                                                           | Description                                                                          |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `lz4CompressBlock(input, offset?, length?)`                                                        | Sync compress → new Buffer                                                           |
| `lz4CompressBlockTo(input, output, outputOffset?, inputOffset?, inputLength?)`                     | Sync compress into pre-allocated buffer → bytes written                              |
| `lz4CompressBlockAsync(input, offset?, length?)`                                                   | Async compress on pool thread → Promise\<Buffer\>                                    |
| `lz4DecompressBlock(input, uncompressedSize, offset?, length?)`                                    | Sync decompress → new Buffer                                                         |
| `lz4DecompressBlockTo(input, uncompressedSize, output, outputOffset?, inputOffset?, inputLength?)` | Sync decompress into pre-allocated buffer → bytes written                            |
| `lz4DecompressBlockAsync(input, uncompressedSize, offset?, length?)`                               | Async decompress on pool thread → Promise\<Buffer\>                                  |
| `lz4CompressBound(inputSize)`                                                                      | Max compressed size for pre-allocation                                               |
| `lz4ReadAndCompress(path)`                                                                         | Read a file and LZ4-compress it on pool thread → `Promise<{data, uncompressedSize}>` |
| `lz4DecompressAndWrite(compressedData, uncompressedSize, path)`                                    | Decompress and write to file on pool thread (creates dirs) → `Promise<boolean>`      |

> **Note:** LZ4 block compression supports inputs up to ~1.9 GiB (`LZ4_MAX_INPUT_SIZE = 0x7E000000`).
> `lz4ReadAndCompress` caps the source file at 512 MiB; `lz4DecompressAndWrite` caps
> `uncompressedSize` at 256 MiB.

### Read and compress a file

`lz4ReadAndCompress` reads a file and LZ4-block-compresses it in a single pool-thread operation —
no JS-thread I/O, no intermediate Buffer allocation visible to the event loop.

```ts
import { lz4ReadAndCompress, lz4DecompressAndWrite, lz4DecompressBlock } from "fast-fs-hash";

const { data, uncompressedSize } = await lz4ReadAndCompress("large-file.bin");
console.log(`Compressed ${uncompressedSize} → ${data.length} bytes`);

// Decompress back to a file (creates parent directories if needed)
await lz4DecompressAndWrite(data, uncompressedSize, "restored-file.bin");

// Or decompress to a buffer in memory
const original = lz4DecompressBlock(data, uncompressedSize);
```

---

## File Comparison

Compare two files for byte-equality asynchronously on a native pool thread. Opens both files,
compares sizes via `fstat`, then reads in lockstep chunks with `memcmp`. Returns `false` if
either file cannot be opened/read or if sizes differ — never throws.

<!-- FILES_EQUAL_BENCHMARKS:START -->

**equal files (~49.9 KB):**

| Scenario                           | Mean              | Hz          | Throughput | Relative        |
| ---------------------------------- | ----------------- | ----------- | ---------- | --------------- |
| native                             | 0.04 ms (43.0 µs) | 23 265 op/s | 1.2 GB/s   | **2.5× faster** |
| Node.js (fs.open + read + compare) | 0.1 ms (108.8 µs) | 9 192 op/s  | 459 MB/s   | baseline        |

**equal files (~197.3 KB):**

| Scenario                           | Mean              | Hz          | Throughput | Relative        |
| ---------------------------------- | ----------------- | ----------- | ---------- | --------------- |
| native                             | 0.05 ms (52.1 µs) | 19 209 op/s | 3.8 GB/s   | **2.9× faster** |
| Node.js (fs.open + read + compare) | 0.2 ms (151.9 µs) | 6 583 op/s  | 1.3 GB/s   | baseline        |

**different content, same size (~49.9 KB):**

| Scenario                           | Mean              | Hz          | Throughput | Relative        |
| ---------------------------------- | ----------------- | ----------- | ---------- | --------------- |
| native                             | 0.04 ms (41.0 µs) | 24 383 op/s | 1.2 GB/s   | **2.6× faster** |
| Node.js (fs.open + read + compare) | 0.1 ms (104.6 µs) | 9 561 op/s  | 477 MB/s   | baseline        |

**different sizes (early exit):**

| Scenario                           | Mean              | Hz          | Relative        |
| ---------------------------------- | ----------------- | ----------- | --------------- |
| native                             | 0.04 ms (38.7 µs) | 25 851 op/s | **2.3× faster** |
| Node.js (fs.open + read + compare) | 0.09 ms (89.8 µs) | 11 131 op/s | baseline        |

<!-- FILES_EQUAL_BENCHMARKS:END -->

```ts
import { filesEqual } from "fast-fs-hash";

if (await filesEqual("output.bin", "expected.bin")) {
  console.log("Files are identical");
} else {
  console.log("Files differ (or one doesn't exist)");
}
```

| Function                       | Description                                                   |
| ------------------------------ | ------------------------------------------------------------- |
| `filesEqual(pathA, pathB)`     | Async byte-equality check on pool thread → `Promise<boolean>` |
| `filesEqualSync(pathA, pathB)` | The same, blocking the JS thread → `boolean`                  |

---

## Values Kept per File

`FileValueCache` keeps a value derived from a file (a parse, an id, a line map) and computes it again only when the
file's size, mtime, ctime or inode changes. A kept value costs one `stat`, or none when
the caller gives the `Stats` it has just asked for as a third argument. The values are held in memory, and between runs
in a file when you name one.

```ts
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { FileValueCache } from "fast-fs-hash";

const configs = new FileValueCache<Config>({ maxFiles: 1000 });

const config = await configs.get("app.json", async (path) => JSON.parse(await readFile(path, "utf8")));
const same = configs.getSync("app.json", (path) => JSON.parse(readFileSync(path, "utf8")));
```

- Use one cache per kind of value: a path has one value, whichever `compute` made it.
- Calls of `get` made at once share one `compute`. One made after the file changed starts its own.
- The `Stats` given must be from `stat`, not `lstat`, and just asked for: with ones older than a change, the call may
  give the value from before it, and where a link was led elsewhere and back since, later calls that other file's.
- A `compute` that throws or rejects keeps nothing. A value whose file changed while it was computed is not given again
  (a link, or a folder above, led elsewhere and back meanwhile is not noticed).
- A file changed within the last 50 ms (3 s on a volume with whole-second times), or whose time is ahead of the clock,
  could change again and keep its stat: its value is returned, not kept.
- For a missing file `compute` still runs, and may throw or return what stands for "none"; that is not kept.
- `compute` must read the file itself, and must not wait for a `get` that waits for it (a cycle of imports).
- `maxFiles` (default 10,000) bounds what is held; the file asked longest ago is dropped first.

### Between runs

```ts
const imports = new FileValueCache<string[]>({
  disk: { file: "node_modules/.cache/imports.json", version: "parser 3" },
});

const found = imports.getSync("/src/app.ts", (path) => importsOf(readFileSync(path, "utf8")));

imports.saveSync();
```

- The constructor reads the file; only `saveSync` writes it, never the process's exit. It writes nothing when no value
  was kept since.
- Values saved under another `version` are dropped. Change it with whatever the values depend on beside their files.
- Values are saved as JSON: they must be what JSON gives back unchanged. `undefined` is not saved.
- A file that is missing, cut, not JSON, of another format or version, or with a malformed row is read as empty, never an
  error. A letter altered inside a value is not noticed.
- `saveSync` throws the system's error when it cannot write, and JSON's own for a value JSON refuses (a `BigInt`, a
  cycle). The file then stays as it was, and the values stay held.
- The file is replaced whole by a rename. When two processes save, the last one's values stay.
- Its missing folders are made. `disk: { …, makeFolders: false }` makes `saveSync` throw `ENOENT` instead, for a folder
  another process may have removed.
- All the values held are saved, those not asked for in this run too, so values of deleted files stay until `maxFiles`
  drops them. Give `maxFiles` twice the count of the files a run asks for: at just the count, one new file can make the
  whole pass compute again.
- The order the files were asked in is saved with a new value alone. After runs that kept nothing new, an older order
  decides what `maxFiles` drops.
- Files are kept by the path as given: use absolute paths when runs start in different folders.

To know between runs whether a set of files changed, use [`FileHashCache`](#filehashcache--binary-cache-invalidation).

---

## Atomic File Writes

Write a file whole or not at all: a process that stops, or a machine that loses power, in the middle leaves the old
file or the new one, never an empty or a cut one, and no reader meets a partial file.

```ts
import { writeFileAtomic, writeFileAtomicSync } from "fast-fs-hash";

await writeFileAtomic("dist/index.js", code);

// as a process ends, readable by its user alone
writeFileAtomicSync("settings.json", JSON.stringify(settings), { mode: 0o600 });
```

| Function                                    | Description                                               |
| ------------------------------------------- | --------------------------------------------------------- |
| `writeFileAtomic(path, data, options?)`     | On the thread pool → `Promise<boolean>`: whether it wrote |
| `writeFileAtomicSync(path, data, options?)` | The same, blocking the JS thread → `boolean`              |

| Option          | Default        | Description                                                                       |
| --------------- | -------------- | --------------------------------------------------------------------------------- |
| `onlyIfChanged` | `true`         | Write nothing when the file already holds these bytes; `false` always replaces it |
| `mode`          | the file's own | Permissions, set exactly, on a file already there too. Ignored on Windows         |
| `newMode`       | any new file's | Permissions of a new file alone, set exactly; unused where `mode` is given        |
| `flush`         | `true`         | Order the bytes on the disk before the rename; `false` for a cache, see below     |
| `makeFolders`   | `true`         | Make the missing parent folders; `false` throws `ENOENT` instead                  |

A file that already holds the bytes keeps its **mtime**, which a watcher, a test runner and a reader's own reload key
on; the call then costs one read and gives `false`. A `mode` that differs is still set. Pass `onlyIfChanged: false`
where the new mtime is the point, as for a stamp.

**A failure throws** the system's error, with its `code` (`"EACCES"`, `"ENOSPC"`, …), `errno`, `syscall` and `path`,
and leaves no temp file.

The bytes go to a temp file **beside** the target (missing parent folders are made, unless `makeFolders: false`), are
put in order on the disk before the rename, and the temp is renamed over the target.

- The rename itself is not waited for: right after a power cut the file may still be the old one, whole. Its bytes are,
  on Linux, FreeBSD and Windows; macOS only puts them in order.
- The order costs several times the write of a small file. With `flush: false` there is none, for a cache or what can be
  made again: a process that stops still leaves the file whole, a power cut or a system crash may leave it empty or cut.
- A file that already holds the bytes is not put in order: whoever wrote it did that, or did not.
- A crash in the middle may leave the temp file, `<name>.<8 hex digits>.tmp` (a long name cut), which nothing removes.
- A file's set-user-ID and set-group-ID bits are kept only while its owner and its group stay the same: the new file
  belongs to who writes it.
- On POSIX a link to a file is kept and its target replaced; a link to anything else, or to nothing, is replaced by the
  file. On Windows every link is replaced.

`data` may be a string (written as UTF-8), a `Buffer`, any typed array, a `DataView`, or an `ArrayBuffer`. It is
copied before `writeFileAtomic` returns, so the caller may reuse the buffer immediately.

---

## Clone a Tree

Copy a file, a symbolic link or a folder with all it holds to a path that does not exist yet. The copy
appears there at once, complete; when anything fails, nothing does.

```ts
import { cloneTree } from "fast-fs-hash";

const { skipped } = await cloneTree("project", "backup/project");

// without the folders of that name, at every depth
await cloneTree("project", "backup/sources", { exclude: "node_modules" });
```

| Function                            | Description                                                               |
| ----------------------------------- | ------------------------------------------------------------------------- |
| `cloneTree(from, to, options?)`     | Copy on the pool threads → `Promise<CloneTreeResult>`                     |
| `cloneTreeSync(from, to, options?)` | The same, blocking the JS thread; throws what the other form rejects with |

| Option        | Default | Description                                                                                                                                                                                                                                                  |
| ------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `exclude`     | —       | Glob(s) of names left out at every depth, with all they hold. `from` itself is never matched                                                                                                                                                                 |
| `copyOnWrite` | —       | Unset: files share their disk blocks with the source until one is written, where the file system can (APFS, Btrfs, XFS, ReFS), else their bytes are copied. `true`: required, the call fails where a file cannot. `false`: never, every byte is written anew |
| `live`        | `false` | `true`: `from` may change during the copy, below                                                                                                                                                                                                             |

- **Kept:** permissions, access and modification times, the holes of a sparse file, symbolic links as links with their
  exact text, and hard links between names of the tree. On macOS also extended attributes, access control lists and the
  hidden flag; on Linux the `user.*` attributes and POSIX access control lists.
- **Not kept:** the owner (the copy is yours), so nor a file's set-user-id and set-group-id bits. On macOS the locked
  flags, and list entries the source inherited: the copy inherits its own from the folder of `to`, as with `cp -p`. On
  Linux file capabilities and the `security.*` and `trusted.*` attributes.
- **No link is followed,** `from` itself included: what it leads to is neither read nor changed.
- **Sockets, pipes and devices** are left out; `skipped` lists their absolute paths.
- A file system mounted inside `from` is copied too. Missing parent folders of `to` are made.

A failure has the `code`, `path` (what failed) and `dest` of node's `fs` errors:

| `code`             | When                                                                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EEXIST`           | `to` exists, if only as a dangling link. It is left as it is, also when it came during the copy                                                                                                           |
| `EINVAL`           | `to` is inside `from`, or `from` is a socket, a pipe or a device                                                                                                                                          |
| `EBUSY`            | a file or folder of `from` was changed during its copy, without `live`                                                                                                                                    |
| `EACCES`           | something in `from` cannot be read, or the folder of `to` takes no new entry (`EPERM` on Windows)                                                                                                         |
| `EXDEV`, `ENOTSUP` | `copyOnWrite: true` on files that cannot share blocks; always on Windows and FreeBSD, which do not tell. On Windows also `copyOnWrite: false` on a volume that may share them unasked (ReFS, a Dev Drive) |

An empty path, or one holding a NUL, throws a `TypeError`.

**A folder in use.** A build or an editor at work in `from` makes the copy fail with `EBUSY`. With `live: true` each
entry is copied as it is met, so the copy may mix moments: right for a snapshot to look at or work in, not for a source
deleted afterwards.

```ts
await cloneTree("project", "scratch/project", { live: true, exclude: "node_modules" });
```

- A file being written is copied as its bytes stand, perhaps half-written, up to the size it had when opened (64 MiB
  for an empty one), with the time it had before.
- An entry deleted, or replaced by one of another kind, between its listing and its copy is left out; one that comes
  meanwhile may be. No link is followed, one put there meanwhile included.
- A file of several names that is written between their copies becomes files apart (not told on Windows), and links that
  share a file become links of their own.
- Everything else fails as without it: an entry that cannot be read, a full disk, and `from` itself being gone or of
  another kind when it is opened, or for a folder gone or replaced by the end (`ENOENT`).
- On Windows a file its writer lets nobody read fails too, and on a volume that keeps a deleted entry until its last
  user closes it (FAT, some shares) so does one still held open (`EPERM`).
- On APFS the one call is tried first; when entries came or went meanwhile, the folder is copied again, entry by entry.

On APFS, where one system call clones a whole folder, a file rewritten in place during that call is not noticed: its copy
holds the old bytes, the new ones, or some of each. Elsewhere, and entry by entry, it fails with `EBUSY` unless `live`.

The copy is made beside `to` as `.fsh-<16 hex digits>.tmp` and then renamed. A process killed meanwhile, or ended by
`process.exit()`, leaves it there: one that no longer grows is safe to delete.

On APFS a folder is cloned in one system call: 20,000 small files took 0.34 s, against 3.3 s for `cp -Rc` and 4.3 s for
`fs.cpSync`. With `exclude` or `copyOnWrite: false`, and for a folder holding a socket, a pipe, a mounted file system, a
locked entry or an access control list, or copied into one whose list is inherited, it is copied entry by entry on
several threads: 2.1 s on the same files, 3.6 s by their bytes.

Where the file system cannot rename without replacing (FreeBSD, FAT, NFS), an empty folder made at `to` at the very moment
a copied folder is put there can still be replaced, and where it has no hard links either (FAT) a file.

---

## Find Project Root

Walk the parent chain from a start path and locate project markers in a single pass: `.git`,
`package.json`, `tsconfig.json`, and `node_modules/`. Reports `nearest*` (first hit walking up)
and `root*` (last hit, bounded by the enclosing `.git`) for each marker, plus `gitRoot` and
`gitSuperRoot` for submodule/worktree awareness.

The walk stops at the filesystem root, the user's home directory (or any ancestor of it), an
optional `stopPath`, and a depth cap of 128 (symlink-loop defense). Tolerant of missing paths —
if `startPath` doesn't exist, the walk begins from its longest existing ancestor and missing
markers are returned as `null` rather than thrown.
Symlinks and junctions in the start path, `stopPath` and the home directory are resolved, so the paths
returned name the folders they point at, spelled as `fs.realpathSync.native` spells them; a start path
that does not exist is walked from its longest existing ancestor, resolved the same way (a `..` or a link
on the way included). A relative start path or `stopPath` is resolved against the working directory at the
call.

<!-- FIND_PROJECT_ROOT_BENCHMARKS:START -->

**shallow (3 levels deep):**

| Scenario                    | Mean              | Hz          | Relative        |
| --------------------------- | ----------------- | ----------- | --------------- |
| native (sync)               | 0.03 ms (29.8 µs) | 33 547 op/s | **9.0× faster** |
| native (async)              | 0.04 ms (39.1 µs) | 25 556 op/s | **6.9× faster** |
| Node.js (sync, fs.statSync) | 0.1 ms (120.3 µs) | 8 311 op/s  | **2.2× faster** |
| Node.js (async, fs.stat)    | 0.3 ms (268.4 µs) | 3 726 op/s  | baseline        |

**deep (12 levels deep):**

| Scenario                    | Mean              | Hz          | Relative         |
| --------------------------- | ----------------- | ----------- | ---------------- |
| native (sync)               | 0.07 ms (67.5 µs) | 14 808 op/s | **10.6× faster** |
| native (async)              | 0.08 ms (77.4 µs) | 12 923 op/s | **9.2× faster**  |
| Node.js (sync, fs.statSync) | 0.3 ms (339.0 µs) | 2 950 op/s  | **2.1× faster**  |
| Node.js (async, fs.stat)    | 0.7 ms (713.8 µs) | 1 401 op/s  | baseline         |

**missing start path (tolerant fallback):**

| Scenario                    | Mean              | Hz          | Relative        |
| --------------------------- | ----------------- | ----------- | --------------- |
| native (sync)               | 0.06 ms (57.3 µs) | 17 451 op/s | **2.5× faster** |
| Node.js (sync, fs.statSync) | 0.1 ms (142.6 µs) | 7 015 op/s  | baseline        |

<!-- FIND_PROJECT_ROOT_BENCHMARKS:END -->

```ts
import { findProjectRoot, findProjectRootSync } from "fast-fs-hash";

// Sync (recommended for startup-time / build-tool use)
const info = findProjectRootSync(import.meta.dirname);
console.log(info.gitRoot, info.rootPackageJson, info.nearestTsconfigJson);

// Async — runs on the native thread pool, useful on cold or networked filesystems
const info2 = await findProjectRoot("/some/deep/file.ts");

// Optional stopPath: halt when the walker reaches this directory (or any ancestor of it)
const info3 = findProjectRootSync(start, "/workspace");
```

| Function                                   | Description                                                  |
| ------------------------------------------ | ------------------------------------------------------------ |
| `findProjectRootSync(startPath, stopPath)` | Walk parent chain for project markers (sync) → `ProjectRoot` |
| `findProjectRoot(startPath, stopPath)`     | Walk parent chain on pool thread → `Promise<ProjectRoot>`    |

The returned `ProjectRoot` object has these fields (each `string | null`):

| Field                 | Description                                                                    |
| --------------------- | ------------------------------------------------------------------------------ |
| `gitRoot`             | Innermost `.git` (dir or file). Matches `git rev-parse --show-toplevel`.       |
| `gitSuperRoot`        | Outermost `.git` _directory_. Non-null only in submodules / nested worktrees.  |
| `nearestPackageJson`  | First `package.json` walking up.                                               |
| `rootPackageJson`     | Last `package.json` walking up, bounded by `gitRoot`.                          |
| `nearestTsconfigJson` | First `tsconfig.json` walking up.                                              |
| `rootTsconfigJson`    | Last `tsconfig.json` walking up, bounded by `gitRoot`.                         |
| `nearestNodeModules`  | First `node_modules/` directory walking up (also detects when started inside). |
| `rootNodeModules`     | Last `node_modules/` walking up, bounded by `gitRoot`.                         |

---

## Find Nearest Project Files

A trimmed-down sibling of [`findProjectRoot`](#find-project-root) that finds only the
**nearest** `package.json`, `tsconfig.json`, and `node_modules/` and exits the walk as soon
as all three are populated. No `.git` probe, no `gitRoot` boundary, no `root*` fields —
faster than `findProjectRoot` when callers don't need them.

The walk stops at the filesystem root, the user's home directory (or any ancestor of it), an
optional `stopPath`, and a depth cap of 128. Tolerant of missing paths — missing fields are
returned as `null` rather than throwing.
Symlinks and junctions in the start path, `stopPath` and the home directory are resolved, so the paths
returned name the folders they point at, spelled as `fs.realpathSync.native` spells them; a start path
that does not exist is walked from its longest existing ancestor, resolved the same way (a `..` or a link
on the way included). A relative start path or `stopPath` is resolved against the working directory at the
call.

<!-- FIND_NEAREST_PROJECT_FILES_BENCHMARKS:START -->

**shallow (3 levels deep):**

| Scenario                    | Mean              | Hz          | Relative        |
| --------------------------- | ----------------- | ----------- | --------------- |
| native (sync)               | 0.01 ms (14.8 µs) | 67 364 op/s | **8.8× faster** |
| native (async)              | 0.02 ms (24.7 µs) | 40 469 op/s | **5.3× faster** |
| Node.js (sync, fs.statSync) | 0.06 ms (58.8 µs) | 16 999 op/s | **2.2× faster** |
| Node.js (async, fs.stat)    | 0.1 ms (130.3 µs) | 7 672 op/s  | baseline        |

**deep (12 levels deep):**

| Scenario                    | Mean              | Hz          | Relative         |
| --------------------------- | ----------------- | ----------- | ---------------- |
| native (sync)               | 0.04 ms (44.3 µs) | 22 549 op/s | **10.6× faster** |
| native (async)              | 0.05 ms (52.1 µs) | 19 186 op/s | **9.0× faster**  |
| Node.js (sync, fs.statSync) | 0.2 ms (232.2 µs) | 4 306 op/s  | **2.0× faster**  |
| Node.js (async, fs.stat)    | 0.5 ms (471.4 µs) | 2 121 op/s  | baseline         |

**missing start path (tolerant fallback):**

| Scenario                    | Mean              | Hz          | Relative        |
| --------------------------- | ----------------- | ----------- | --------------- |
| native (sync)               | 0.04 ms (36.1 µs) | 27 663 op/s | **2.2× faster** |
| Node.js (sync, fs.statSync) | 0.08 ms (77.8 µs) | 12 846 op/s | baseline        |

<!-- FIND_NEAREST_PROJECT_FILES_BENCHMARKS:END -->

```ts
import { findNearestProjectFiles, findNearestProjectFilesSync } from "fast-fs-hash";

// Sync (recommended for startup-time / build-tool use)
const info = findNearestProjectFilesSync(import.meta.dirname);
console.log(info.packageJson, info.tsconfigJson, info.nodeModules);

// Async — runs on the native thread pool
const info2 = await findNearestProjectFiles("/some/deep/file.ts");

// Optional stopPath: halt when the walker reaches this directory (or any ancestor of it)
const info3 = findNearestProjectFilesSync(start, "/workspace");
```

| Function                                           | Description                                                          |
| -------------------------------------------------- | -------------------------------------------------------------------- |
| `findNearestProjectFilesSync(startPath, stopPath)` | Walk parent chain for nearest markers (sync) → `NearestProjectFiles` |
| `findNearestProjectFiles(startPath, stopPath)`     | Walk parent chain on pool thread → `Promise<NearestProjectFiles>`    |

The returned `NearestProjectFiles` object has these fields (each `string | null`):

| Field          | Description                                                                    |
| -------------- | ------------------------------------------------------------------------------ |
| `packageJson`  | First `package.json` walking up.                                               |
| `tsconfigJson` | First `tsconfig.json` walking up.                                              |
| `nodeModules`  | First `node_modules/` directory walking up (also detects when started inside). |

---

## Find Nearest File

Walk up the parent chain looking for named files, and optionally **read the winner in the same
walk** — one native pass instead of a walk followed by an `open` of a path the walker just had in
hand. The typical use is locating the nearest `package.json` / config file from a deep source path.

```ts
import { findNearestFile, findNearestFileSync } from "fast-fs-hash";

const { path, content } = await findNearestFile(dir, "package.json", { read: true });
const pkg = content ? JSON.parse(content.toString("utf8")) : undefined;

// Several names, in priority order — the first that exists at a level wins.
const cfg = findNearestFileSync(dir, ["vite.config.ts", "vite.config.js"]);
```

| Function                                          | Description                                        |
| ------------------------------------------------- | -------------------------------------------------- |
| `findNearestFile(startPath, names, options?)`     | Walk up on a pool thread → `Promise<NearestFile>`  |
| `findNearestFileSync(startPath, names, options?)` | Blocking variant — tens of µs on a warm filesystem |

`names` is a single name or an array in priority order. `options`:

| Option     | Type      | Default | Description                                                         |
| ---------- | --------- | ------- | ------------------------------------------------------------------- |
| `stopPath` | `string`  | —       | Stop at this directory (or any strict ancestor) without probing it. |
| `read`     | `boolean` | `false` | Also return the matched file's bytes, read during the same walk.    |

`NearestFile` is `{ path: string | null; content: Buffer | null }`. `path` is `null` when nothing
matched. `content` is non-`null` only when `read` was requested **and** the read succeeded — a match
that could not be read (permission, over 64 MiB, deleted mid-walk) gives a non-`null` `path` with a
`null` `content`, so the two are worth checking separately.

The walk stops at the filesystem root, the user's home directory, or `stopPath`, whichever comes
first. A `startPath` that doesn't exist begins at its longest existing ancestor rather than throwing.
Symlinks and junctions in the start path, `stopPath` and the home directory are resolved, so the paths
returned name the folders they point at, spelled as `fs.realpathSync.native` spells them; a start path
that does not exist is walked from its longest existing ancestor, resolved the same way (a `..` or a link
on the way included). A relative start path or `stopPath` is resolved against the working directory at the
call.

---

## Count Files

Count the entries in a directory on the native thread pool — faster than `fs.readdir`, which always
materializes the full entry array (and allocates a `Dirent` per entry with `withFileTypes`) even when
you only want a number. The native scanner reads each entry's type straight from the directory read
(no per-entry `stat` on the common path), applies the extension/glob filters inline, and can stop
early once `max` is reached.

By default **every** entry is counted — files, directories, symlinks, and hidden entries, exactly like
`readdir`. Pass `onlyFiles` to count just regular files, `skipHidden` to drop dot-prefixed names, and
`recursive` to descend the tree. On macOS the default (count everything, one level, unfiltered) skips
enumeration entirely — it reads the count straight from directory metadata via `getattrlist` in O(1).
Tolerant — a missing or unreadable directory contributes `0` rather than throwing. Pass an array of
directories to sum their counts in a single scan (sharing one `max` budget).

<!-- COUNT_FILES_BENCHMARKS:START -->

**flat directory, files only (5000):**

| Scenario                               | Mean                | Hz       | Relative        |
| -------------------------------------- | ------------------- | -------- | --------------- |
| native (sync)                          | 1.2 ms (1 242.7 µs) | 805 op/s | **1.7× faster** |
| native (async)                         | 1.3 ms (1 271.8 µs) | 786 op/s | **1.6× faster** |
| Node.js (async, readdir withFileTypes) | 2.0 ms (1 972.5 µs) | 507 op/s | **1.0× faster** |
| Node.js (sync, readdir withFileTypes)  | 2.1 ms (2 066.5 µs) | 484 op/s | baseline        |

**recursive tree, files only (~5000):**

| Scenario                           | Mean                  | Hz       | Relative        |
| ---------------------------------- | --------------------- | -------- | --------------- |
| native (async)                     | 2.2 ms (2 203.2 µs)   | 454 op/s | **8.7× faster** |
| native (sync)                      | 2.2 ms (2 216.5 µs)   | 451 op/s | **8.6× faster** |
| Node.js (async, readdir recursive) | 3.6 ms (3 613.6 µs)   | 277 op/s | **5.3× faster** |
| Node.js (sync, readdir recursive)  | 19.1 ms (19 057.9 µs) | 52 op/s  | baseline        |

**all entries — macOS O(1) fast path (5000):**

| Scenario                 | Mean                | Hz           | Relative          |
| ------------------------ | ------------------- | ------------ | ----------------- |
| native (sync)            | 0.003 ms (3.0 µs)   | 335 702 op/s | **655.2× faster** |
| native (async)           | 0.01 ms (10.5 µs)   | 95 501 op/s  | **186.4× faster** |
| Node.js (async, readdir) | 1.9 ms (1 936.4 µs) | 516 op/s     | **1.0× faster**   |
| Node.js (sync, readdir)  | 2.0 ms (1 951.6 µs) | 512 op/s     | baseline          |

<!-- COUNT_FILES_BENCHMARKS:END -->

> **macOS fast path:** the default — `countFiles(dir)` with no narrowing options, non-recursive —
> reads the count straight from APFS/HFS+ directory metadata via `getattrlist`, an O(1) lookup with no
> enumeration. On a 5000-entry directory that's **hundreds of times faster** — ~740× vs `fs.readdir` in
> the table above (a few microseconds vs ~2 ms). Adding `onlyFiles`, `skipHidden`, a filter, or
> `recursive` opts back into enumeration; it also falls back on volumes that don't expose the attribute
> (network / FAT), and other platforms always enumerate.

```ts
import { countFiles, countFilesSync } from "fast-fs-hash";

// Every direct entry (files + dirs + hidden) — O(1) on macOS
const n = await countFiles("src");

// Just the regular files, ignoring hidden ones
const files = await countFiles("src", { onlyFiles: true, skipHidden: true });

// Filter by extension(s) — case-sensitive, dot optional
const tsFiles = await countFiles("src", { extensions: ["ts", "tsx"] });

// Filter by glob on the file name (git/rsync-style)
const tests = await countFiles("src", { match: "*.test.*" });

// Recurse, and stop as soon as 100 match (early exit)
const some = await countFiles("src", { recursive: true, max: 100 });

// Sum across several directories in one scan (each counted as given: one listed twice counts twice)
const total = await countFiles(["src", "test"], { extensions: "ts" });

// Sync variant — blocks the JS thread
const direct = countFilesSync("src");
```

| Function                        | Description                                          |
| ------------------------------- | ---------------------------------------------------- |
| `countFiles(dir, options?)`     | Count entries on the pool thread → `Promise<number>` |
| `countFilesSync(dir, options?)` | Count entries synchronously → `number`               |

`dir` is a directory path or an array of them. `options`:

| Option       | Type                 | Default | Description                                                            |
| ------------ | -------------------- | ------- | ---------------------------------------------------------------------- |
| `match`      | `string \| string[]` | —       | Glob(s) matched against each entry's file name.                        |
| `extensions` | `string \| string[]` | —       | Extension(s), dot optional (`"ts"`/`".ts"`). Case-sensitive.           |
| `exclude`    | `string \| string[]` | —       | Glob(s) never counted, and never descended into. Opts out of O(1).     |
| `max`        | `number`             | `0`     | Stop once this many match. `0` = no limit.                             |
| `recursive`  | `boolean`            | `false` | Descend into subdirectories.                                           |
| `onlyFiles`  | `boolean`            | `false` | Count only regular files (exclude dirs / symlinks). Opts out of O(1).  |
| `skipHidden` | `boolean`            | `false` | Exclude dot-prefixed names (don't descend dot-dirs). Opts out of O(1). |

`exclude` wins over `match`/`extensions`, which is the only way to say "everything except" — no
include-glob can. Under `recursive` an excluded **directory** is not walked either, exactly as
`skipHidden` treats dot-directories, so it prunes the scan rather than just the tally:

```ts
// Every source file in the tree, without paying for node_modules.
await countFiles("src", { recursive: true, extensions: "ts", exclude: "node_modules" });
```

---

## Directory Stats

Count entries — broken down into **files / dirs / others** — and sum the files' sizes in a single native
pass. That's the count-plus-total-bytes you'd otherwise build from a `readdir` + a `stat` per file (each
`stat` a separate syscall / async round-trip). `bytes` is a `bigint`, so multi-terabyte trees never lose
precision. The sizes come with the directory read on Windows and macOS; on Linux each regular file is `lstat`'d.

Takes the options of [`countFiles`](#count-files) (`match`, `extensions`, `exclude`, `max`, `recursive`, `onlyFiles`,
`skipHidden`) and two more, below, and accepts an array of directories to sum across them. Every entry is tallied by
default; `bytes` always sums regular-file sizes only. Tolerant — a missing or unreadable directory
yields all-zeros.

The result is `{ count, files, dirs, others, bytes }`: `count` = total matched entries, `files` /
`dirs` / `others` = the per-type breakdown (others = symlinks / fifos / …), and `bytes` = summed
regular-file size as a `bigint`.

<!-- DIR_STATS_BENCHMARKS:START -->

**flat directory (5000 files):**

| Scenario                           | Mean                  | Hz       | Relative         |
| ---------------------------------- | --------------------- | -------- | ---------------- |
| native (sync)                      | 2.1 ms (2 063.8 µs)   | 485 op/s | **31.5× faster** |
| native (async)                     | 2.2 ms (2 151.8 µs)   | 465 op/s | **30.2× faster** |
| Node.js (sync, readdir + statSync) | 19.3 ms (19 325.7 µs) | 52 op/s  | **3.4× faster**  |
| Node.js (async, readdir + stat)    | 65.0 ms (65 030.9 µs) | 15 op/s  | baseline         |

**recursive tree (~5000 files):**

| Scenario                           | Mean                  | Hz       | Relative         |
| ---------------------------------- | --------------------- | -------- | ---------------- |
| native (async)                     | 3.5 ms (3 511.3 µs)   | 285 op/s | **15.6× faster** |
| native (sync)                      | 3.7 ms (3 737.4 µs)   | 268 op/s | **14.7× faster** |
| Node.js (sync, readdir + statSync) | 32.7 ms (32 727.0 µs) | 31 op/s  | **1.7× faster**  |
| Node.js (async, readdir + stat)    | 54.9 ms (54 911.4 µs) | 18 op/s  | baseline         |

<!-- DIR_STATS_BENCHMARKS:END -->

```ts
import { dirStats, dirStatsSync } from "fast-fs-hash";

const { count, files, dirs, bytes } = await dirStats("dist", {
  recursive: true,
});
console.log(`${count} entries (${files} files, ${dirs} dirs), ${bytes} bytes`); // bytes is a bigint

// Total size of just the .js bundles
const js = await dirStats("dist", { recursive: true, extensions: "js" });
console.log(`${(Number(js.bytes) / 1e6).toFixed(1)} MB across ${js.files} files`);

// What it takes on disk, as `du -sk` counts it: `diskBytes` is a bigint too, absent on Windows
const { diskBytes, unreadable } = await dirStats(["dist", "node_modules"], {
  recursive: true,
  diskBytes: true,
});

// Counts alone, with no size read
const counts = await dirStats("src", { recursive: true, bytes: false });

// Sync variant
const here = dirStatsSync(".");
```

| Function                      | Description                                                   |
| ----------------------------- | ------------------------------------------------------------- |
| `dirStats(dir, options?)`     | Breakdown + summed size on pool threads → `Promise<DirStats>` |
| `dirStatsSync(dir, options?)` | Breakdown + summed size synchronously → `DirStats`            |

`DirStats` is `{ count: number; files: number; dirs: number; others: number; bytes: bigint }`. Beside the options of
[`countFiles`](#count-files), three choose the figures that cost something; the counts come free with the listing:

| Option        | Type      | Default | Description                                                                                                                                      |
| ------------- | --------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bytes`       | `boolean` | `true`  | Sum the files' sizes. `false` leaves `bytes` out and saves reading each size: most of the time on Linux, on macOS only in folders of many files. |
| `diskBytes`   | `boolean` | `false` | Add `diskBytes: bigint` and `unreadable: number`. Up to a third slower on macOS; on Linux, a read more per folder and link.                      |
| `newestMtime` | `boolean` | `false` | Add `newestMtimeMs: number`. Free on macOS and Windows where sizes are read; on Linux, a read more per folder and link.                          |

`diskBytes` is what the matched entries are allocated, as `du` counts it:

- Folders and links count themselves; a link is never followed. A sparse or compressed file counts less than its size.
- Everything counts once over all the paths given: a file of several hard links, a path given twice or inside another.
- Each path given counts itself too, whatever the filters: a folder, a file or a link. The entries of a link's target
  then count in the other figures only.
- An entry that is gone or cannot be read never throws: `unreadable` counts it, and each path given that does not exist.
- On Windows both figures are absent.

`newestMtimeMs` is the newest modification time of the entries `count` counts, as node's `mtimeMs`: files, folders and
links alike, a link by its own time, unless `onlyFiles` or another filter leaves them out. It is `0` when none is after 1970. The folders given are not among them: an entry deleted right in one changes that folder's time alone.

A tree of many folders is read by a few pool threads at once, unless `max` is set.

---

## Prune Files

Delete the surplus files from a directory on the native thread pool — the cache/temp/log eviction you'd
otherwise hand-roll with `readdir` + a `stat` per file + a sort + `unlink`s. One C++ pass enumerates the
direct regular files, orders them newest-first by mtime, and removes whatever the retention policy
rejects. Combine any of four limits (**most-restrictive wins**):

- `maxCount` — keep at most N newest files.
- `maxAgeMs` — delete anything older than a cutoff.
- `maxTotalBytes` — keep newest files until a cumulative byte budget is hit.
- `minFreeBytes` — delete oldest until the _volume_ has that many bytes free (`statvfs` / `GetDiskFreeSpaceEx`).

`group` lets an artifact's sidecar files prune as one unit — a group's age is its newest member (e.g.
`[".mjs", ".mjs.map", ".fsh"]` keeps the map + manifest with their bundle). Only direct regular files
are ever deleted — directories and symlinks are never touched, subdirectories are never entered. For a
cache whose unit of retention is a folder, [`unit: "dir"`](#pruning-directories) prunes those instead.

The common "cache not full yet" call is made cheap: below `minEntries` (default `maxCount + 1` in the
count-only case) it bails **before any `stat`, sort, or delete** — an O(1) directory-size read on macOS
(`getattrlist`). `dryRun` reports what _would_ be removed without touching disk. Tolerant — unreadable
directories and in-use files (e.g. a Windows open handle) are left in place. Pass an array of directories
to prune them together under one shared budget.

<!-- PRUNE_FILES_BENCHMARKS:START -->

**prune scan — over budget, dryRun (5000):**

| Scenario                               | Mean                  | Hz       | Relative        |
| -------------------------------------- | --------------------- | -------- | --------------- |
| native (sync)                          | 2.4 ms (2 370.3 µs)   | 422 op/s | **7.5× faster** |
| native (async)                         | 2.4 ms (2 433.2 µs)   | 411 op/s | **7.3× faster** |
| Node.js (async, readdir + stat + sort) | 11.0 ms (10 951.5 µs) | 91 op/s  | **1.6× faster** |
| Node.js (sync, readdir + stat + sort)  | 17.9 ms (17 859.9 µs) | 56 op/s  | baseline        |

**nothing to prune — macOS O(1) guard (5000):**

| Scenario                       | Mean                | Hz           | Relative          |
| ------------------------------ | ------------------- | ------------ | ----------------- |
| native (sync)                  | 0.003 ms (3.4 µs)   | 295 537 op/s | **578.2× faster** |
| native (async)                 | 0.009 ms (9.3 µs)   | 107 337 op/s | **210.0× faster** |
| Node.js (async, readdir count) | 1.9 ms (1 937.2 µs) | 516 op/s     | **1.0× faster**   |
| Node.js (sync, readdir count)  | 2.0 ms (1 956.4 µs) | 511 op/s     | baseline          |

<!-- PRUNE_FILES_BENCHMARKS:END -->

```ts
import { pruneFiles, pruneFilesSync } from "fast-fs-hash";

// Keep the 10 newest builds, delete older ones (with their .map sidecars)
const { deleted, deletedBytes } = await pruneFiles("dist", {
  match: "*.mjs",
  group: [".mjs", ".mjs.map"],
  maxCount: 10,
});
console.log(`removed ${deleted} files, freed ${deletedBytes} bytes`); // deletedBytes is a bigint

// Evict cache entries older than a week
await pruneFiles(cacheDir, { maxAgeMs: 7 * 24 * 60 * 60 * 1000 });

// Cap the cache at 500 MB, deleting the oldest to fit
await pruneFiles(cacheDir, { maxTotalBytes: 500 * 1024 * 1024 });

// Under disk pressure: free the volume up to 1 GiB, oldest first
await pruneFiles(cacheDir, { minFreeBytes: 1024 * 1024 * 1024 });

// Move stale files to a dated folder instead, and delete the dated folders two weeks on
const today = new Date().toISOString().slice(0, 10);
await pruneFiles("tmp", { maxAgeMs: 2 * 24 * 60 * 60 * 1000, moveTo: `tmp/_backup/${today}` });
await pruneFiles("tmp/_backup", { unit: "dir", maxAgeMs: 14 * 24 * 60 * 60 * 1000 });

// Preview only — nothing is deleted
const plan = await pruneFilesSync("dist", { maxCount: 10, dryRun: true });
```

| Function                        | Description                                                     |
| ------------------------------- | --------------------------------------------------------------- |
| `pruneFiles(dir, options?)`     | Prune surplus files on the pool thread → `Promise<PruneResult>` |
| `pruneFilesSync(dir, options?)` | Prune synchronously → `PruneResult`                             |

`dir` is a directory path or an array of them; an empty one throws a `TypeError`, as it would mean the working
directory (in `removeFiles` too; as `pruneNodeCompileCache`'s `dir`, the async variant rejects). `options`:

| Option          | Type                 | Default  | Description                                                              |
| --------------- | -------------------- | -------- | ------------------------------------------------------------------------ |
| `unit`          | `"file" \| "dir"`    | `"file"` | What a candidate is — see [Pruning directories](#pruning-directories).   |
| `id`            | `string`             | —        | Names this policy's gates so several can share a directory.              |
| `match`         | `string \| string[]` | —        | Glob(s) selecting which file names are candidates.                       |
| `extensions`    | `string \| string[]` | —        | Extension(s) selecting candidates, dot optional. Case-sensitive.         |
| `exclude`       | `string \| string[]` | —        | Glob(s) that disqualify a candidate, whatever `match` says.              |
| `group`         | `string \| string[]` | —        | Suffixes that group sidecar files into one unit pruned together.         |
| `maxCount`      | `number`             | `0`      | Keep at most N newest units. `0` = no count limit.                       |
| `maxAgeMs`      | `number`             | `0`      | Delete units older than this many ms. `0` = no age limit.                |
| `maxTotalBytes` | `number \| bigint`   | `0`      | Keep newest units under this byte budget. `0` = no size limit.           |
| `minFreeBytes`  | `number \| bigint`   | `0`      | Delete oldest until the volume has this many bytes free. `0` = disabled. |
| `maxDeletes`    | `number`             | `0`      | Cap units deleted per call (bounds latency). `0` = unlimited.            |
| `minAgeMs`      | `number`             | `0`      | Protection floor: never evict a unit younger than this.                  |
| `keep`          | `string \| string[]` | —        | File names never evicted; a match pins the whole unit.                   |
| `keepNewest`    | `boolean`            | `true`   | Never let a budget evict the newest unit, so a policy can't empty a dir. |
| `minEntries`    | `number`             | auto     | Skip unless the dir holds ≥ this many entries (O(1) on macOS).           |
| `leaseMs`       | `number`             | `0`      | Sweep at most once per interval, process-wide. `0` = every call sweeps.  |
| `minIntervalMs` | `number`             | `0`      | As `leaseMs`, but remembered on disk so it survives a restart.           |
| `dryRun`        | `boolean`            | `false`  | Report what would be deleted without deleting anything.                  |
| `listDeleted`   | `boolean`            | `false`  | Also return each deleted (or, with `dryRun`, would-be) path.             |
| `listFailures`  | `boolean`            | `false`  | Also return each path that could not be deleted, and why.                |
| `moveTo`        | `string`             | —        | Move into this folder instead of deleting. See [below](#moving-instead). |
| `skipHidden`    | `boolean`            | `true`   | Exclude dot-prefixed names from the candidate set.                       |

Only regular files are ever candidates (unless `unit: "dir"`) — directories, symlinks and (by default)
dot-prefixed names are never touched, and subdirectories are never entered. Note `skipHidden` defaults to `true` here but to
`false` on `countFiles`/`dirStats`: those read, this one deletes. When `maxDeletes` caps a call the
stalest units go first, so repeated calls drain a backlog oldest-to-newest.

`exclude` and `keep` sound alike and are not. `keep` pins named files a policy would otherwise evict;
`exclude` decides what the policy is allowed to see at all, so the budgets are computed over the
remainder — "every artifact except this run's" is an `exclude`, and no include-glob can express it.
`keepNewest` is the floor that stops a retention policy emptying the directory it exists to bound (a
byte budget below one artifact's size would otherwise wipe the cache). Turn it off only when the
candidates are known dead rather than merely surplus — artifacts of a config that no longer exists,
say; `keep` and `minAgeMs` still apply. To delete everything unconditionally, use `removeFiles`.

`PruneResult` is `{ scanned: number; deleted: number; deletedBytes: bigint; errors: number; kept: number }` —
`errors` counts files that were slated for deletion but could not be unlinked (in-use / permission), so a
fully successful prune has `errors: 0`. An entry already gone when the sweep reaches it (another sweep removed
it first) counts in neither `deleted` nor `errors`. A folder listed twice (by the same path, or through a link)
is pruned once. With `listDeleted: true` the result also has `deletedPaths: string[]`: the absolute path of each
file (or folder, under `unit: "dir"`) counted in `deleted`, stalest first, so a dry run can be shown item by item
without listing the directory again; it is empty when the sweep was skipped. With `listFailures: true` it has
`failures: { path: string; code: string }[]`: each file (or folder) counted in `errors`, with the code node's `fs` gives
the error. Of a folder that is the first error met in it; `EEXIST` is a name `moveTo` holds already.

### Moving instead

With `moveTo`, what the policy rejects is renamed into that folder under its own name (a folder whole, under
`unit: "dir"`, with the links and the mounts in it) instead of deleted. `deleted`, `deletedBytes` and `deletedPaths` (the paths left) then count what
moved. `keep`, `minAgeMs`, `keepNewest`, `maxDeletes`, `leaseMs` and `minIntervalMs` hold as for a deletion.

- The folder is made, with its parents, when the first entry moves; a dry run makes nothing.
- Nothing in it is replaced: an entry whose name is taken there stays in place and counts in `errors`, as does the
  second of one name from two pruned directories. A `group` unit with one name taken stays whole, each of its files
  counted in `errors`. A dry run does not look for taken names.- It may lie inside a pruned directory: neither it nor a folder it is in is then a candidate.
- The call fails with nothing moved when the folder is on another volume than a pruned directory, is one itself, is a
  file or cannot be made, and throws a `TypeError` for an empty path, a value that is not a string, or together with `minFreeBytes`, as a move
  frees no space.
- A moved file keeps its mtime, so a `maxAgeMs` over the folder would take it at once: move into a folder per day and
  prune those with `unit: "dir"`, as above. Each counts its age from the last entry moved into it.

### Pruning directories

Some caches keep their unit of retention in a folder rather than a file. `unit: "dir"` flips the
candidate set to the direct **subdirectories** of `dir`, each evicted with its whole tree:

```ts
// Keep the 3 newest build directories; older ones go with everything inside them.
await pruneFiles(cacheRoot, { unit: "dir", maxCount: 3 });
```

Everything else is unchanged — the same filters, the same retention policy, the same never-delete-live
rules — and the counts in `PruneResult` read as directories (`deletedBytes` is still the bytes of the
files removed). Symlinks are never candidates and are never followed, in either mode: one inside an
evicted tree is unlinked, its target untouched (on Windows a junction is one too); one that replaces a
directory while the tree is being removed is never followed: it and the directories above it stay, and the
candidate counts in `errors`. A read-only file is removed, as `unlink` ignores the mode (on Windows, unless
its ACL also denies changing its attributes); on Windows a read-only directory too, while on POSIX one
holding entries stays unless the process may override permissions (root). On Windows a unit another
process holds open for deletion (another sweep removing it) counts in neither `deleted` nor `errors`. A tree
of any depth is removed (as deep as the process may hold open directories, one per level; on Windows,
within 32,767 UTF-16 units of path), but never across into another file system: a mount inside it is left
in place with the directories around it, and the candidate counts in `errors`. On Linux before 5.8, or where a sandbox blocks `statx`, a bind mount of the
same file system is not recognized as one. On Windows a volume mount point, like a junction, is never entered, only removed as a link.
With [`moveTo`](#moving-instead) no tree is entered: the folder is renamed with its links and mounts.
A directory's age is the newest mtime in its tree, not its own: a folder's mtime moves only when an entry
directly in it comes or goes, so a rebuild writing `dist/out.js` inside it would otherwise leave it "old".
Measuring a tree costs a walk: every candidate's under `maxCount` or a byte budget; under `maxAgeMs` alone,
only those whose own mtime is past the cutoff. The file mode gets ages and sizes for free from the scan.

### Several policies over one directory (`id`)

`leaseMs` and `minIntervalMs` are keyed on the directory, so two different policies over one directory
would take turns — the first to sweep silences the second for the whole interval. `id` names a policy
and separates both gates:

```ts
await pruneFiles(cacheDir, { id: "artifacts", match: "*.mjs", maxCount: 8, minIntervalMs: 60_000 });
await pruneFiles(cacheDir, {
  id: "entries",
  match: "entry.*.mjs",
  maxAgeMs: WEEK,
  minIntervalMs: 60_000,
});
```

It becomes part of the lease key and suffixes the on-disk marker (`.fast-fs-hash-prune.artifacts`).
Omit it when a directory has one policy, which is the common case.

### pruneNodeCompileCache

Node's V8 compile cache (`NODE_COMPILE_CACHE`, or `module.enableCompileCache()`) keeps one directory
per node build, and nothing in node ever collects them — a version upgrade orphans the previous one
permanently.

```ts
import { pruneNodeCompileCache } from "fast-fs-hash";

void pruneNodeCompileCache(); // defaults are the whole configuration
```

It evicts whole build directories by age, **by default never entries inside one**: an entry's mtime is when it was
_compiled_, so the hottest entry in a warm cache is also its oldest, and age inside a directory would
evict precisely backwards. The directory this process is using is pinned by name and can never be
evicted, however old — a year on one node version and one dependency tree is a warm cache, not a stale
one. Its mtime is refreshed on each sweep so "old" means _unused_ rather than merely fully warm.

Defaults: the root is the parent of `module.getCompileCacheDir()`, `maxAgeMs` 30 days, `minAgeMs` 1
day, and an on-disk gate of one sweep per day — so calling it on every process start is a `stat`. Pass
`dir` to sweep a root this process has not enabled (nothing is pinned then), plus `maxCount`,
`maxTotalBytes`, `minIntervalMs` or `dryRun` to tighten it. With no compile cache and no `dir` it
returns `{ ...zeros, skipped: true }` without touching anything.

The live directory itself only grows when the code compiled keeps changing path (tools copied into fresh
temp folders, scratch worktrees). `maxLiveBytes` caps its entries too, oldest first, on the sweeps that
run — knowingly backwards, for the reason above: each hot entry it evicts is compiled again once. Its
files add to the result's counts.

| Function                              | Description                                       |
| ------------------------------------- | ------------------------------------------------- |
| `pruneNodeCompileCache(options?)`     | Sweep on the pool thread → `Promise<PruneResult>` |
| `pruneNodeCompileCacheSync(options?)` | Sweep synchronously → `PruneResult`               |

### removeFiles / removeFilesSync

The "invalidate this cache" counterpart to `pruneFiles`: **every** match is deleted, with no
retention policy and none of the never-delete-live rules below — that is the whole point of it being
a separate function. One native pass instead of `readdir` + a `RegExp` + N × `unlink`.

```ts
import { removeFiles, escapeGlob } from "fast-fs-hash";

const { deleted } = await removeFiles(cacheDir, {
  match: `${escapeGlob(name)}.*.mjs`,
  group: [".mjs", ".mjs.map", ".fsh"],
});
```

Takes the candidate filters of `pruneFiles` — `match`, `extensions`, `exclude`, `group`,
`maxDeletes`, `dryRun`, `listDeleted`, `listFailures`, `skipHidden` — and no policy fields. `exclude` is the only protection left
here, since there is no retention policy for `keep` to override. `group` only affects reporting here, since every unit
is deleted either way; it keeps the option shape swappable with `pruneFiles`. Pass at least one
filter: with none, every non-hidden direct file is deleted, which is rarely what you want. Build
patterns from untrusted text with [`escapeGlob`](#utility-functions).

---

### Last-used, not last-written (`touchOnUse`)

`pruneFiles` orders by mtime, and mtime records when a file was **written**. For a cache that is
written once and read every day that is the wrong question — and it fails in the worst direction:
an artifact that never changes is the oldest thing on disk _and_ usually the dearest to rebuild, so
an age-based sweep evicts exactly what you most wanted to keep, on a fixed cycle.

`FileHashCache`'s `touchOnUse` stamps the cache file's mtime on every **hit**, so mtime becomes a
last-_used_ time and the pair becomes a genuine LRU:

```ts
const cache = new FileHashCache({ cachePath, rootPath, version, files, touchOnUse: true });

// …later, after a build:
await pruneFiles(cacheDir, {
  group: [".mjs", ".mjs.map", ".fsh"],
  maxAgeMs: 14 * 24 * 60 * 60_000, // now means "not USED in two weeks"
});
```

Because a unit's age is its **newest** member's mtime, stamping the manifest refreshes the whole
group. The stamp is fire-and-forget (it costs the hit path nothing) and best-effort — a read-only
cache directory simply keeps its old timestamp. It cannot affect validity: a cache file is never
part of its own tracked file list, so touching it invalidates nothing.

Only stamp the _manifest_. Touching the tracked artifacts themselves would change mtimes the cache
is watching, forcing a needless content re-hash on the next open.

### Never deleting something that is still in use

`pruneFiles` orders by mtime, which is only a _proxy_ for "no longer needed" — a dependency bundled
once and imported daily looks stale by that measure. Three rules keep a retention policy from
deleting live data:

- **The newest unit is never evicted.** A retention policy never empties a directory, so a
  `maxTotalBytes` smaller than one artifact can't wipe the cache it exists to bound. Use
  [`removeFiles`](#removefiles--removefilessync) when you really do mean "delete everything".
- **`keep` pins by name.** This is the caller's ground truth — the files it just wrote and is about
  to read — and it beats any heuristic. A match pins the whole `group`, so an artifact's `.map` and
  manifest survive with it instead of being torn apart.
- **`minAgeMs` is the floor for everything else.** Nothing younger is evicted by `maxCount`,
  `maxTotalBytes` or `minFreeBytes`; their budgets may be exceeded instead, which is the intended
  trade — a sibling process may be importing a file whose mtime says "old".

`maxAgeMs` still reaps genuinely old units, so age-based reclaim and the floor compose: "drop
anything older than 30 days, but never anything from the last 24 hours, and never these three files".

```ts
await pruneFiles(cacheDir, {
  match: artifactGlobs(names),
  group: [".mjs", ".mjs.map", ".fsh"],
  maxAgeMs: 30 * 24 * 60 * 60_000, // reclaim orphans
  maxTotalBytes: 1 << 30, // ceiling for the pathological case
  minAgeMs: 24 * 60 * 60_000, // …but nothing from today
  keep: [currentArtifact, `${currentArtifact}.map`, manifest],
  leaseMs: 5_000, // once per burst, in this process
  minIntervalMs: 20 * 60_000, // once per 20 min, across processes
});
```

`leaseMs` folds in a [global lease](#global-leases), which is what you want after a write: a burst of
rebuilds — or several worker threads sharing one cache directory — sweeps once instead of once each.
A losing caller returns `{ ...zeros, skipped: true }` having touched nothing, and the winner releases
its lease if the sweep throws, so a failure retries rather than waiting out the interval. The key is the
directory and the policy [`id`](#several-policies-over-one-directory-id), so two policies over one
directory only take turns when they share an id; `dryRun` never leases.

```ts
// Sweeps at most once every 5s no matter how many bundles just rebuilt.
await pruneFiles(cacheDir, {
  match: artifactGlobs(names),
  group: [".mjs", ".mjs.map", ".fsh"],
  maxCount: 8,
  maxTotalBytes: 1 << 30,
  leaseMs: 5_000,
});
```

---

## Global Leases

Run a chore **at most once per interval, across the whole process** — including every
`worker_thread`. Built for the case where several parts of a build (or several workers) would
otherwise each kick off the same global job: pruning a cache directory, refreshing an index,
warming something expensive.

```ts
import { pruneFiles, releaseLease, tryLease } from "fast-fs-hash";

// Prune the cache dir at most once an hour, no matter how many times this runs.
const key = `prune:${cacheDir}`;
const lease = tryLease(key, 60 * 60_000); // a token, or 0 when another caller holds the key
if (lease) {
  try {
    await pruneFiles(cacheDir, { match: "*.fsh", maxAgeMs: 7 * 24 * 60 * 60_000 });
  } catch (error) {
    releaseLease(key, lease); // let the next caller retry instead of waiting out the hour
    throw error;
  }
}
```

The registry lives in the native addon rather than a JavaScript `Map` for one reason: a `Map` is
per-isolate, so eight workers would each prune the same directory. The lease is taken **before**
the work starts, so two concurrent callers can never both win.

For async work, `withLease` handles the lease and the release on failure for you:

```ts
import { withLease } from "fast-fs-hash";

// Only one of these prunes; the other resolves to undefined at once, without waiting for it.
const [a, b] = await Promise.all([
  withLease(`prune:${cacheDir}`, 60 * 60_000, () => pruneFiles(cacheDir, opts)),
  withLease(`prune:${cacheDir}`, 60 * 60_000, () => pruneFiles(cacheDir, opts)),
]);
```

| Function                    | Description                                                                                                |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `tryLease(key, ttlMs)`      | A nonzero token exactly once per interval, process-wide; `0` for everyone else, who must skip.             |
| `withLease(key, ttlMs, fn)` | Run `fn` at most once per interval. Resolves to `fn`'s value for the caller that ran it, else `undefined`. |
| `releaseLease(key, token)`  | Drop the lease `token` holds, so the next caller retries instead of waiting out the interval.              |
| `clearLeases()`             | Drop every lease, in every thread. Intended for tests.                                                     |

### Global Leases notes

- Nothing is persisted — a new process starts empty. This scopes the guarantee to one process
  (a dev server, a watch-mode build), not across separate CLI invocations.
- "Process-global" means one loaded copy of the addon. Two different installs of `fast-fs-hash`
  in the same `node_modules` tree load separate binaries and therefore keep separate registries;
  dedupe the dependency if you rely on this.
- `withLease` releases the lease if `fn` rejects, so a failure can be retried immediately. Only
  the caller that ran `fn` sees the rejection.
- A release drops only the caller's own lease: once it has expired and another caller claimed the
  key, releasing the old token does nothing.
- A `ttlMs` of `0` or less always returns a token and records nothing.
- The table is bounded (4096 entries). It sweeps expired keys when it grows past 1024, and evicts
  the entries closest to expiry if a sweep frees too little — no timers, nothing to clean up.
- Work that outlives its own interval becomes claimable again, which is intended: a TTL is meant to
  be longer than the work it guards.

---

## File Locks

One holder at a time, across processes and `worker_thread`s, for any number of keys. All the locks of a
`LockFile` live in one file, made at the first lock and then kept: taking a lock makes, opens and writes no
file. The system frees the locks of a process that ends, a killed one too.

```ts
import { LockFile } from "fast-fs-hash";

const locks = new LockFile("/path/to/data/locks");

const lock = await locks.lock("settings", { timeoutMs: 5_000 }); // held, or this throws
try {
  // change the settings
} finally {
  lock.release();
}
```

| API                                   | Description                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `new LockFile(path)`                  | Touches no file yet. The first lock makes the file, and the folders it lacks with mode `0700`.    |
| `await locks.lock(key, options?)`     | Waits its turn and gives the lock, held, or throws. No thread of the pool is kept while it waits. |
| `locks.lockSync(key, options?)`       | The same, blocking this thread. Refused at once for a lock this thread has itself.                |
| `await locks.lockAll(keys, options?)` | One lock for all the keys, or none of them. Two `lockAll` of one file never deadlock.             |
| `await locks.run(key, options?, fn)`  | Calls `fn(lock)` with the lock, frees it however `fn` ends, and gives what `fn` gives.            |
| `locks.tryLock(key, options?)`        | One look, synchronous. Never throws for a lock it cannot have: look at `lock.state`.              |
| `locks.holder(key)`                   | The pid of a process that has the lock, or `null`. Takes nothing.                                 |
| `locks.waits(pid)`                    | Whether that process waits for any lock of the file. Takes nothing.                               |
| `lock.release()`                      | Frees it. Does nothing unless it is held; `using lock = …` calls it at the end of the block.      |

A **key** is any string, or `{ path }` for a lock on a path: one lock under every spelling of the path's folder,
whether the file is there or not, and no file is made there. The folder itself must be there, else the lock is
`"unavailable"` (`"ENOENT"`), and must stay while the lock is held: lock nothing by a path in a folder that is deleted
and made anew meanwhile, as a build's output.

```ts
using lock = locks.tryLock({ path: "data/report.json" });
if (lock.state === "held") {
  await writeReport();
} else {
  console.log(`process ${locks.holder({ path: "data/report.json" })} is at it`);
}
```

`lock`, `lockSync`, `lockAll` and `run` throw a **`FileLockError`** when they end without the lock. `error.code` says
why, and `error.state` is the state the lock would have:

| `code`                      | `state`         | Meaning                                                                                                                                              |
| --------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"ETIMEDOUT"`               | `"busy"`        | Another still had it after `timeoutMs`.                                                                                                              |
| `"ABORT_ERR"`               | `"busy"`        | Its `signal` ended the wait; `error.cause` is the signal's reason.                                                                                   |
| `"EDEADLK"`                 | `"busy"`        | `lockSync` of a lock this very thread has.                                                                                                           |
| the system's, as `"EACCES"` | `"unavailable"` | No lock can be had: a lock file you may not write, a disk without locks, a `{ path }` whose folder is missing. `error.cause` has the system's error. |

With `orState: true` they give the lock in that state in place of throwing, as `tryLock` does: for a caller that goes on
without it. `run` then calls `fn` without the lock too.

```ts
await locks.run("index", { timeoutMs: 1_000, orState: true }, async (lock) => {
  if (lock.state === "busy") {
    return; // another process is at it
  }
  await rebuildIndex(); // "held", or "unavailable": without a lock
});
```

| `state`         | Meaning                                                                        |
| --------------- | ------------------------------------------------------------------------------ |
| `"held"`        | It is yours, until you release it or your thread or process ends.              |
| `"busy"`        | Another has it, or the wait for it ended first.                                |
| `"unavailable"` | No lock can be had; `lock.error` says why. It tells nothing of another holder. |
| `"released"`    | It was held, and you released it.                                              |
| `"expired"`     | It was held, and freed at the end of its `maxHeldMs`.                          |

| Option      | Of                                   | Default | Description                                                                            |
| ----------- | ------------------------------------ | ------- | -------------------------------------------------------------------------------------- |
| `shared`    | all                                  | `false` | Held together with others that ask for it shared, and with none that does not.         |
| `maxHeldMs` | all                                  | `-1`    | Frees the lock after this long, its state then `"expired"`. `-1`: no limit.            |
| `timeoutMs` | `lock`, `lockSync`, `lockAll`, `run` | `-1`    | How long to wait: `-1` for ever, `0` not at all.                                       |
| `onWait`    | `lock`, `lockSync`, `lockAll`, `run` |         | Called once before a wait, with the pid of the holder, or `null` when it is not known. |
| `orState`   | `lock`, `lockSync`, `lockAll`, `run` | `false` | Gives the lock's state in place of throwing.                                           |
| `signal`    | `lock`, `lockAll`, `run`             |         | Ends the wait.                                                                         |

### File Locks notes

- Callers share a lock when they give the same file and the same key.
- A `{ path }` is told by its folder's device and inode numbers and its base name as written. So `A` and `a` are two
  locks also where the disk takes them for one name, and on a network disk two machines may not share the lock.
- **The folder of a `{ path }` must stay while its lock is held**: once it is deleted, moved or replaced and made anew,
  the same path is another lock, and a second process has it too.
- **Never delete, move or replace the lock file, nor its folder, while a lock in it is held**: who takes one after that
  takes it in a new file. So keep it out of folders that are swept, and on a local disk.
- A lock guards nothing by itself: a write needs none, and goes on working where none can be had.
- What `holder` and `waits` answer may be over by the time you read it: they are for messages and for telling a wait
  from a hang. `holder` gives this process's own pid when any thread or `LockFile` of it has the lock.
- `holder` gives the process that took the lock. A child given its open lock file (by `stdio`, or forked with no exec)
  keeps the lock when that process ends, and the pid stays the first one's. Children that Node starts are given none.
- **`maxHeldMs` is a timer of the holder's own thread**; no other process ever frees a lock. A thread that does not
  return to its event loop keeps the lock past that time. A `state` read as `"held"` holds for the synchronous code
  after it, but an asynchronous write under way when the time ends goes on without the lock.
- A lock this thread already has is waited for as any other by `lock` and `lockAll`: do not nest them on one key.
- A wait keeps the process alive; a held lock does not.
- Callers of one process are served in the order they asked, but for `lockSync`, which goes ahead of its own thread's
  waits. Between processes there is no order: `shared` holders that overlap in one can keep another's exclusive wait
  waiting.
- `lockAll` takes its keys in one order, the same for every caller. Two of them nested, on two lock files, can deadlock.
- To wait until a lock is free without keeping it, take it `shared` and release it.
- On Windows and FreeBSD no lock can be had for now, the code being `"ENOTSUP"`, and `holder` gives `null`.

---

## Utility Functions

| Function                                             | Description                                                                             |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `hashToHex(digest)`                                  | Convert a 16-byte digest to a 32-char hex string                                        |
| `hashesToHexArray(digests)`                          | Convert an array of digests to hex strings                                              |
| `findCommonRootPath(files, baseRoot?, allowedRoot?)` | Longest common parent directory of file paths                                           |
| `normalizeFilePaths(rootPath, files, rejected?)`     | Resolve, sort, deduplicate paths relative to root; `rejected` collects those outside it |
| `toRelativePath(rootPath, filePath)`                 | Single path → clean unix-style relative path (or null)                                  |
| `toComparablePath(path)`                             | Canonical key for comparing paths from different subsystems                             |
| `escapeGlob(text)`                                   | Escape literal text for use inside a glob pattern                                       |
| `threadPoolTrim()`                                   | Wake idle native pool threads so they self-terminate and free memory                    |

`toComparablePath` exists for one specific failure: on Windows a bundler's module ids, a resolver's
output and user-supplied paths disagree on separator (`\` vs `/`) and drive-letter case, so
`Set.has`/`Map.get` between them silently miss. Key both sides with it and they match. It is a
**comparison key only** — never build a real filesystem path from the result. Free on POSIX (identity,
since `/` is already the separator and paths are case-sensitive), and it is the same canonical form
[`Watcher`](#file-watcher) puts its watched set into, so your maps agree with the paths it reports.

---

## Environment Variables

| Variable                            | Default                           | Description                                                                                                                                                                               |
| ----------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FAST_FS_HASH_ISA`                  | auto-detect                       | SIMD variant: `avx512`, `avx2`, or `baseline`, capped at what the CPU runs (x64 only)                                                                                                     |
| `FAST_FS_HASH_RACY_TICK_MS`         | 20 (2000 on whole-second volumes) | Timestamp tick for FileHashCache's re-verify of files changed around a session's open or during it (0–3600000 ms; `0` turns it off). Raise it on a network volume whose clock runs apart. |
| `FAST_FS_HASH_POOL_IDLE_TIMEOUT_MS` | `15000`                           | Idle timeout for native pool threads (1–3600000 ms). Threads self-terminate after this duration with no work. They respawn automatically when new work arrives.                           |
| `FAST_FS_HASH_WATCH_BACKEND`        | unset                             | Forces the watcher's backend over the `backend` option: `poll`, `default` or another [backend](#watcher-backends) the OS runs, case ignored; other values are ignored.                    |

---

## Acknowledgements

The native C++ backend uses:

- [xxHash](https://github.com/Cyan4973/xxHash) by Yann Collet — xxHash3-128 hashing
  ([BSD 2-Clause License](https://github.com/Cyan4973/xxHash/blob/dev/LICENSE))
- [LZ4](https://github.com/lz4/lz4) by Yann Collet — block compression
  ([BSD 2-Clause License](https://github.com/lz4/lz4/blob/dev/LICENSE))
- [wildmatch](https://github.com/davvid/wildmatch) by David Aguilar (OpenBSD `fnmatch` lineage) —
  git/rsync-style glob matching for the file watcher's `ignore` rules
  ([BSD 3-Clause License](https://github.com/davvid/wildmatch/blob/main/LICENSE))
- [libdeflate](https://github.com/ebiggers/libdeflate) by Eric Biggers — zlib compression and decompression of git's objects
  ([MIT License](https://github.com/ebiggers/libdeflate/blob/master/COPYING))

See [NOTICES.md](NOTICES.md) for full license texts.

## Building from source

### Prerequisites

| Tool           | Version                         | Install                                                                     |
| -------------- | ------------------------------- | --------------------------------------------------------------------------- |
| Node.js        | >= 22                           | [nodejs.org](https://nodejs.org)                                            |
| npm            | >= 9                            | bundled with Node.js                                                        |
| CMake          | >= 3.15                         | `brew install cmake` / `apt install cmake` / [cmake.org](https://cmake.org) |
| C++20 compiler | Clang 14+ / GCC 12+ / MSVC 2022 | Xcode CLT / `build-essential` / Visual Studio                               |

### Quick start

```bash
git clone --recurse-submodules https://github.com/SalvatorePreviti/fast-fs-hash.git
cd fast-fs-hash
npm install
npm run build:all   # compile C++ addon + TypeScript
npm run test:ffh    # run this package's tests
npm run bench:ffh   # run this package's benchmarks
```

> **Note:** `git clone --recurse-submodules` is required to pull `deps/xxHash` (the xxHash
> source used by the native addon).

### Git submodule (xxHash)

The `deps/xxHash/` directory is a git submodule pointing to [xxHash](https://github.com/Cyan4973/xxHash) v0.8.4.

If you cloned without `--recurse-submodules`, initialize the submodule manually:

```bash
git submodule update --init --recursive
```

See `package.json` for the full list of available build scripts.

## Release process

- **`main`** — development branch. CI runs lint, typecheck, tests, and builds native binaries for all platforms on every push and PR.
- **`publish`** — release branch. Pushing to `publish` triggers the full CI pipeline. After all builds and tests pass, a dry-run publish verifies all packages. An admin must then manually approve the publish job (via the `npm-publish` GitHub environment) to publish to npm, create a git tag, and deploy docs.

npm packages are published with [provenance attestations](https://docs.npmjs.com/generating-provenance-statements) via GitHub Actions OIDC — no npm tokens are stored in CI.

## License

[MIT](LICENSE) — Copyright (c) 2025-present Salvatore Previti
