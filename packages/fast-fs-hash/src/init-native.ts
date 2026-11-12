/**
 * Native binding loader — loads the C++ addon at module init time.
 *
 * @module
 * @internal
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { CACHE_ABI_VERSION, HEADER_SIZE, STATE_HEADER_SIZE } from "./file-hash-cache-format";
import type {
  DirStats,
  NearestFile,
  NearestProjectFiles,
  ProjectRoot,
  PruneResult,
  WriteFileAtomicResult,
} from "./public-types";
import { DIST_DIR } from "./utils";
import type { WatchBackendName } from "./watcher-types";

/** What the native watcher ignores: absolute paths with all under them, then four levels of gitignore lines, the
 *  highest with a match deciding: `final`, `rules` (each a .gitignore at every root), git's files, `defaults`. */
export interface WatchNativeIgnore {
  paths: readonly string[];
  /** Ignore on any root's match; nothing re-includes them. */
  final: readonly string[];
  /** Folders below a path's innermost root kept, final as `final`; -1: no limit. */
  depth: number;
  /** The innermost root's last match first. */
  rules: readonly string[];
  /** Only where no rule above matched, and outside every git work tree when `gitignore` is on. */
  defaults: readonly string[];
  /** Read git's ignore files inside each work tree, between `rules` and `defaults`; null: not read. */
  gitignore: WatchNativeGitEnv | null;
}

/** The environment git's config is found by, from the calling thread's `process.env` (a worker's own: native code
 *  reading the process environment would not see it). */
export interface WatchNativeGitEnv {
  home: string;
  xdgConfigHome: string;
  /** GIT_CONFIG_GLOBAL; null when unset. */
  configGlobal: string | null;
}

/** Opaque: the native ignore set built by `ignoreCreate`, shared by the watcher or snapshot it is passed to. */
export type WatchNativeIgnoreHandle = object;

/** Native watcher config passed to `watchStart`. All paths absolute, forward-slash. */
export interface WatchNativeConfig {
  /** The trees, watched by the ignore rules. */
  roots: readonly string[];
  /** The files watched whatever the rules say; null: none. */
  files: readonly string[] | null;
  ignore: WatchNativeIgnoreHandle;
  followSymlinks: boolean;
  directories: boolean;
  pollIntervalMs: number;
  debounceMs: number;
  maxDebounceMs: number;
  leading: boolean;
  alwaysStat: boolean;
  ref: boolean;
  /** A name from {@link BindingExportNative.watchBackends}. */
  backend: WatchBackendName;
  waitForGit: boolean;
}

/** Columnar batch delivered by the watcher (paths are forward-slash absolute).
 *  `types`/`dirs` are parallel to `paths`; `WatchEvent` objects are built lazily
 *  JS-side. `types` holds `WatchEventType` codes (1=create, 2=update, 3=delete). */
export interface WatchNativeBatch {
  paths: string[];
  types: Uint8Array;
  dirs: Uint8Array;
  /** With `alwaysStat` only: a file create's or update's size and mtimeMs, NaN for the other events. */
  sizes?: Float64Array | undefined;
  mtimes?: Float64Array | undefined;
}

/**
 * Counts and header fields of a decoded source map, read once per `SourceMap`.
 * Positional rather than named: building the eight property keys cost more than
 * a small map's entire parse. Unpacked immediately by the `SourceMap`
 * constructor and never exposed.
 */
export type SourceMapNativeMeta = [
  file: string,
  sourceRoot: string,
  sourceCount: number,
  nameCount: number,
  lineCount: number,
  segmentCount: number,
  hasSourcesContent: boolean,
  memoryBytes: number,
];

/** Shape of the native binding export. */
export interface BindingExportNative {
  digestBufferTo(input: Uint8Array, out: Uint8Array, outOffset?: number): Uint8Array;
  digestBufferRangeTo(
    input: Uint8Array,
    offset: number,
    length: number,
    out: Uint8Array,
    outOffset?: number,
  ): Uint8Array;
  digestStringTo(input: string, out: Uint8Array, outOffset?: number): Uint8Array;
  digestFileTo<TOut extends Uint8Array = Buffer>(
    path: string,
    out: TOut,
    outOffset?: number,
    throwOnError?: boolean,
  ): Promise<TOut>;
  encodedPathsDigestFilesParallelTo(
    pathsBuf: Uint8Array,
    concurrency: number,
    output: Uint8Array,
    outputOffset?: number,
    throwOnError?: boolean,
  ): Promise<Uint8Array>;
  encodedPathsDigestFilesSequentialTo(
    pathsBuf: Uint8Array,
    output: Uint8Array,
    outputOffset?: number,
    throwOnError?: boolean,
  ): Promise<Uint8Array>;
  streamAllocState(seedLow: number, seedHigh: number): object;
  streamReset(state: object, seedLow: number, seedHigh: number): void;
  streamAddBuffer(state: object, input: Uint8Array, offset?: number, length?: number): void;
  streamAddString(state: object, str: string): void;
  streamDigestTo(state: object, out: Uint8Array, offset?: number): Uint8Array;
  streamAddFile(state: object, path: string, throwOnError?: boolean): Promise<void>;
  streamAddFilesParallel(
    state: object,
    pathsBuf: Uint8Array,
    concurrency: number,
    throwOnError?: boolean,
  ): Promise<void>;
  streamAddFilesSequential(state: object, pathsBuf: Uint8Array, throwOnError?: boolean): Promise<void>;
  streamIsBusy(state: object): boolean;
  streamClone(dst: object, src: object): void;
  cacheOpen(
    stateBuf: Uint8Array,
    cachePath: Uint8Array,
    encodedPaths: Uint8Array,
    rootPath: Uint8Array,
    dirtyPaths?: Uint8Array | null,
    dirtyCount?: number,
  ): Promise<Buffer>;
  cacheOpenLockOnly(stateBuf: Uint8Array, cachePath: Uint8Array): Promise<void>;
  cacheWrite(
    stateBuf: Uint8Array,
    dataBuf: Uint8Array,
    encodedPaths: Uint8Array | null,
    rootPath: Uint8Array,
    compressedPayloads: readonly Uint8Array[] | null | undefined,
    uncompressedPayloads: readonly Uint8Array[] | null | undefined,
  ): Promise<number>;
  cacheWriteNew(
    stateBuf: Uint8Array,
    cachePath: Uint8Array,
    encodedPaths: Uint8Array,
    rootPath: Uint8Array,
    compressedPayloads: readonly Uint8Array[] | null | undefined,
    uncompressedPayloads: readonly Uint8Array[] | null | undefined,
    useHeldFd?: boolean,
  ): Promise<number>;
  cacheClose(stateBuf: Uint8Array): boolean;
  cacheIsLocked(cachePath: string): boolean;
  cacheWaitUnlocked(stateBuf: Uint8Array, cachePath: Uint8Array, lockTimeoutMs?: number): Promise<boolean>;
  cacheFireCancel(stateBuf: Uint8Array): void;
  cacheStatHash(stateBuf: Uint8Array, cachePath: Uint8Array): boolean;
  cacheFileStatGet(stateBuf: Uint8Array, cachePath: Uint8Array): void;
  filesEqual(pathA: string, pathB: string): Promise<boolean>;
  writeFileAtomic(path: string, data: string | ArrayBufferView | ArrayBuffer): Promise<WriteFileAtomicResult>;
  writeFileAtomicIfChanged(path: string, data: string | ArrayBufferView | ArrayBuffer): Promise<WriteFileAtomicResult>;
  /** POSIX only. `out` needs `pathCount + 2` slots: [0] kept, [1] rejected, [2…] rejected input indices. */
  normalizeEncodePaths(rootPath: Uint8Array, rawPaths: Uint8Array, out: Int32Array): Buffer;
  findProjectRoot(startPath: string, homePath?: string, stopPath?: string): Promise<ProjectRoot>;
  findProjectRootSync(startPath: string, homePath?: string, stopPath?: string): ProjectRoot;
  findNearestProjectFiles(startPath: string, homePath?: string, stopPath?: string): Promise<NearestProjectFiles>;
  findNearestProjectFilesSync(startPath: string, homePath?: string, stopPath?: string): NearestProjectFiles;
  findNearestFile(
    startPath: string,
    names: readonly string[],
    homePath: string,
    stopPath: string,
    read: boolean,
  ): Promise<NearestFile>;
  findNearestFileSync(
    startPath: string,
    names: readonly string[],
    homePath: string,
    stopPath: string,
    read: boolean,
  ): NearestFile;
  countFiles(
    dir: string | readonly string[],
    globs: readonly string[] | undefined,
    extensions: readonly string[] | undefined,
    max: number | undefined,
    recursive: boolean,
    onlyFiles: boolean,
    skipHidden: boolean,
    exclude: readonly string[] | undefined,
  ): Promise<number>;
  countFilesSync(
    dir: string | readonly string[],
    globs: readonly string[] | undefined,
    extensions: readonly string[] | undefined,
    max: number | undefined,
    recursive: boolean,
    onlyFiles: boolean,
    skipHidden: boolean,
    exclude: readonly string[] | undefined,
  ): number;
  dirStats(
    dir: string | readonly string[],
    globs: readonly string[] | undefined,
    extensions: readonly string[] | undefined,
    max: number | undefined,
    recursive: boolean,
    onlyFiles: boolean,
    skipHidden: boolean,
    exclude: readonly string[] | undefined,
  ): Promise<DirStats>;
  dirStatsSync(
    dir: string | readonly string[],
    globs: readonly string[] | undefined,
    extensions: readonly string[] | undefined,
    max: number | undefined,
    recursive: boolean,
    onlyFiles: boolean,
    skipHidden: boolean,
    exclude: readonly string[] | undefined,
  ): DirStats;
  pruneFiles(
    dir: string | readonly string[],
    globs: readonly string[] | undefined,
    extensions: readonly string[] | undefined,
    group: readonly string[] | undefined,
    maxCount: number | undefined,
    olderThanMs: number | undefined,
    maxTotalBytes: number | undefined,
    minFreeBytes: number | undefined,
    maxDeletes: number | undefined,
    minEntries: number | undefined,
    dryRun: boolean,
    skipHidden: boolean,
    removeAll: boolean,
    newerThanMs: number | undefined,
    keep: readonly string[] | undefined,
    leaseKey: string,
    leaseTtlNs: number,
    stampCutoffMs: number,
    stampName: string,
    dirUnits: boolean,
    exclude: readonly string[] | undefined,
    keepNewest: boolean,
  ): Promise<PruneResult>;
  pruneFilesSync(
    dir: string | readonly string[],
    globs: readonly string[] | undefined,
    extensions: readonly string[] | undefined,
    group: readonly string[] | undefined,
    maxCount: number | undefined,
    olderThanMs: number | undefined,
    maxTotalBytes: number | undefined,
    minFreeBytes: number | undefined,
    maxDeletes: number | undefined,
    minEntries: number | undefined,
    dryRun: boolean,
    skipHidden: boolean,
    removeAll: boolean,
    newerThanMs: number | undefined,
    keep: readonly string[] | undefined,
    leaseKey: string,
    leaseTtlNs: number,
    stampCutoffMs: number,
    stampName: string,
    dirUnits: boolean,
    exclude: readonly string[] | undefined,
    keepNewest: boolean,
  ): PruneResult;
  watchStart(
    config: WatchNativeConfig,
    onChange: (batch: WatchNativeBatch) => void,
    onError?: (error: Error) => void,
  ): number;
  /** The backends this build runs on this OS, the platform's default first. */
  watchBackends(): WatchBackendName[];
  watchClose(handle: number): void;
  watchSetTargets(handle: number, roots: readonly string[], files: readonly string[] | null): void;
  watchSetRef(handle: number, keepAlive: boolean): void;
  /** Hold delivery: `paused` lets only a flush() deliver; `busy` (an async listener settling) holds all. */
  watchSetHold(handle: number, paused: boolean, busy: boolean): void;
  /** The backend running now, or undefined for a closed handle. */
  watchBackend(handle: number): WatchBackendName | undefined;
  watchFlush(handle: number): Promise<void>;
  /** The paths the core holds undelivered now (internal: tests' "reached and held"); none for an unknown handle. */
  watchPending(handle: number): string[];
  watchWriteSnapshot(
    root: string,
    snapshotPath: string,
    ignore: WatchNativeIgnoreHandle,
    followSymlinks: boolean,
  ): Promise<string>;
  watchEventsSince(
    root: string,
    snapshotPath: string,
    ignore: WatchNativeIgnoreHandle,
    followSymlinks: boolean,
    alwaysStat: boolean,
  ): Promise<WatchNativeBatch>;
  ignoreCreate(spec: WatchNativeIgnore): WatchNativeIgnoreHandle;
  /** Whether the rules ignore `path` (absolute, forward-slash) under `roots`; `isDir` undefined: stat'ed when a
   *  folder-only line decides, following a link when `follow`. */
  ignoreTest(
    handle: WatchNativeIgnoreHandle,
    path: string,
    roots: readonly string[],
    isDir: boolean | undefined,
    follow: boolean,
  ): boolean;
  /** Forget every git file read. Only for a handle no watcher or snapshot shares. */
  ignoreClear(handle: WatchNativeIgnoreHandle): void;
  /** Opaque handle (an External wrapping the decoded map); `null` = unreadable file. */
  sourceMapOpen(mapPath: string): Promise<object | null>;
  sourceMapOpenSync(mapPath: string): object | null;
  sourceMapParse(json: string | Uint8Array): object;
  sourceMapMeta(handle: object): SourceMapNativeMeta;
  /** On a hit writes [sourceIndex, sourceLine, sourceColumn, nameIndex] into `out` at `outOffset`. */
  sourceMapQuery(handle: object, line: number, column: number, out: Int32Array, outOffset: number): boolean;
  /** `count` [line, column] pairs in, 4 ints out per pair (`-1` sourceIndex = miss). Returns the hit count. */
  sourceMapQueryMany(handle: object, positions: Int32Array, out: Int32Array, count: number): number;
  sourceMapStringAt(handle: object, kind: 0 | 1, index: number): string | null;
  sourceMapStrings(handle: object, kind: 0 | 1): string[];
  sourceMapContentAt(handle: object, index: number): string | null;
  sourceMapClose(handle: object): void;
  sourceTextSync(path: string, minBytes?: number, minAgeMs?: number): string | undefined;
  /** Opaque handle to one resolution namespace, pinned to this env — see `sharedResolutions`. */
  resolutionsOpen(name: string): object;
  resolutionsGet(handle: object, key: string): string | undefined;
  resolutionsSet(handle: object, key: string, url: string, path: string): void;
  resolutionsClear(handle: object): number;
  leaseClaim(key: string, ttlMs: number): boolean;
  leaseRelease(key: string): void;
  leaseSize(): number;
  leaseClear(): void;
  poolTrim(): void;
  lz4CompressBlock(input: Uint8Array, offset?: number, length?: number): Buffer;
  lz4CompressBlockTo(
    input: Uint8Array,
    output: Uint8Array,
    outputOffset?: number,
    inputOffset?: number,
    inputLength?: number,
  ): number;
  lz4CompressBlockAsync(input: Uint8Array, offset?: number, length?: number): Promise<Buffer>;
  lz4DecompressBlock(input: Uint8Array, uncompressedSize: number, offset?: number, length?: number): Buffer;
  lz4DecompressBlockTo(
    input: Uint8Array,
    uncompressedSize: number,
    output: Uint8Array,
    outputOffset?: number,
    inputOffset?: number,
    inputLength?: number,
  ): number;
  lz4DecompressBlockAsync(
    input: Uint8Array,
    uncompressedSize: number,
    offset?: number,
    length?: number,
  ): Promise<Buffer>;
  lz4CompressBound(inputSize: number): number;
  lz4ReadAndCompress(path: string): Promise<{ data: Buffer; uncompressedSize: number }>;
  lz4DecompressAndWrite(compressedData: Uint8Array, uncompressedSize: number, path: string): Promise<boolean>;
  getCpuFeatures(): { avx2: boolean; avx512: boolean };
  cacheAbiVersion: number;
  cacheAbiStateHeaderSize: number;
  cacheAbiHeaderSize: number;
}

/** Presence of the musl dynamic loader — one `stat` (~2µs). A wrong guess only
 *  reorders the two candidates below, so unmapped arches are harmless. */
function isMuslHint(arch: string): boolean {
  const ldso = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : null;
  return ldso !== null && existsSync(`/lib/ld-musl-${ldso}.so.1`);
}

function loadBinding(): BindingExportNative {
  const { platform, arch } = process;
  const req = require("node:module").createRequire(resolve(DIST_DIR, "_"));
  const errors: string[] = [];

  const tryLoad = (
    id: string,
  ): (BindingExportNative & { getCpuFeatures?: () => { avx2: boolean; avx512: boolean } }) | null => {
    try {
      return req(id);
    } catch (error) {
      errors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  // Build the list of candidate paths (baseline suffix "" always included)
  const candidates: string[] = [];

  const pkgBase = `@fast-fs-hash/fast-fs-hash-node-${platform}-${arch}`;
  if (platform === "linux") {
    // Both libcs are tried regardless — a wrong-libc addon fails at dlopen
    // (missing versioned glibc symbols / missing libc.musl-*.so.1), never
    // half-loads. So this is only a hint for which to try first, which is why
    // it may not use `process.report.getReport()`: that is a ~10ms full
    // diagnostic dump, more than the rest of this module's load put together.
    const libcs = isMuslHint(arch) ? ["musl", "gnu"] : ["gnu", "musl"];
    for (const libc of libcs) {
      candidates.push(`${pkgBase}-${libc}/fast_fs_hash.node`);
    }
  } else {
    const pkg = platform === "win32" ? `${pkgBase}-msvc` : pkgBase;
    candidates.push(`${pkg}/fast_fs_hash.node`);
  }
  candidates.push(resolve(DIST_DIR, "..", "build", "Release", "fast_fs_hash.node"));
  candidates.push(resolve(DIST_DIR, "..", "build", "Debug", "fast_fs_hash.node")); // local debug build

  // Step 1: Load baseline (always safe — compiled for generic x64 / arm64)
  let baseline: ReturnType<typeof tryLoad> = null;
  for (const c of candidates) {
    baseline = tryLoad(c);
    if (baseline) {
      break;
    }
  }

  if (!baseline) {
    const details = errors.length > 0 ? errors.join("\n  - ") : "no candidates found";
    throw new Error(
      `fast-fs-hash: native binding unavailable. Ensure the correct platform-specific package is installed.\n  - ${details}`,
    );
  }

  // Step 2: On x64, check CPU features and try loading an optimized variant
  if (arch === "x64") {
    // Environment variable override: FAST_FS_HASH_ISA=avx512|avx2|baseline
    const isaOverride = process.env.FAST_FS_HASH_ISA?.toLowerCase();
    let targetSuffix: string | undefined;

    if (isaOverride === "baseline") {
      return baseline;
    }
    if (isaOverride === "avx512") {
      targetSuffix = "_avx512";
    } else if (isaOverride === "avx2") {
      targetSuffix = "_avx2";
    } else {
      // Auto-detect via native CPUID (reliable, cross-platform, no file I/O)
      const features = baseline.getCpuFeatures?.();
      if (features?.avx512) {
        targetSuffix = "_avx512";
      } else if (features?.avx2) {
        targetSuffix = "_avx2";
      }
    }

    if (targetSuffix) {
      // Try loading the optimized variant from the same candidate paths
      for (const c of candidates) {
        const optimized = tryLoad(c.replace(/\.node$/, `${targetSuffix}.node`));
        if (optimized) {
          return optimized;
        }
      }
      // Fall back to AVX2 if AVX-512 variant not found
      if (targetSuffix === "_avx512") {
        for (const c of candidates) {
          const optimized = tryLoad(c.replace(/\.node$/, "_avx2.node"));
          if (optimized) {
            return optimized;
          }
        }
      }
    }
  }

  return baseline;
}

/** Fail loudly if the loaded `.node` predates the current JS cache layout —
 *  a mismatch silently misreads state-buffer fields (e.g. corrupts cachePath). */
function assertNativeAbi(b: BindingExportNative): void {
  if (
    b.cacheAbiVersion !== CACHE_ABI_VERSION ||
    b.cacheAbiStateHeaderSize !== STATE_HEADER_SIZE ||
    b.cacheAbiHeaderSize !== HEADER_SIZE
  ) {
    throw new Error(
      `fast-fs-hash: native binding ABI mismatch — the compiled addon is out of sync with the JavaScript. ` +
        `Rebuild the native addon (\`npm run build:native\`). ` +
        `native: v${b.cacheAbiVersion} state=${b.cacheAbiStateHeaderSize} header=${b.cacheAbiHeaderSize}; ` +
        `expected: v${CACHE_ABI_VERSION} state=${STATE_HEADER_SIZE} header=${HEADER_SIZE}.`,
    );
  }
}

export const binding = loadBinding();
assertNativeAbi(binding);
