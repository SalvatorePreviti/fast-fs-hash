/**
 * Two files compared, one written whole or not at all.
 *
 * @module
 * @internal
 */

import { binding } from "../core/init-native";
import type { WriteFileAtomicResult } from "../core/public-types";

/**
 * Compare two files for byte-equality asynchronously on a pool thread.
 * Returns false if either file cannot be opened/read or if sizes differ.
 * @param pathA First file path.
 * @param pathB Second file path.
 */
export const filesEqual: (pathA: string, pathB: string) => Promise<boolean> = binding.filesEqual;

/** {@link writeFileAtomic}: the bytes are NOT there. Nothing partial was left behind. */
export const WRITE_FILE_FAILED = -1;

/** The file already held exactly these bytes: it was left alone, and so was its mtime. */
export const WRITE_FILE_UNCHANGED = 0;

/** This call put the bytes there. */
export const WRITE_FILE_WRITTEN = 1;

/** This call's write lost, but a concurrent writer left exactly these bytes — the wanted outcome. */
export const WRITE_FILE_RACED = 2;

/**
 * Write `data` to `path` so a concurrent reader sees the old file or the new one, never a partial
 * write: the bytes go to a temp file beside the target, which is renamed over it. Missing parent
 * directories are created. Any failure removes the temp file, so nothing partial is ever left behind.
 *
 * A symlink at `path` is written through: its target is replaced and the link stays (a dangling link is
 * replaced by the file). The file keeps the mode it had (an executable script stays executable). On
 * Windows the target is `path` itself and the mode is the default.
 *
 * Never rejects — see {@link WriteFileAtomicResult}, which the caller is expected to check.
 *
 * One trip to the thread pool for the whole operation, where `writeFile` + `rename` is four; the temp
 * is created exclusively under a fresh name, so concurrent writers — in this process, another, or a
 * container sharing the folder — never share one. Deliberately no `fsync`: this is for caches and
 * generated files, which a crash rebuilds.
 */
export const writeFileAtomic: (
  path: string,
  data: string | ArrayBufferView | ArrayBuffer,
) => Promise<WriteFileAtomicResult> = binding.writeFileAtomic;

/**
 * {@link writeFileAtomic}, skipped when the file already holds exactly these bytes — so an unchanged
 * file keeps its mtime, which is what everything watching it keys on: a test runner deciding to rerun,
 * a reader gating its own reload, a retention sweep reading age as use.
 *
 * Resolves to whether it wrote. The comparison runs on the pool thread, so an unchanged file costs one
 * trip and never materializes the old contents as a JS string — unlike reading it back here to compare.
 */
export const writeFileAtomicIfChanged: (
  path: string,
  data: string | ArrayBufferView | ArrayBuffer,
) => Promise<WriteFileAtomicResult> = binding.writeFileAtomicIfChanged;
