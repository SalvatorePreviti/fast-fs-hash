/**
 * Two files compared, one written whole or not at all.
 *
 * @module
 * @internal
 */

import { binding } from "../core/init-native";
import type { WriteFileAtomicOptions } from "../core/public-types";

/**
 * Compare two files for byte-equality asynchronously on a pool thread.
 * Returns false if either file cannot be opened/read or if sizes differ.
 * @param pathA First file path.
 * @param pathB Second file path.
 */
export const filesEqual: (pathA: string, pathB: string) => Promise<boolean> = binding.filesEqual;

/**
 * Synchronous variant of {@link filesEqual}: blocks the JS thread until both files are read, or first differ.
 * @param pathA First file path.
 * @param pathB Second file path.
 */
export const filesEqualSync: (pathA: string, pathB: string) => boolean = binding.filesEqualSync;

/**
 * Write a file whole or not at all: a process that stops or a machine that loses power in the middle leaves the old
 * file or the new one, never an empty or a cut one, and no reader meets a partial file. Nothing is written when the
 * file already holds these bytes, so it keeps its mtime (see `onlyIfChanged`).
 *
 * The bytes go to a temp file beside the target, are put in order on the disk before the rename, and the temp is
 * renamed over the target. That is an order, not a wait: right after a power cut the file may still be the old one.
 * It costs several times the write of a small file: `flush: false` leaves it out, for what can be made again.
 * Missing parent folders are created. A failure removes the temp file; a crash may leave one,
 * `<name>.<8 hex digits>.tmp`, which nothing removes.
 *
 * A link to a file is kept and its target replaced; a link to anything else, or to nothing, is replaced by the file. On
 * Windows every link is replaced.
 *
 * @param path The file to write.
 * @param data Its whole content: text (written as UTF-8) or bytes, copied before this returns.
 * @param options The file's mode, one for a new file alone, whether equal bytes are written again, and the order.
 * @returns Whether it wrote: `false` when the file already held these bytes. Rejects with the system's error (`code`,
 * `errno`, `syscall`, `path`) when the file could not be written.
 */
export function writeFileAtomic(
  path: string,
  data: string | ArrayBufferView | ArrayBuffer,
  options?: WriteFileAtomicOptions,
): Promise<boolean> {
  return binding.writeFileAtomic(path, data, options?.mode, options?.newMode, options?.onlyIfChanged, options?.flush);
}

/**
 * Synchronous variant of {@link writeFileAtomic}: blocks the JS thread until the file is written, and throws
 * its errors.
 */
export function writeFileAtomicSync(
  path: string,
  data: string | ArrayBufferView | ArrayBuffer,
  options?: WriteFileAtomicOptions,
): boolean {
  return binding.writeFileAtomicSync(
    path,
    data,
    options?.mode,
    options?.newMode,
    options?.onlyIfChanged,
    options?.flush,
  );
}
