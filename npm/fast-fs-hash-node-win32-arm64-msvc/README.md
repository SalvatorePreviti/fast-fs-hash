> **⚠️ This is a platform-specific binary package.**
>
> You should not install `@fast-fs-hash/fast-fs-hash-node-win32-arm64-msvc` directly.
> Instead, install the main package which will automatically select the correct binary for your platform:
>
> ```sh
> npm install fast-fs-hash
> ```
>
> See [fast-fs-hash on npm](https://www.npmjs.com/package/fast-fs-hash) for documentation.

---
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
- Filesystem helpers
  - [File Comparison](#file-comparison) — byte-exact `filesEqual`
  - [Find Project Root](#find-project-root) / [Find Nearest Project Files](#find-nearest-project-files)
  - [Count Files](#count-files) / [Directory Stats](#directory-stats)
  - [Prune Files](#prune-files) — retention policies for cache directories
  - [Global Throttle](#global-throttle) — run a chore at most once per interval, process-wide
- Other
  - [LZ4 Block Compression](#lz4-block-compression)
  - [Utility Functions](#utility-functions) · [Environment Variables](#environment-variables)
  - [Building from source](#building-from-source) · [Acknowledgements](#acknowledgements) · [License](#license)

---

## API at a glance

Every export, grouped by the job it does. Each links to its section.

| Task                                          | API                                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **Cache a build on a file set**               | [`FileHashCache`](#filehashcache--binary-cache-invalidation)                                           |
| **React to file changes**                     | [`watch`, `Watcher`, `WatchError`](#file-watcher)                                                      |
| **Detect changes while you were not running** | [`writeWatchSnapshot`, `getWatchEventsSince`](#snapshot--since-offline-change-detection)               |
| **Hash a buffer or string**                   | [`digestBuffer`, `digestBufferRange`, `digestString`](#hash-buffers-and-strings)                       |
| **Hash files**                                | [`digestFile`, `digestFilesParallel`, `digestFilesSequential`](#hash-files)                            |
| **Hash without allocating**                   | [`…To` variants](#zero-allocation-to-variants)                                                         |
| **Hash incrementally**                        | [`XxHash128Stream`](#streaming-class)                                                                  |
| **Digest → hex**                              | [`hashToHex`, `hashesToHexArray`, `digestFileToHex`, `digestFilesToHexArray`](#hex-string-convenience) |
| **Compare two files**                         | [`filesEqual`](#file-comparison)                                                                       |
| **Locate a project root**                     | [`findProjectRoot`, `findNearestProjectFiles`](#find-project-root)                                     |
| **Count / measure a directory**               | [`countFiles`, `dirStats`](#count-files)                                                               |
| **Enforce cache retention**                   | [`pruneFiles`](#prune-files)                                                                           |
| **Run a chore once per interval**             | [`throttle`, `throttleAsync`](#global-throttle)                                                        |
| **Compress a block**                          | [`lz4CompressBlock`, `lz4DecompressBlock`, `lz4ReadAndCompress`](#lz4-block-compression)               |
| **Normalize paths**                           | [`toRelativePath`, `normalizeFilePaths`, `findCommonRootPath`](#utility-functions)                     |
| **Release pool memory**                       | [`threadPoolTrim`](#utility-functions)                                                                 |

Most functions have a `…Sync` counterpart where a synchronous version makes sense
(`findProjectRootSync`, `countFilesSync`, `dirStatsSync`, `pruneFilesSync`, `findNearestProjectFilesSync`).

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

On x64, optimized variants for **AVX2** and **AVX-512** are included and selected automatically at load time via native CPUID detection. Set `FAST_FS_HASH_ISA=avx2|avx512|baseline` to override.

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
| no change          | 0.5 ms (515.2 µs)     | 1 941 op/s | 1 368 382 files/s | —          |
| 1 file changed     | 0.8 ms (789.2 µs)     | 1 267 op/s | 893 283 files/s   | —          |
| many files changed | 2.3 ms (2 300.9 µs)   | 435 op/s   | 306 400 files/s   | 10.7 GB/s  |
| no existing cache  | 10.7 ms (10 722.4 µs) | 93 op/s    | 65 750 files/s    | 2.3 GB/s   |
| overwrite          | 10.4 ms (10 439.2 µs) | 96 op/s    | 67 534 files/s    | 2.4 GB/s   |

<!-- FHC_BENCHMARKS:END -->

<!-- BENCH_ENV:START -->

> Node.js v22.23.1, Vitest 4.x — Apple M4 Max, macOS 25.5.0 (arm64), with anti-virus.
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

  if (session.status === "upToDate" && session.compressedPayloads.length > 0) {
    return JSON.parse(session.compressedPayloads[0].toString()); // cached result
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
import { FileHashCache } from "fast-fs-hash";
import { globSync } from "node:fs";

const cache = new FileHashCache({
  cachePath: ".cache/build.fsh",
  rootPath: ".",
  files: globSync("src/**/*.ts"),
  version: 1,
});

using session = await cache.open();

if (session.status === "upToDate") {
  console.log("Build cache is fresh — skipping.");
} else {
  console.log("Files changed — rebuilding...");
  await runBuild();
  await session.write();
}
```

### API Reference

**Constructor:** `new FileHashCache({ cachePath, files?, rootPath?, version?, fingerprint?, lockTimeoutMs? })`

**Cache configuration** (mutable between opens):

- **`configure(opts)`** — set multiple config fields at once: `cachePath`, `files`, `rootPath`, `version`, `fingerprint`, `lockTimeoutMs`
- Setters: `cache.cachePath`, `cache.files`, `cache.rootPath`, `cache.version`, `cache.fingerprint`, `cache.lockTimeoutMs`
- `needsOpen` — `true` when config changed since last open, or cache was never opened

**`cachePath`** is settable so a single instance — and the watcher it owns — can outlive a change of
cache file. That is the content-addressed layout where the filename carries a fingerprint: without it,
every fingerprint change forces a new `FileHashCache`, which means tearing down and re-baselining the
watcher on every build (measured 2.2 ms → 0.6 ms per build for 700 files). Relative values resolve
against `rootPath`. Assigning a different path discards everything known about the previous file, so
the next `open()` re-validates from scratch; assigning the current path is a no-op. Throws while a
session is open or a write is in progress.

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
- `activeSession` — the currently-open `FileHashCacheSession`, or `null`

**Cache methods:**

- **`open(signal?)`** — acquires an exclusive lock, reads from disk, validates version/fingerprint, stat-matches entries. Returns a `FileHashCacheSession`.
- **`lock(signal?)`** — acquires the exclusive lock **without** reading or parsing the cache file (no entries, no payloads, no stat loop). Returns a lock-only `FileHashCacheSession` (`status === 'missing'`, `lockOnly === true`). Use it when you only need cross-process mutual exclusion on the cache path. Calling `write(options)` on the returned session writes a fresh cache reusing the already-held lock — equivalent to `overwrite()` but without a release / re-acquire round-trip. See [Lock-only sessions](#lock-only-sessions).
- **`overwrite(options?)`** — writes a brand-new cache without reading the old one. Options: `payloadValue0..3`, `compressedPayloads`, `uncompressedPayloads`, `signal`, `lockTimeoutMs`.
- **`invalidate(paths)`** / **`invalidateAll()`** — mark files as dirty for the next open (watch mode).
- **`isLocked()`** / **`waitUnlocked(timeout?, signal?)`** — check or wait for lock.
- **`checkCacheFile()`** — sync stat check if the cache file on disk changed since last open.

**Session properties (read-only, from disk):**

- `status` — see [Cache status](#cache-status) below
- `lockOnly` — `true` when opened via `cache.lock()`: the session holds only the OS lock and carries no cache data. Its disk-backed accessors (`compressedPayloads`, `uncompressedPayloads`) return empty, `needsWrite` is `false`, and `resolve()` throws. `files` still reflects the configured file list (status is `'missing'`)
- `cache` — the parent `FileHashCache`
- `needsWrite` — `true` if the session holds the lock and the status indicates changes
- `configChanged` — `true` if cache config was modified since this session was opened
- `wouldNeedWrite` — `true` if either files changed on disk or config changed
- `busy` / `disposed` — async operation state
- `files`, `fileCount`, `version`, `rootPath`
- `diskVersion` — the user `version` (u32) read from the on-disk header. Differs from `version` only when `status === 'staleVersion'`; lets migration code identify which old format to parse.
- `payloadValue0..3` — four f64 numeric values read from disk
- `compressedPayloads` — array of LZ4-compressed binary Buffer payloads read from disk
- `uncompressedPayloads` — array of raw binary Buffer payloads readable without LZ4 decompression

#### Cache status

| Status           | Disk readable?    | Entries trustable?             | Payloads readable? | Action                                                                 |
| ---------------- | ----------------- | ------------------------------ | ------------------ | ---------------------------------------------------------------------- |
| `'upToDate'`     | Yes               | Yes                            | Yes                | None                                                                   |
| `'statsDirty'`   | Yes               | Yes (content unchanged)        | Yes                | Rewrite cache (stats refreshed)                                        |
| `'changed'`      | Yes               | Partially (some files changed) | Yes                | Re-hash changed files, write                                           |
| `'stale'`        | Yes (well-formed) | No (fingerprint mismatch)      | Yes                | Discard entries, optionally migrate payloads, write                    |
| `'staleVersion'` | Yes (well-formed) | No (`version` differs)         | Yes                | As above, plus check `session.diskVersion` for version-aware migration |
| `'missing'`      | No                | —                              | No                 | Write fresh                                                            |
| `'lockFailed'`   | —                 | —                              | —                  | Retry later                                                            |

`'stale'` and `'staleVersion'` both keep the on-disk buffer readable so callers can migrate `compressedPayloads` / `uncompressedPayloads` / `payloadValueN` across config changes. `'missing'` covers genuinely unreadable files (no file, truncated header, bad magic, corrupt body) — never thrown, always reported via this status so callers can recover by writing fresh.

**Session methods:**

- **`write(options?)`** — hashes unresolved entries, compresses, writes to disk, releases lock. Can only be called once. Options: `payloadValue0..3`, `compressedPayloads`, `uncompressedPayloads`, `signal`. On a lock-only session (`lockOnly === true`) it writes a fresh cache from the supplied options, reusing the already-held lock.
- **`resolve(signal?)`** — completes stat + hash for ALL files, returns `FileHashCacheEntries`. Can be called before `write()`. See below.
- **`close()`** — releases the lock. Also called automatically by `using`.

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
      console.log(
        `Changed: ${entry.path} (${entry.size} bytes, hash: ${entry.contentHashHex})`,
      );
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
- `contentHash` — 16-byte xxHash3-128 as a Buffer (zero-copy view)
- `contentHashHex` — 32-char hex string (lazy, computed on first access)

`FileHashCacheEntries` supports `get(index)`, `find(path)`, and iteration.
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
- **Dynamic set updates** — `setFiles`/`add`/`remove`/`setPaths` mutate a live watcher with no
  teardown / re-subscribe.
- **Built-in debounce + coalescing** — `debounceMs` / `maxDebounceMs` / `leading`, per-path merge
  (create+delete cancels, delete+create → update).
- **Normalized paths** — forward-slash, absolute, comparable by identity to bundler ids.
- **Lifecycle for dev servers** — `unref` by default (never holds the process open), idempotent
  `close()`, `Symbol.dispose` / `Symbol.asyncDispose`, `AbortSignal`.

### Basic usage

```ts
import { watch } from "fast-fs-hash";

// `watch(options)` constructs and starts in one call (both are synchronous).
const w = watch({
  paths: "./src",
  ignore: ["node_modules", ".git", /\.log$/],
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

### Watched-set signal mode (the headline for build tools)

Pass the exact files you care about; get one debounced signal only when a member really changes:

```ts
const w = new Watcher({
  files: inputFiles, // roots auto-derived from the set
  debounceMs: 30,
  onChange() {
    rebuild(); // fires once per debounced burst, only if a member actually changed
  },
});
w.start();

// After each rebuild the input set may shift — update it live, no re-subscribe:
w.setFiles(nextInputFiles);
```

### Ignore rules

`ignore` accepts a mix of:

- **bare names** (e.g. `"node_modules"`, `".git"`) — a name with no path separator is ignored
  **anywhere** in the tree (expanded to `**/name` + `**/name/**`), the way `.gitignore` behaves;
- **glob strings** (e.g. `"**/*.log"`, `"dist/**"`) — matched against the root-relative path with a
  vendored git/rsync-style globstar matcher ([wildmatch](https://github.com/davvid/wildmatch),
  BSD 3-Clause) — no `std::regex`, identical behavior on every OS;
- **path strings with a separator** (e.g. `"src/generated"`) — matched as an absolute prefix and used
  to **prune** the watched tree (never recursed into);
- **`RegExp`** — applied to delivered event paths.

### Dispose

```ts
// The class exposes the standard disposal symbols. With a transpiler (TypeScript,
// esbuild, …) or a Node that supports the syntax, `using` auto-closes it:
using w = new Watcher({ paths: "./src", onChange }).start();
// ...auto-closed at scope exit.
// Otherwise call w.close() (or w[Symbol.dispose]()) explicitly — the methods work on Node 22.
```

### Snapshot / since (offline change detection)

Detect what changed while nothing was watching:

```ts
import { writeWatchSnapshot, getWatchEventsSince } from "fast-fs-hash";

await writeWatchSnapshot("./src", ".cache/watch.snap");
// …later, or on the next run:
const batch = await getWatchEventsSince("./src", ".cache/watch.snap"); // create/update/delete since
```

Change detection is stat-metadata based (size / mtime / inode) — more accurate than mtime-only.

Both calls walk the tree in one native pass, reading each entry's type, mtime, inode and size from the
directory enumeration itself rather than issuing a `stat` per file. This is the same walk the poll
backend runs on every interval.

<!-- WATCH_SNAPSHOT_BENCHMARKS:START -->

**writeWatchSnapshot (~5000 files):**

| Scenario                           | Mean                  | Hz       | Relative         |
| ---------------------------------- | --------------------- | -------- | ---------------- |
| native                             | 3.2 ms (3 245.3 µs)   | 308 op/s | **15.5× faster** |
| Node.js (sync, readdir + statSync) | 30.6 ms (30 574.6 µs) | 33 op/s  | **1.6× faster**  |
| Node.js (async, readdir + stat)    | 50.3 ms (50 332.6 µs) | 20 op/s  | baseline         |

**getWatchEventsSince — unchanged tree (~5000 files):**

| Scenario                       | Mean                  | Hz       | Relative        |
| ------------------------------ | --------------------- | -------- | --------------- |
| native                         | 4.2 ms (4 174.2 µs)   | 240 op/s | **7.2× faster** |
| Node.js (sync, re-walk + diff) | 30.1 ms (30 082.3 µs) | 33 op/s  | baseline        |

<!-- WATCH_SNAPSHOT_BENCHMARKS:END -->

### Live cache invalidation with `FileHashCache.watch()`

Bind a watcher to a [`FileHashCache`](#filehashcache--binary-cache-invalidation) to turn it into a
live incremental-build primitive. Changes to tracked files auto-invalidate the cache; the next
`open()` re-validates authoritatively (so a no-op save never forces a rebuild, and no file is read
twice). It's lock-safe — the cache's lock is only ever on the cache file, never on the source files,
so the watcher never contends with `open()`/`write()`.

The cache owns the watcher (one at a time) and keeps the watched set in sync with
`configure({ files })` automatically — reach it via `cache.watcher` for `pause`/`ref`, and stop with
`cache.closeWatcher()`.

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

| Option           | Type                         | Default | Description                                                                  |
| ---------------- | ---------------------------- | ------- | ---------------------------------------------------------------------------- |
| `paths`          | `string \| string[]`         | —       | Directories (recursive) and/or files to watch.                               |
| `files`          | `string[]`                   | —       | Known set → signal mode; roots auto-derived; filters events to members.      |
| `ignore`         | `(string \| RegExp \| fn)[]` | —       | Bare names, globs, path prefixes, RegExps, `(path, isDir) => boolean` fns.   |
| `debounceMs`     | `number`                     | `30`    | Debounce window before a batch is delivered.                                 |
| `maxDebounceMs`  | `number`                     | `300`   | Hard cap on how long debouncing may delay a batch.                           |
| `leading`        | `boolean`                    | `false` | Deliver the first change of a burst immediately, then debounce.              |
| `normalizePaths` | `boolean`                    | `true`  | Emit forward-slash, absolute paths.                                          |
| `followSymlinks` | `boolean`                    | `false` | Follow symlinked directories (cycle-guarded).                                |
| `directories`    | `boolean`                    | `false` | Also emit directory create/delete (`isDir`). Supported on all backends.      |
| `polling`        | `boolean`                    | `false` | Force the portable poll fallback instead of the OS-event backend.            |
| `pollIntervalMs` | `number`                     | `50`    | Poll interval for the poll/fallback backend.                                 |
| `maxQueue`       | `number`                     | `4096`  | Max batches buffered for a `for await` consumer before oldest drop→overflow. |
| `ref`            | `boolean`                    | `false` | Keep the process alive while watching.                                       |
| `signal`         | `AbortSignal`                | —       | Abort `start()` and close the watcher.                                       |
| `onChange`       | `(batch) => void`            | —       | Change listener (also attachable via `.on("change", …)`).                    |
| `onError`        | `(err) => void`              | —       | Error listener.                                                              |

Each `onChange` receives a `WatchBatch`: `{ events: { path, type, isDir }[], paths: string[], overflow: boolean }`.

The `Watcher` can also be consumed by pulling — `for await (const batch of w)` or `await w.once("change")` —
paused/resumed (`w.pause()` / `w.resume()`, re-entrant), and started/stopped synchronously (`w.start()` / `w.close()`).
While paused, events keep coalescing; `w.flush()` force-delivers what's buffered so far without lifting the pause.

### Watcher errors

`onError` receives a `WatchError` for backend problems — an `Error` subclass with a `code`:

| `code`     | Meaning                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------ |
| `EBACKEND` | Generic backend failure (permissions, unmounted root, subscription failed).                            |
| `ELIMIT`   | The OS watch/descriptor limit was hit — e.g. `inotify` max watches, or the kqueue file-descriptor cap. |

Codes are forward-compatible: treat an unknown code as `EBACKEND`.

```ts
import { watch, WatchError } from "fast-fs-hash";

watch({
  paths: "src",
  onChange: (b) => rebuild(b.paths),
  onError: (err) => {
    if (err instanceof WatchError && err.code === "ELIMIT") {
      // Out of OS watch slots — raise fs.inotify.max_user_watches, or fall back
      // to polling: watch({ paths: "src", polling: true, ... })
      console.error("watch limit reached:", err.message);
    } else {
      console.error(err);
    }
  },
});
```

A change listener that throws is forwarded to `onError` as its **original** error, not wrapped in
`WatchError` — so `instanceof WatchError` distinguishes "the watcher failed" from "your handler threw".
An `onError` that itself rejects is swallowed, so error handling can never re-enter itself.

Dropped events are a separate concern from errors: when the OS event queue overflows, the next batch
arrives with `overflow: true` rather than an `onError` call. See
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
| native               | 0.04 ms (42.5 µs) | 23 537 op/s | 4.6 GB/s   | **6.4× faster** |
| Node.js crypto (md5) | 0.3 ms (270.2 µs) | 3 702 op/s  | 730 MB/s   | baseline        |

**medium file (~49.9 KB):**

| Scenario             | Mean              | Hz          | Throughput | Relative        |
| -------------------- | ----------------- | ----------- | ---------- | --------------- |
| native               | 0.03 ms (29.5 µs) | 33 854 op/s | 1.7 GB/s   | **3.6× faster** |
| Node.js crypto (md5) | 0.1 ms (106.7 µs) | 9 371 op/s  | 468 MB/s   | baseline        |

**small file (~1.0 KB):**

| Scenario             | Mean              | Hz          | Relative        |
| -------------------- | ----------------- | ----------- | --------------- |
| native               | 0.03 ms (26.7 µs) | 37 471 op/s | **2.1× faster** |
| Node.js crypto (md5) | 0.06 ms (56.3 µs) | 17 748 op/s | baseline        |

<!-- HASHFILE_BENCHMARKS:END -->

### Parallel file hashing (705 files)

<!-- BENCHMARKS:START -->

| Scenario             | Mean                  | Hz      | Throughput | Relative        |
| -------------------- | --------------------- | ------- | ---------- | --------------- |
| native               | 10.8 ms (10 801.9 µs) | 93 op/s | 2.3 GB/s   | **3.2× faster** |
| Node.js crypto (md5) | 34.7 ms (34 667.4 µs) | 29 op/s | 713 MB/s   | baseline        |

<!-- BENCHMARKS:END -->

### In-memory buffer hashing

<!-- HASH_BUFFER_BENCHMARKS:START -->

**64 KB buffer:**

| Scenario           | Mean              | Hz           | Throughput | Relative         |
| ------------------ | ----------------- | ------------ | ---------- | ---------------- |
| native XXH3-128    | 0.001 ms (1.4 µs) | 706 111 op/s | 46.3 GB/s  | **46.9× faster** |
| Node.js crypto md5 | 0.07 ms (66.4 µs) | 15 049 op/s  | 986 MB/s   | baseline         |

**1 MB buffer:**

| Scenario           | Mean                | Hz          | Throughput | Relative         |
| ------------------ | ------------------- | ----------- | ---------- | ---------------- |
| native XXH3-128    | 0.02 ms (21.9 µs)   | 45 709 op/s | 47.9 GB/s  | **48.3× faster** |
| Node.js crypto md5 | 1.1 ms (1 056.3 µs) | 947 op/s    | 993 MB/s   | baseline         |

<!-- HASH_BUFFER_BENCHMARKS:END -->

### Hash files

```ts
import { digestFilesParallel, hashToHex } from "fast-fs-hash";

const digest = await digestFilesParallel([
  "package.json",
  "src/index.ts",
  "src/utils.ts",
]);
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
| native LZ4              | 0.7%  | 0.003 ms (3.0 µs) | 335 722 op/s | 22.0 GB/s  | **8.7× faster** |
| Node.js deflate level=1 | 1.0%  | 0.03 ms (25.9 µs) | 38 645 op/s  | 2.5 GB/s   | baseline        |

**decompress 64 KB:**

| Scenario        | Mean              | Hz           | Throughput | Relative        |
| --------------- | ----------------- | ------------ | ---------- | --------------- |
| native LZ4      | 0.002 ms (2.0 µs) | 492 178 op/s | 32.3 GB/s  | **4.0× faster** |
| Node.js deflate | 0.008 ms (8.2 µs) | 121 590 op/s | 8.0 GB/s   | baseline        |

**compress 1 MB:**

| Scenario                | Ratio | Mean              | Hz          | Throughput | Relative         |
| ----------------------- | ----- | ----------------- | ----------- | ---------- | ---------------- |
| native LZ4              | 0.4%  | 0.03 ms (34.3 µs) | 29 120 op/s | 30.5 GB/s  | **10.1× faster** |
| Node.js deflate level=1 | 0.7%  | 0.3 ms (348.0 µs) | 2 873 op/s  | 3.0 GB/s   | baseline         |

**decompress 1 MB:**

| Scenario        | Mean              | Hz          | Throughput | Relative        |
| --------------- | ----------------- | ----------- | ---------- | --------------- |
| native LZ4      | 0.03 ms (31.5 µs) | 31 771 op/s | 33.3 GB/s  | **2.4× faster** |
| Node.js deflate | 0.07 ms (74.2 µs) | 13 480 op/s | 14.1 GB/s  | baseline        |

<!-- LZ4_BENCHMARKS:END -->

```ts
import {
  lz4CompressBlock,
  lz4DecompressBlock,
  lz4CompressBound,
} from "fast-fs-hash";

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
import {
  lz4ReadAndCompress,
  lz4DecompressAndWrite,
  lz4DecompressBlock,
} from "fast-fs-hash";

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
| native                             | 0.04 ms (43.8 µs) | 22 844 op/s | 1.1 GB/s   | **2.5× faster** |
| Node.js (fs.open + read + compare) | 0.1 ms (107.6 µs) | 9 297 op/s  | 464 MB/s   | baseline        |

**equal files (~197.3 KB):**

| Scenario                           | Mean              | Hz          | Throughput | Relative        |
| ---------------------------------- | ----------------- | ----------- | ---------- | --------------- |
| native                             | 0.05 ms (52.5 µs) | 19 043 op/s | 3.8 GB/s   | **2.9× faster** |
| Node.js (fs.open + read + compare) | 0.1 ms (150.0 µs) | 6 667 op/s  | 1.3 GB/s   | baseline        |

**different content, same size (~49.9 KB):**

| Scenario                           | Mean              | Hz          | Throughput | Relative        |
| ---------------------------------- | ----------------- | ----------- | ---------- | --------------- |
| native                             | 0.04 ms (43.7 µs) | 22 874 op/s | 1.1 GB/s   | **2.4× faster** |
| Node.js (fs.open + read + compare) | 0.1 ms (106.5 µs) | 9 391 op/s  | 469 MB/s   | baseline        |

**different sizes (early exit):**

| Scenario                           | Mean              | Hz          | Relative        |
| ---------------------------------- | ----------------- | ----------- | --------------- |
| native                             | 0.04 ms (41.9 µs) | 23 890 op/s | **2.1× faster** |
| Node.js (fs.open + read + compare) | 0.09 ms (88.3 µs) | 11 328 op/s | baseline        |

<!-- FILES_EQUAL_BENCHMARKS:END -->

```ts
import { filesEqual } from "fast-fs-hash";

if (await filesEqual("output.bin", "expected.bin")) {
  console.log("Files are identical");
} else {
  console.log("Files differ (or one doesn't exist)");
}
```

| Function                   | Description                                                   |
| -------------------------- | ------------------------------------------------------------- |
| `filesEqual(pathA, pathB)` | Async byte-equality check on pool thread → `Promise<boolean>` |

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

<!-- FIND_PROJECT_ROOT_BENCHMARKS:START -->

**shallow (3 levels deep):**

| Scenario                    | Mean              | Hz          | Relative        |
| --------------------------- | ----------------- | ----------- | --------------- |
| native (sync)               | 0.03 ms (27.2 µs) | 36 732 op/s | **9.5× faster** |
| native (async)              | 0.04 ms (36.7 µs) | 27 231 op/s | **7.0× faster** |
| Node.js (sync, fs.statSync) | 0.1 ms (111.5 µs) | 8 968 op/s  | **2.3× faster** |
| Node.js (async, fs.stat)    | 0.3 ms (257.8 µs) | 3 880 op/s  | baseline        |

**deep (12 levels deep):**

| Scenario                    | Mean              | Hz          | Relative         |
| --------------------------- | ----------------- | ----------- | ---------------- |
| native (sync)               | 0.06 ms (65.0 µs) | 15 386 op/s | **10.5× faster** |
| native (async)              | 0.07 ms (72.1 µs) | 13 874 op/s | **9.5× faster**  |
| Node.js (sync, fs.statSync) | 0.3 ms (313.4 µs) | 3 191 op/s  | **2.2× faster**  |
| Node.js (async, fs.stat)    | 0.7 ms (682.1 µs) | 1 466 op/s  | baseline         |

**missing start path (tolerant fallback):**

| Scenario                    | Mean              | Hz          | Relative        |
| --------------------------- | ----------------- | ----------- | --------------- |
| native (sync)               | 0.05 ms (51.8 µs) | 19 292 op/s | **2.5× faster** |
| Node.js (sync, fs.statSync) | 0.1 ms (130.3 µs) | 7 673 op/s  | baseline        |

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

<!-- FIND_NEAREST_PROJECT_FILES_BENCHMARKS:START -->

**shallow (3 levels deep):**

| Scenario                    | Mean              | Hz          | Relative        |
| --------------------------- | ----------------- | ----------- | --------------- |
| native (sync)               | 0.01 ms (13.8 µs) | 72 669 op/s | **9.0× faster** |
| native (async)              | 0.02 ms (23.3 µs) | 42 904 op/s | **5.3× faster** |
| Node.js (sync, fs.statSync) | 0.05 ms (54.6 µs) | 18 316 op/s | **2.3× faster** |
| Node.js (async, fs.stat)    | 0.1 ms (123.5 µs) | 8 096 op/s  | baseline        |

**deep (12 levels deep):**

| Scenario                    | Mean              | Hz          | Relative         |
| --------------------------- | ----------------- | ----------- | ---------------- |
| native (sync)               | 0.04 ms (40.4 µs) | 24 727 op/s | **11.0× faster** |
| native (async)              | 0.05 ms (49.2 µs) | 20 322 op/s | **9.0× faster**  |
| Node.js (sync, fs.statSync) | 0.2 ms (206.9 µs) | 4 834 op/s  | **2.1× faster**  |
| Node.js (async, fs.stat)    | 0.4 ms (444.4 µs) | 2 250 op/s  | baseline         |

**missing start path (tolerant fallback):**

| Scenario                    | Mean              | Hz          | Relative        |
| --------------------------- | ----------------- | ----------- | --------------- |
| native (sync)               | 0.03 ms (31.6 µs) | 31 695 op/s | **2.2× faster** |
| Node.js (sync, fs.statSync) | 0.07 ms (69.6 µs) | 14 363 op/s | baseline        |

<!-- FIND_NEAREST_PROJECT_FILES_BENCHMARKS:END -->

```ts
import {
  findNearestProjectFiles,
  findNearestProjectFilesSync,
} from "fast-fs-hash";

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
| native (async)                         | 1.2 ms (1 232.8 µs) | 811 op/s | **1.5× faster** |
| native (sync)                          | 1.4 ms (1 433.2 µs) | 698 op/s | **1.3× faster** |
| Node.js (async, readdir withFileTypes) | 1.8 ms (1 782.4 µs) | 561 op/s | **1.0× faster** |
| Node.js (sync, readdir withFileTypes)  | 1.9 ms (1 852.5 µs) | 540 op/s | baseline        |

**recursive tree, files only (~5000):**

| Scenario                           | Mean                  | Hz       | Relative        |
| ---------------------------------- | --------------------- | -------- | --------------- |
| native (sync)                      | 2.1 ms (2 101.3 µs)   | 476 op/s | **7.0× faster** |
| native (async)                     | 2.1 ms (2 116.4 µs)   | 473 op/s | **6.9× faster** |
| Node.js (async, readdir recursive) | 3.2 ms (3 180.0 µs)   | 314 op/s | **4.6× faster** |
| Node.js (sync, readdir recursive)  | 14.7 ms (14 655.1 µs) | 68 op/s  | baseline        |

**all entries — macOS O(1) fast path (5000):**

| Scenario                 | Mean                | Hz           | Relative          |
| ------------------------ | ------------------- | ------------ | ----------------- |
| native (sync)            | 0.003 ms (2.6 µs)   | 384 985 op/s | **701.7× faster** |
| native (async)           | 0.01 ms (10.2 µs)   | 97 933 op/s  | **178.5× faster** |
| Node.js (async, readdir) | 1.8 ms (1 779.8 µs) | 562 op/s     | **1.0× faster**   |
| Node.js (sync, readdir)  | 1.8 ms (1 822.6 µs) | 549 op/s     | baseline          |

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

// Sum across several directories in one scan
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
| `max`        | `number`             | `0`     | Stop once this many match. `0` = no limit.                             |
| `recursive`  | `boolean`            | `false` | Descend into subdirectories.                                           |
| `onlyFiles`  | `boolean`            | `false` | Count only regular files (exclude dirs / symlinks). Opts out of O(1).  |
| `skipHidden` | `boolean`            | `false` | Exclude dot-prefixed names (don't descend dot-dirs). Opts out of O(1). |

---

## Directory Stats

Count entries — broken down into **files / dirs / others** — and sum the files' sizes in a single native
pass. That's the count-plus-total-bytes you'd otherwise build from a `readdir` + a `stat` per file (each
`stat` a separate syscall / async round-trip). `bytes` is a `bigint`, so multi-terabyte trees never lose
precision. On Windows the size comes free from the directory read; on POSIX only regular files are `lstat`'d.

Takes the exact same options as [`countFiles`](#count-files) (`match`, `extensions`, `max`, `recursive`,
`onlyFiles`, `skipHidden`) and accepts an array of directories to sum across them. Every entry is tallied
by default; `bytes` always sums regular-file sizes only. Tolerant — a missing or unreadable directory
yields all-zeros.

The result is `{ count, files, dirs, others, bytes }`: `count` = total matched entries, `files` /
`dirs` / `others` = the per-type breakdown (others = symlinks / fifos / …), and `bytes` = summed
regular-file size as a `bigint`.

<!-- DIR_STATS_BENCHMARKS:START -->

**flat directory (5000 files):**

| Scenario                           | Mean                  | Hz       | Relative         |
| ---------------------------------- | --------------------- | -------- | ---------------- |
| native (sync)                      | 2.0 ms (1 960.2 µs)   | 510 op/s | **25.8× faster** |
| native (async)                     | 2.0 ms (1 977.0 µs)   | 506 op/s | **25.5× faster** |
| Node.js (sync, readdir + statSync) | 15.3 ms (15 337.4 µs) | 65 op/s  | **3.3× faster**  |
| Node.js (async, readdir + stat)    | 50.5 ms (50 497.5 µs) | 20 op/s  | baseline         |

**recursive tree (~5000 files):**

| Scenario                           | Mean                  | Hz       | Relative         |
| ---------------------------------- | --------------------- | -------- | ---------------- |
| native (sync)                      | 2.9 ms (2 885.3 µs)   | 347 op/s | **18.3× faster** |
| native (async)                     | 2.9 ms (2 912.8 µs)   | 343 op/s | **18.1× faster** |
| Node.js (sync, readdir + statSync) | 27.8 ms (27 808.2 µs) | 36 op/s  | **1.9× faster**  |
| Node.js (async, readdir + stat)    | 52.8 ms (52 845.7 µs) | 19 op/s  | baseline         |

<!-- DIR_STATS_BENCHMARKS:END -->

```ts
import { dirStats, dirStatsSync } from "fast-fs-hash";

const { count, files, dirs, bytes } = await dirStats("dist", {
  recursive: true,
});
console.log(`${count} entries (${files} files, ${dirs} dirs), ${bytes} bytes`); // bytes is a bigint

// Total size of just the .js bundles
const js = await dirStats("dist", { recursive: true, extensions: "js" });
console.log(
  `${(Number(js.bytes) / 1e6).toFixed(1)} MB across ${js.files} files`,
);

// Sync variant
const here = dirStatsSync(".");
```

| Function                      | Description                                                      |
| ----------------------------- | ---------------------------------------------------------------- |
| `dirStats(dir, options?)`     | Breakdown + summed size on the pool thread → `Promise<DirStats>` |
| `dirStatsSync(dir, options?)` | Breakdown + summed size synchronously → `DirStats`               |

`DirStats` is `{ count: number; files: number; dirs: number; others: number; bytes: bigint }`.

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
are ever deleted — directories and symlinks are never touched, subdirectories are never entered.

The common "cache not full yet" call is made cheap: below `minEntries` (default `maxCount + 1` in the
count-only case) it bails **before any `stat`, sort, or delete** — an O(1) directory-size read on macOS
(`getattrlist`). `dryRun` reports what _would_ be removed without touching disk. Tolerant — unreadable
directories and in-use files (e.g. a Windows open handle) are left in place. Pass an array of directories
to prune them together under one shared budget.

<!-- PRUNE_FILES_BENCHMARKS:START -->

**prune scan — over budget, dryRun (5000):**

| Scenario                               | Mean                  | Hz       | Relative        |
| -------------------------------------- | --------------------- | -------- | --------------- |
| native (sync)                          | 2.3 ms (2 287.5 µs)   | 437 op/s | **7.5× faster** |
| native (async)                         | 2.3 ms (2 307.1 µs)   | 433 op/s | **7.4× faster** |
| Node.js (async, readdir + stat + sort) | 14.0 ms (14 049.4 µs) | 71 op/s  | **1.2× faster** |
| Node.js (sync, readdir + stat + sort)  | 17.1 ms (17 068.3 µs) | 59 op/s  | baseline        |

**nothing to prune — macOS O(1) guard (5000):**

| Scenario                       | Mean                | Hz           | Relative          |
| ------------------------------ | ------------------- | ------------ | ----------------- |
| native (sync)                  | 0.003 ms (3.1 µs)   | 324 497 op/s | **591.4× faster** |
| native (async)                 | 0.009 ms (9.1 µs)   | 109 998 op/s | **200.5× faster** |
| Node.js (async, readdir count) | 1.7 ms (1 747.6 µs) | 572 op/s     | **1.0× faster**   |
| Node.js (sync, readdir count)  | 1.8 ms (1 822.4 µs) | 549 op/s     | baseline          |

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

// Preview only — nothing is deleted
const plan = await pruneFilesSync("dist", { maxCount: 10, dryRun: true });
```

| Function                        | Description                                                     |
| ------------------------------- | --------------------------------------------------------------- |
| `pruneFiles(dir, options?)`     | Prune surplus files on the pool thread → `Promise<PruneResult>` |
| `pruneFilesSync(dir, options?)` | Prune synchronously → `PruneResult`                             |

`dir` is a directory path or an array of them. `options`:

| Option          | Type                 | Default | Description                                                              |
| --------------- | -------------------- | ------- | ------------------------------------------------------------------------ |
| `match`         | `string \| string[]` | —       | Glob(s) selecting which file names are candidates.                       |
| `extensions`    | `string \| string[]` | —       | Extension(s) selecting candidates, dot optional. Case-sensitive.         |
| `group`         | `string \| string[]` | —       | Suffixes that group sidecar files into one unit pruned together.         |
| `maxCount`      | `number`             | `0`     | Keep at most N newest units. `0` = no count limit.                       |
| `maxAgeMs`      | `number`             | `0`     | Delete units older than this many ms. `0` = no age limit.                |
| `maxTotalBytes` | `number \| bigint`   | `0`     | Keep newest units under this byte budget. `0` = no size limit.           |
| `minFreeBytes`  | `number \| bigint`   | `0`     | Delete oldest until the volume has this many bytes free. `0` = disabled. |
| `maxDeletes`    | `number`             | `0`     | Cap files deleted per call (bounds latency). `0` = unlimited.            |
| `minEntries`    | `number`             | auto    | Skip unless the dir holds ≥ this many entries (O(1) on macOS).           |
| `dryRun`        | `boolean`            | `false` | Report what would be deleted without deleting anything.                  |
| `skipHidden`    | `boolean`            | `true`  | Exclude dot-prefixed names from the candidate set.                       |

Only regular files are ever candidates — directories, symlinks and (by default) dot-prefixed names are
never touched, and subdirectories are never entered. Note `skipHidden` defaults to `true` here but to
`false` on `countFiles`/`dirStats`: those read, this one deletes. When `maxDeletes` caps a call the
stalest units go first, so repeated calls drain a backlog oldest-to-newest.

`PruneResult` is `{ scanned: number; deleted: number; deletedBytes: bigint; errors: number; kept: number }` —
`errors` counts files that were slated for deletion but could not be unlinked (in-use / permission), so a
fully successful prune has `errors: 0`.

---

## Global Throttle

Run a chore **at most once per interval, across the whole process** — including every
`worker_thread`. Built for the case where several parts of a build (or several workers) would
otherwise each kick off the same global job: pruning a cache directory, refreshing an index,
warming something expensive.

```ts
import { throttle, pruneFiles } from "fast-fs-hash";

// Prune the cache dir at most once an hour, no matter how many times this runs.
if (throttle(`prune:${cacheDir}`, 60 * 60_000)) {
  await pruneFiles(cacheDir, {
    match: "*.fsh",
    maxAgeMs: 7 * 24 * 60 * 60_000,
  });
}
```

The registry lives in the native addon rather than a JavaScript `Map` for one reason: a `Map` is
per-isolate, so eight workers would each prune the same directory. The claim is taken **before**
the work starts, so two concurrent callers can never both win.

For async work, `throttleAsync` handles the claim, the release-on-failure, and in-isolate
deduplication for you:

```ts
import { throttleAsync } from "fast-fs-hash";

// Only one of these actually prunes; the other waits for it and resolves to undefined.
const [a, b] = await Promise.all([
  throttleAsync(`prune:${cacheDir}`, 60 * 60_000, () =>
    pruneFiles(cacheDir, opts),
  ),
  throttleAsync(`prune:${cacheDir}`, 60 * 60_000, () =>
    pruneFiles(cacheDir, opts),
  ),
]);
```

| Function                        | Description                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `throttle(key, ttlMs)`          | `true` exactly once per interval, process-wide. The winner owns the work; everyone else must skip.         |
| `throttleAsync(key, ttlMs, fn)` | Run `fn` at most once per interval. Resolves to `fn`'s value for the caller that ran it, else `undefined`. |
| `throttleRelease(key)`          | Drop a claim so the next caller retries instead of waiting out the interval.                               |
| `throttleCount()`               | Number of live claims. Diagnostics.                                                                        |
| `throttleClearAll()`            | Drop every claim, in every thread. Intended for tests.                                                     |

### Global Throttle notes

- Nothing is persisted — a new process starts empty. This throttles work _within_ a process
  (a dev server, a watch-mode build), not across separate CLI invocations.
- "Process-global" means one loaded copy of the addon. Two different installs of `fast-fs-hash`
  in the same `node_modules` tree load separate binaries and therefore keep separate registries;
  dedupe the dependency if you rely on this.
- `throttleAsync` releases the claim if `fn` rejects, so a failure can be retried immediately, and
  the rejection propagates to every caller sharing that run.
- A `ttlMs` of `0` or less always returns `true` and records nothing.
- The table is bounded (4096 entries). It sweeps expired keys when it grows past 1024, and evicts
  the entries closest to expiry if a sweep frees too little — no timers, nothing to clean up.
- Work that outlives its own interval becomes claimable again, which is intended: a TTL is meant to
  be longer than the work it guards.

---

## Utility Functions

| Function                                             | Description                                                          |
| ---------------------------------------------------- | -------------------------------------------------------------------- |
| `hashToHex(digest)`                                  | Convert a 16-byte digest to a 32-char hex string                     |
| `hashesToHexArray(digests)`                          | Convert an array of digests to hex strings                           |
| `findCommonRootPath(files, baseRoot?, allowedRoot?)` | Longest common parent directory of file paths                        |
| `normalizeFilePaths(rootPath, files)`                | Resolve, sort, deduplicate paths relative to root                    |
| `toRelativePath(rootPath, filePath)`                 | Single path → clean unix-style relative path (or null)               |
| `threadPoolTrim()`                                   | Wake idle native pool threads so they self-terminate and free memory |

---

## Environment Variables

| Variable                            | Default     | Description                                                                                                                                                     |
| ----------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FAST_FS_HASH_ISA`                  | auto-detect | Override SIMD variant: `avx512`, `avx2`, or `baseline` (x64 only)                                                                                               |
| `FAST_FS_HASH_POOL_IDLE_TIMEOUT_MS` | `15000`     | Idle timeout for native pool threads (1–3600000 ms). Threads self-terminate after this duration with no work. They respawn automatically when new work arrives. |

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
npm test            # run tests
npm run bench       # run benchmarks
```

> **Note:** `git clone --recurse-submodules` is required to pull `deps/xxHash` (the xxHash
> source used by the native addon).

### Git submodule (xxHash)

The `deps/xxHash/` directory is a git submodule pointing to [xxHash](https://github.com/Cyan4973/xxHash) v0.8.3.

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
