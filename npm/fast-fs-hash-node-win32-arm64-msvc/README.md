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
a "watched-set" change signal, and stat-metadata change confirmation (size/mtime/inode) — and a
**native [source-map reader](#sourcemap--native-source-map-reader)** that decodes a multi-MB `.map`
in C++ without putting it on the JS heap.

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
  - [SourceMap](#sourcemap--native-source-map-reader) — decode a `.map` in C++, off the JS heap
- Filesystem helpers
  - [File Comparison](#file-comparison) — byte-exact `filesEqual`
  - [Find Project Root](#find-project-root) / [Find Nearest Project Files](#find-nearest-project-files)
  - [Find Nearest File](#find-nearest-file) — walk up for a named file, optionally reading it in the same pass
  - [Count Files](#count-files) / [Directory Stats](#directory-stats)
  - [Prune Files](#prune-files) — retention policies for cache directories, including node's compile cache
  - [Global Leases](#global-leases) — run a chore at most once per interval, process-wide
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
| **Remap a bundled stack frame**               | [`SourceMap`](#sourcemap--native-source-map-reader)                                                    |
| **Compare two files**                         | [`filesEqual`](#file-comparison)                                                                       |
| **Locate a project root**                     | [`findProjectRoot`, `findNearestProjectFiles`](#find-project-root)                                     |
| **Find the nearest file walking up**          | [`findNearestFile`](#find-nearest-file)                                                                |
| **Count / measure a directory**               | [`countFiles`, `dirStats`](#count-files)                                                               |
| **Enforce cache retention**                   | [`pruneFiles`, `removeFiles`](#prune-files)                                                            |
| **Reclaim node's compile cache**              | [`pruneNodeCompileCache`](#prunenodecompilecache)                                                      |
| **Run a chore once per interval**             | [`tryLease`, `withLease`](#global-leases)                                                              |
| **Compress a block**                          | [`lz4CompressBlock`, `lz4DecompressBlock`, `lz4ReadAndCompress`](#lz4-block-compression)               |
| **Normalize paths**                           | [`toRelativePath`, `normalizeFilePaths`, `findCommonRootPath`](#utility-functions)                     |
| **Release pool memory**                       | [`threadPoolTrim`](#utility-functions)                                                                 |

Most functions have a `…Sync` counterpart where a synchronous version makes sense
(`findProjectRootSync`, `countFilesSync`, `dirStatsSync`, `pruneFilesSync`, `removeFilesSync`,
`pruneNodeCompileCacheSync`, `findNearestFileSync`, `findNearestProjectFilesSync`).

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
| no change          | 0.5 ms (506.3 µs)     | 1 975 op/s | 1 392 586 files/s | —          |
| 1 file changed     | 0.8 ms (805.6 µs)     | 1 241 op/s | 875 150 files/s   | —          |
| many files changed | 2.3 ms (2 276.9 µs)   | 439 op/s   | 309 631 files/s   | 10.8 GB/s  |
| no existing cache  | 10.4 ms (10 427.6 µs) | 96 op/s    | 67 609 files/s    | 2.4 GB/s   |
| overwrite          | 10.3 ms (10 332.6 µs) | 97 op/s    | 68 231 files/s    | 2.4 GB/s   |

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

**Constructor:** `new FileHashCache({ cachePath, files?, rootPath?, version?, fingerprint?, lockTimeoutMs?, touchOnUse? })`

**Cache configuration** (mutable between opens):

- **`configure(opts)`** — set multiple config fields at once: `cachePath`, `files`, `rootPath`, `version`, `fingerprint`, `lockTimeoutMs`, `touchOnUse`
- Setters: `cache.cachePath`, `cache.files`, `cache.rootPath`, `cache.version`, `cache.fingerprint`, `cache.lockTimeoutMs`, `cache.touchOnUse`
- **`touchOnUse`** — stamp the cache file's mtime on every hit so it records last *use*; pairs with `pruneFiles({ maxAgeMs })` to make an LRU. See [Last-used, not last-written](#last-used-not-last-written-touchonuse). Default `false`.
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
| native                             | 3.3 ms (3 260.5 µs)   | 307 op/s | **15.6× faster** |
| Node.js (sync, readdir + statSync) | 29.4 ms (29 426.2 µs) | 34 op/s  | **1.7× faster**  |
| Node.js (async, readdir + stat)    | 50.7 ms (50 718.3 µs) | 20 op/s  | baseline         |

**getWatchEventsSince — unchanged tree (~5000 files):**

| Scenario                       | Mean                  | Hz       | Relative        |
| ------------------------------ | --------------------- | -------- | --------------- |
| native                         | 3.6 ms (3 634.7 µs)   | 275 op/s | **8.2× faster** |
| Node.js (sync, re-walk + diff) | 29.8 ms (29 798.0 µs) | 34 op/s  | baseline        |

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
| native               | 0.04 ms (42.6 µs) | 23 458 op/s | 4.6 GB/s   | **6.5× faster** |
| Node.js crypto (md5) | 0.3 ms (275.9 µs) | 3 624 op/s  | 715 MB/s   | baseline        |

**medium file (~49.9 KB):**

| Scenario             | Mean              | Hz          | Throughput | Relative        |
| -------------------- | ----------------- | ----------- | ---------- | --------------- |
| native               | 0.03 ms (29.8 µs) | 33 550 op/s | 1.7 GB/s   | **3.7× faster** |
| Node.js crypto (md5) | 0.1 ms (111.3 µs) | 8 984 op/s  | 448 MB/s   | baseline        |

**small file (~1.0 KB):**

| Scenario             | Mean              | Hz          | Relative        |
| -------------------- | ----------------- | ----------- | --------------- |
| native               | 0.02 ms (25.0 µs) | 40 025 op/s | **2.3× faster** |
| Node.js crypto (md5) | 0.06 ms (56.7 µs) | 17 649 op/s | baseline        |

<!-- HASHFILE_BENCHMARKS:END -->

### Parallel file hashing (705 files)

<!-- BENCHMARKS:START -->

| Scenario             | Mean                  | Hz      | Throughput | Relative        |
| -------------------- | --------------------- | ------- | ---------- | --------------- |
| native               | 10.3 ms (10 287.3 µs) | 97 op/s | 2.4 GB/s   | **3.4× faster** |
| Node.js crypto (md5) | 35.0 ms (35 001.9 µs) | 29 op/s | 706 MB/s   | baseline        |

<!-- BENCHMARKS:END -->

### In-memory buffer hashing

<!-- HASH_BUFFER_BENCHMARKS:START -->

**64 KB buffer:**

| Scenario           | Mean              | Hz           | Throughput | Relative         |
| ------------------ | ----------------- | ------------ | ---------- | ---------------- |
| native XXH3-128    | 0.001 ms (1.4 µs) | 706 460 op/s | 46.3 GB/s  | **47.0× faster** |
| Node.js crypto md5 | 0.07 ms (66.5 µs) | 15 042 op/s  | 986 MB/s   | baseline         |

**1 MB buffer:**

| Scenario           | Mean                | Hz          | Throughput | Relative         |
| ------------------ | ------------------- | ----------- | ---------- | ---------------- |
| native XXH3-128    | 0.02 ms (21.9 µs)   | 45 762 op/s | 48.0 GB/s  | **48.4× faster** |
| Node.js crypto md5 | 1.1 ms (1 057.1 µs) | 946 op/s    | 992 MB/s   | baseline         |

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
| native LZ4              | 0.7%  | 0.003 ms (2.9 µs) | 343 809 op/s | 22.5 GB/s  | **8.8× faster** |
| Node.js deflate level=1 | 1.0%  | 0.03 ms (25.6 µs) | 39 011 op/s  | 2.6 GB/s   | baseline        |

**decompress 64 KB:**

| Scenario        | Mean              | Hz           | Throughput | Relative        |
| --------------- | ----------------- | ------------ | ---------- | --------------- |
| native LZ4      | 0.002 ms (2.0 µs) | 495 770 op/s | 32.5 GB/s  | **3.8× faster** |
| Node.js deflate | 0.008 ms (7.7 µs) | 129 810 op/s | 8.5 GB/s   | baseline        |

**compress 1 MB:**

| Scenario                | Ratio | Mean              | Hz          | Throughput | Relative         |
| ----------------------- | ----- | ----------------- | ----------- | ---------- | ---------------- |
| native LZ4              | 0.4%  | 0.03 ms (34.3 µs) | 29 159 op/s | 30.6 GB/s  | **10.1× faster** |
| Node.js deflate level=1 | 0.7%  | 0.3 ms (345.4 µs) | 2 896 op/s  | 3.0 GB/s   | baseline         |

**decompress 1 MB:**

| Scenario        | Mean              | Hz          | Throughput | Relative        |
| --------------- | ----------------- | ----------- | ---------- | --------------- |
| native LZ4      | 0.03 ms (32.1 µs) | 31 169 op/s | 32.7 GB/s  | **2.3× faster** |
| Node.js deflate | 0.08 ms (75.0 µs) | 13 325 op/s | 14.0 GB/s  | baseline        |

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

## SourceMap — Native source-map reader

A Source Map v3 reader that decodes in C++ into a flat segment table which never enters the JS
heap. It exists for one moment: the first stack trace in a worker, where `JSON.parse` on a
multi-MB `.map` plus a VLQ decoder allocating an array per segment is at its most expensive.

It is also published on its own subpath, for the caller that has to stay cheap — a synchronous
`require` inside `Error.prepareStackTrace`, where a process that never throws should pay nothing:

```ts
import { SourceMap } from "fast-fs-hash/source-map"; // ~19 KB instead of the ~70 KB index
```

Both spellings give the *same* class (the two entry points share one chunk), so `instanceof` holds
across them and the native addon is loaded once.

On a real 4.6 MB rolldown map (1131 sources, 222 generated lines × ~3900 segments each):

| Reading the map                | Cold open + 10 lookups | Retained             |
| ------------------------------ | ---------------------- | -------------------- |
| `SourceMap`                    | **4.2 ms**             | ~17 MB native        |
| A typical JS reader            | 20–23 ms               | ~170 MB of JS heap   |

**Read the next paragraph before reaching for it as a general speed-up.** Per-query, native
_loses_: a single `originalPositionFor` costs ~20 ns of N-API floor plus ~20 ns marshalling before
any work, where a pure-JS reader answers in ~23 ns. What wins is the decode, and
`originalPositionsFor` — a whole stack in one call, ~17 ns/frame. Query one frame at a time in a
hot loop and you have made things slower.

```ts
import { SourceMap } from "fast-fs-hash";

// `null` when the file is missing or unreadable; throws on a malformed map.
const map = SourceMap.openSync("dist/bundle.js.map");

// Spec coordinates: generated + original lines are 1-based, columns 0-based.
const pos = map?.originalPositionFor(1, 4213);
// → { source: "src/app.ts", line: 42, column: 7, name: "render" }
```

`openFor` / `openForSync` take the **generated** file instead and follow its
`//# sourceMappingURL=` — relative paths, `file:` URLs, inline `data:` maps (base64 or
percent-encoded), and a sibling `.map` fallback. `http(s):` returns `null`. `parse` takes the JSON
directly when you already have it in memory.

### Querying without allocating

`originalPositionFor` allocates a `SourceMapPosition` and marshals two strings per call. Inside an
`Error.prepareStackTrace` hook — where this reader earns its keep — neither is wanted:

```ts
const out = new Int32Array(4); // [sourceIndex, line, column, nameIndex]
if (map.originalPositionForTo(line, column - 1, out)) {
  const source = map.sourceAt(out[0]); // resolved against the map's directory, cached per index
  console.log(`${source}:${out[1] + 1}:${out[2] + 1}`);
}
```

`originalPositionForTo` writes 0-based line/column and returns `false` when nothing maps.
`originalPositionsFor` takes packed `[line, column, …]` input and fills the same 4-int records for
a whole stack in a single crossing.

### Notes

- **Sectioned (index) maps are not supported** and are rejected by name — the one real format gap.
- Native memory is released on GC; call `dispose()` to release it immediately. The size is declared
  to V8 so its heuristics account for it, but it does **not** appear in
  `process.memoryUsage().external`, which counts only ArrayBuffer storage.
- A missing or unreadable file gives `null`; a malformed map **throws**, because that is a real
  diagnostic rather than an expected absence. The `openFor*` variants are the exception — they run
  inside stack-trace formatting, where throwing would turn an error into a worse one, so they
  return `null`.

---

## File Comparison

Compare two files for byte-equality asynchronously on a native pool thread. Opens both files,
compares sizes via `fstat`, then reads in lockstep chunks with `memcmp`. Returns `false` if
either file cannot be opened/read or if sizes differ — never throws.

<!-- FILES_EQUAL_BENCHMARKS:START -->

**equal files (~49.9 KB):**

| Scenario                           | Mean              | Hz          | Throughput | Relative        |
| ---------------------------------- | ----------------- | ----------- | ---------- | --------------- |
| native                             | 0.04 ms (40.3 µs) | 24 801 op/s | 1.2 GB/s   | **2.7× faster** |
| Node.js (fs.open + read + compare) | 0.1 ms (108.7 µs) | 9 197 op/s  | 459 MB/s   | baseline        |

**equal files (~197.3 KB):**

| Scenario                           | Mean              | Hz          | Throughput | Relative        |
| ---------------------------------- | ----------------- | ----------- | ---------- | --------------- |
| native                             | 0.05 ms (52.6 µs) | 19 017 op/s | 3.8 GB/s   | **2.9× faster** |
| Node.js (fs.open + read + compare) | 0.2 ms (151.7 µs) | 6 592 op/s  | 1.3 GB/s   | baseline        |

**different content, same size (~49.9 KB):**

| Scenario                           | Mean              | Hz          | Throughput | Relative        |
| ---------------------------------- | ----------------- | ----------- | ---------- | --------------- |
| native                             | 0.04 ms (43.9 µs) | 22 792 op/s | 1.1 GB/s   | **2.4× faster** |
| Node.js (fs.open + read + compare) | 0.1 ms (106.4 µs) | 9 396 op/s  | 469 MB/s   | baseline        |

**different sizes (early exit):**

| Scenario                           | Mean              | Hz          | Relative        |
| ---------------------------------- | ----------------- | ----------- | --------------- |
| native                             | 0.04 ms (42.4 µs) | 23 591 op/s | **2.1× faster** |
| Node.js (fs.open + read + compare) | 0.09 ms (87.8 µs) | 11 389 op/s | baseline        |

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
| native (sync)               | 0.03 ms (27.2 µs) | 36 755 op/s | **9.7× faster** |
| native (async)              | 0.04 ms (36.6 µs) | 27 351 op/s | **7.2× faster** |
| Node.js (sync, fs.statSync) | 0.1 ms (115.5 µs) | 8 654 op/s  | **2.3× faster** |
| Node.js (async, fs.stat)    | 0.3 ms (263.7 µs) | 3 793 op/s  | baseline        |

**deep (12 levels deep):**

| Scenario                    | Mean              | Hz          | Relative         |
| --------------------------- | ----------------- | ----------- | ---------------- |
| native (sync)               | 0.06 ms (62.7 µs) | 15 946 op/s | **11.2× faster** |
| native (async)              | 0.08 ms (77.6 µs) | 12 890 op/s | **9.1× faster**  |
| Node.js (sync, fs.statSync) | 0.3 ms (336.0 µs) | 2 976 op/s  | **2.1× faster**  |
| Node.js (async, fs.stat)    | 0.7 ms (703.2 µs) | 1 422 op/s  | baseline         |

**missing start path (tolerant fallback):**

| Scenario                    | Mean              | Hz          | Relative        |
| --------------------------- | ----------------- | ----------- | --------------- |
| native (sync)               | 0.05 ms (54.1 µs) | 18 486 op/s | **2.8× faster** |
| Node.js (sync, fs.statSync) | 0.1 ms (149.8 µs) | 6 676 op/s  | baseline        |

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
| native (sync)               | 0.01 ms (13.7 µs) | 73 227 op/s | **9.1× faster** |
| native (async)              | 0.02 ms (23.3 µs) | 42 837 op/s | **5.3× faster** |
| Node.js (sync, fs.statSync) | 0.05 ms (54.8 µs) | 18 262 op/s | **2.3× faster** |
| Node.js (async, fs.stat)    | 0.1 ms (124.4 µs) | 8 040 op/s  | baseline        |

**deep (12 levels deep):**

| Scenario                    | Mean              | Hz          | Relative         |
| --------------------------- | ----------------- | ----------- | ---------------- |
| native (sync)               | 0.04 ms (40.6 µs) | 24 649 op/s | **11.1× faster** |
| native (async)              | 0.05 ms (49.7 µs) | 20 114 op/s | **9.1× faster**  |
| Node.js (sync, fs.statSync) | 0.2 ms (213.0 µs) | 4 695 op/s  | **2.1× faster**  |
| Node.js (async, fs.stat)    | 0.5 ms (450.9 µs) | 2 218 op/s  | baseline         |

**missing start path (tolerant fallback):**

| Scenario                    | Mean              | Hz          | Relative        |
| --------------------------- | ----------------- | ----------- | --------------- |
| native (sync)               | 0.03 ms (31.9 µs) | 31 383 op/s | **2.3× faster** |
| Node.js (sync, fs.statSync) | 0.07 ms (74.6 µs) | 13 413 op/s | baseline        |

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

| Function                                     | Description                                            |
| -------------------------------------------- | ------------------------------------------------------ |
| `findNearestFile(startPath, names, options?)` | Walk up on a pool thread → `Promise<NearestFile>`      |
| `findNearestFileSync(startPath, names, options?)` | Blocking variant — tens of µs on a warm filesystem |

`names` is a single name or an array in priority order. `options`:

| Option     | Type      | Default | Description                                                              |
| ---------- | --------- | ------- | ------------------------------------------------------------------------ |
| `stopPath` | `string`  | —       | Stop at this directory (or any strict ancestor) without probing it.      |
| `read`     | `boolean` | `false` | Also return the matched file's bytes, read during the same walk.         |

`NearestFile` is `{ path: string | null; content: Buffer | null }`. `path` is `null` when nothing
matched. `content` is non-`null` only when `read` was requested **and** the read succeeded — a match
that could not be read (permission, over 64 MiB, deleted mid-walk) gives a non-`null` `path` with a
`null` `content`, so the two are worth checking separately.

The walk stops at the filesystem root, the user's home directory, or `stopPath`, whichever comes
first. A `startPath` that doesn't exist begins at its longest existing ancestor rather than throwing.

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
| native (async)                         | 1.2 ms (1 249.7 µs) | 800 op/s | **1.5× faster** |
| native (sync)                          | 1.3 ms (1 267.7 µs) | 789 op/s | **1.5× faster** |
| Node.js (async, readdir withFileTypes) | 1.8 ms (1 775.4 µs) | 563 op/s | **1.0× faster** |
| Node.js (sync, readdir withFileTypes)  | 1.9 ms (1 857.1 µs) | 538 op/s | baseline        |

**recursive tree, files only (~5000):**

| Scenario                           | Mean                  | Hz       | Relative        |
| ---------------------------------- | --------------------- | -------- | --------------- |
| native (async)                     | 2.0 ms (2 007.1 µs)   | 498 op/s | **7.3× faster** |
| native (sync)                      | 2.1 ms (2 098.1 µs)   | 477 op/s | **6.9× faster** |
| Node.js (async, readdir recursive) | 3.1 ms (3 118.9 µs)   | 321 op/s | **4.7× faster** |
| Node.js (sync, readdir recursive)  | 14.6 ms (14 577.1 µs) | 69 op/s  | baseline        |

**all entries — macOS O(1) fast path (5000):**

| Scenario                 | Mean                | Hz           | Relative          |
| ------------------------ | ------------------- | ------------ | ----------------- |
| native (sync)            | 0.003 ms (2.5 µs)   | 397 888 op/s | **733.1× faster** |
| native (async)           | 0.01 ms (10.6 µs)   | 94 055 op/s  | **173.3× faster** |
| Node.js (sync, readdir)  | 1.8 ms (1 814.6 µs) | 551 op/s     | **1.0× faster**   |
| Node.js (async, readdir) | 1.8 ms (1 842.4 µs) | 543 op/s     | baseline          |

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
precision. On Windows the size comes free from the directory read; on POSIX only regular files are `lstat`'d.

Takes the exact same options as [`countFiles`](#count-files) (`match`, `extensions`, `exclude`, `max`,
`recursive`, `onlyFiles`, `skipHidden`) and accepts an array of directories to sum across them. Every entry is tallied
by default; `bytes` always sums regular-file sizes only. Tolerant — a missing or unreadable directory
yields all-zeros.

The result is `{ count, files, dirs, others, bytes }`: `count` = total matched entries, `files` /
`dirs` / `others` = the per-type breakdown (others = symlinks / fifos / …), and `bytes` = summed
regular-file size as a `bigint`.

<!-- DIR_STATS_BENCHMARKS:START -->

**flat directory (5000 files):**

| Scenario                           | Mean                  | Hz       | Relative         |
| ---------------------------------- | --------------------- | -------- | ---------------- |
| native (async)                     | 2.3 ms (2 256.8 µs)   | 443 op/s | **24.1× faster** |
| native (sync)                      | 3.0 ms (3 007.6 µs)   | 332 op/s | **18.1× faster** |
| Node.js (sync, readdir + statSync) | 17.6 ms (17 562.5 µs) | 57 op/s  | **3.1× faster**  |
| Node.js (async, readdir + stat)    | 54.5 ms (54 468.3 µs) | 18 op/s  | baseline         |

**recursive tree (~5000 files):**

| Scenario                           | Mean                  | Hz       | Relative         |
| ---------------------------------- | --------------------- | -------- | ---------------- |
| native (async)                     | 2.8 ms (2 765.0 µs)   | 362 op/s | **19.2× faster** |
| native (sync)                      | 2.8 ms (2 770.3 µs)   | 361 op/s | **19.2× faster** |
| Node.js (sync, readdir + statSync) | 28.0 ms (27 956.3 µs) | 36 op/s  | **1.9× faster**  |
| Node.js (async, readdir + stat)    | 53.2 ms (53 226.8 µs) | 19 op/s  | baseline         |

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
| native (sync)                          | 2.3 ms (2 274.1 µs)   | 440 op/s | **6.9× faster** |
| native (async)                         | 2.4 ms (2 383.9 µs)   | 419 op/s | **6.6× faster** |
| Node.js (async, readdir + stat + sort) | 11.9 ms (11 917.3 µs) | 84 op/s  | **1.3× faster** |
| Node.js (sync, readdir + stat + sort)  | 15.8 ms (15 781.2 µs) | 63 op/s  | baseline        |

**nothing to prune — macOS O(1) guard (5000):**

| Scenario                       | Mean                | Hz           | Relative          |
| ------------------------------ | ------------------- | ------------ | ----------------- |
| native (sync)                  | 0.003 ms (3.1 µs)   | 318 941 op/s | **584.6× faster** |
| native (async)                 | 0.009 ms (9.3 µs)   | 107 939 op/s | **197.8× faster** |
| Node.js (async, readdir count) | 1.8 ms (1 782.6 µs) | 561 op/s     | **1.0× faster**   |
| Node.js (sync, readdir count)  | 1.8 ms (1 833.0 µs) | 546 op/s     | baseline          |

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
fully successful prune has `errors: 0`.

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
evicted tree is unlinked, its target untouched. A byte budget costs a tree walk per candidate to
measure it, where the file mode gets sizes for free from the scan.

### Several policies over one directory (`id`)

`leaseMs` and `minIntervalMs` are keyed on the directory, so two different policies over one directory
would take turns — the first to sweep silences the second for the whole interval. `id` names a policy
and separates both gates:

```ts
await pruneFiles(cacheDir, { id: "artifacts", match: "*.mjs", maxCount: 8, minIntervalMs: 60_000 });
await pruneFiles(cacheDir, { id: "entries", match: "entry.*.mjs", maxAgeMs: WEEK, minIntervalMs: 60_000 });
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

It evicts whole build directories by age, **never entries inside one**: an entry's mtime is when it was
_compiled_, so the hottest entry in a warm cache is also its oldest, and age inside a directory would
evict precisely backwards. The directory this process is using is pinned by name and can never be
evicted, however old — a year on one node version and one dependency tree is a warm cache, not a stale
one. Its mtime is refreshed on each sweep so "old" means _unused_ rather than merely fully warm.

Defaults: the root is the parent of `module.getCompileCacheDir()`, `maxAgeMs` 30 days, `minAgeMs` 1
day, and an on-disk gate of one sweep per day — so calling it on every process start is a `stat`. Pass
`dir` to sweep a root this process has not enabled (nothing is pinned then), plus `maxCount`,
`maxTotalBytes`, `minIntervalMs` or `dryRun` to tighten it. With no compile cache and no `dir` it
returns `{ ...zeros, skipped: true }` without touching anything.

| Function                              | Description                                            |
| ------------------------------------- | ------------------------------------------------------ |
| `pruneNodeCompileCache(options?)`     | Sweep on the pool thread → `Promise<PruneResult>`      |
| `pruneNodeCompileCacheSync(options?)` | Sweep synchronously → `PruneResult`                    |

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
`maxDeletes`, `dryRun`, `skipHidden` — and no policy fields. `exclude` is the only protection left
here, since there is no retention policy for `keep` to override. `group` only affects reporting here, since every unit
is deleted either way; it keeps the option shape swappable with `pruneFiles`. Pass at least one
filter: with none, every non-hidden direct file is deleted, which is rarely what you want. Build
patterns from untrusted text with [`escapeGlob`](#utility-functions).

---

### Last-used, not last-written (`touchOnUse`)

`pruneFiles` orders by mtime, and mtime records when a file was **written**. For a cache that is
written once and read every day that is the wrong question — and it fails in the worst direction:
an artifact that never changes is the oldest thing on disk *and* usually the dearest to rebuild, so
an age-based sweep evicts exactly what you most wanted to keep, on a fixed cycle.

`FileHashCache`'s `touchOnUse` stamps the cache file's mtime on every **hit**, so mtime becomes a
last-*used* time and the pair becomes a genuine LRU:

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

Only stamp the *manifest*. Touching the tracked artifacts themselves would change mtimes the cache
is watching, forcing a needless content re-hash on the next open.

### Never deleting something that is still in use

`pruneFiles` orders by mtime, which is only a *proxy* for "no longer needed" — a dependency bundled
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
  maxTotalBytes: 1 << 30,          // ceiling for the pathological case
  minAgeMs: 24 * 60 * 60_000,      // …but nothing from today
  keep: [currentArtifact, `${currentArtifact}.map`, manifest],
  leaseMs: 5_000,                  // once per burst, in this process
  minIntervalMs: 20 * 60_000,      // once per 20 min, across processes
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
import { tryLease, pruneFiles } from "fast-fs-hash";

// Prune the cache dir at most once an hour, no matter how many times this runs.
if (tryLease(`prune:${cacheDir}`, 60 * 60_000)) {
  await pruneFiles(cacheDir, {
    match: "*.fsh",
    maxAgeMs: 7 * 24 * 60 * 60_000,
  });
}
```

The registry lives in the native addon rather than a JavaScript `Map` for one reason: a `Map` is
per-isolate, so eight workers would each prune the same directory. The lease is taken **before**
the work starts, so two concurrent callers can never both win.

For async work, `withLease` handles the lease, the release-on-failure, and in-isolate
deduplication for you:

```ts
import { withLease } from "fast-fs-hash";

// Only one of these actually prunes; the other waits for it and resolves to undefined.
const [a, b] = await Promise.all([
  withLease(`prune:${cacheDir}`, 60 * 60_000, () =>
    pruneFiles(cacheDir, opts),
  ),
  withLease(`prune:${cacheDir}`, 60 * 60_000, () =>
    pruneFiles(cacheDir, opts),
  ),
]);
```

| Function                        | Description                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `tryLease(key, ttlMs)`          | `true` exactly once per interval, process-wide. The winner owns the work; everyone else must skip.         |
| `withLease(key, ttlMs, fn)` | Run `fn` at most once per interval. Resolves to `fn`'s value for the caller that ran it, else `undefined`. |
| `releaseLease(key)`          | Drop a lease so the next caller retries instead of waiting out the interval.                               |
| `clearLeases()`            | Drop every lease, in every thread. Intended for tests.                                                     |

### Global Leases notes

- Nothing is persisted — a new process starts empty. This scopes the guarantee to one process
  (a dev server, a watch-mode build), not across separate CLI invocations.
- "Process-global" means one loaded copy of the addon. Two different installs of `fast-fs-hash`
  in the same `node_modules` tree load separate binaries and therefore keep separate registries;
  dedupe the dependency if you rely on this.
- `withLease` releases the lease if `fn` rejects, so a failure can be retried immediately, and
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
| `normalizeFilePaths(rootPath, files, rejected?)`     | Resolve, sort, deduplicate paths relative to root; `rejected` collects those outside it |
| `toRelativePath(rootPath, filePath)`                 | Single path → clean unix-style relative path (or null)               |
| `toComparablePath(path)`                             | Canonical key for comparing paths from different subsystems          |
| `escapeGlob(text)`                                   | Escape literal text for use inside a glob pattern                    |
| `threadPoolTrim()`                                   | Wake idle native pool threads so they self-terminate and free memory |

`toComparablePath` exists for one specific failure: on Windows a bundler's module ids, a resolver's
output and user-supplied paths disagree on separator (`\` vs `/`) and drive-letter case, so
`Set.has`/`Map.get` between them silently miss. Key both sides with it and they match. It is a
**comparison key only** — never build a real filesystem path from the result. Free on POSIX (identity,
since `/` is already the separator and paths are case-sensitive), and it is the same canonical form
[`Watcher`](#file-watcher) puts its watched set into, so your maps agree with the paths it reports.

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
npm run test:ffh    # run this package's tests
npm run bench:ffh   # run this package's benchmarks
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
