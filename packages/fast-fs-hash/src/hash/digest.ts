/**
 * The digest functions of buffers, strings and files.
 *
 * @module
 * @internal
 */

import { hashToHex } from "../core/functions";
import { XxHash128Stream } from "./XxHash128Stream";

/**
 * Hash an entire binary buffer and return the 128-bit digest.
 * @param input The buffer to hash.
 */
export const digestBuffer: (input: Uint8Array) => Buffer = XxHash128Stream.digestBuffer;

/**
 * Hash a sub-range of a binary buffer and return the 128-bit digest.
 * @param input The buffer to hash.
 * @param offset Start offset in bytes.
 * @param length Number of bytes to hash. Defaults to the rest of the buffer.
 */
export const digestBufferRange: (input: Uint8Array, offset: number, length?: number) => Buffer =
  XxHash128Stream.digestBufferRange;

/**
 * Hash an entire binary buffer and write the digest into `out`.
 * @param input The buffer to hash.
 * @param out Destination buffer (must have at least 16 bytes from outOffset).
 * @param outOffset Byte offset into `out`. Default 0.
 */
export const digestBufferTo: <TOut extends Uint8Array = Buffer>(
  input: Uint8Array,
  out: TOut,
  outOffset?: number,
) => TOut = XxHash128Stream.digestBufferTo;

/**
 * Hash a sub-range of a binary buffer and write the digest into `out`.
 * @param input The buffer to hash.
 * @param offset Start offset in bytes.
 * @param length Number of bytes to hash.
 * @param out Destination buffer.
 * @param outOffset Byte offset into `out`. Default 0.
 */
export const digestBufferRangeTo: <TOut extends Uint8Array = Buffer>(
  input: Uint8Array,
  offset: number,
  length: number,
  out: TOut,
  outOffset?: number,
) => TOut = XxHash128Stream.digestBufferRangeTo;

/**
 * Hash a UTF-8 string and return the 128-bit digest.
 * @param input The string to hash.
 */
export const digestString: (input: string) => Buffer = XxHash128Stream.digestString;

/**
 * Hash a UTF-8 string and write the digest into `out`.
 * @param input The string to hash.
 * @param out Destination buffer.
 * @param outOffset Byte offset into `out`. Default 0.
 */
export const digestStringTo: <TOut extends Uint8Array = Buffer>(input: string, out: TOut, outOffset?: number) => TOut =
  XxHash128Stream.digestStringTo;

/**
 * Read a file and return its 128-bit content hash.
 * @param path File path.
 * @param throwOnError If false, returns a zeroed digest on error. Default true.
 */
export const digestFile: (path: string, throwOnError?: boolean) => Promise<Buffer> = XxHash128Stream.digestFile;

/**
 * Read a file and write its 128-bit content hash into `out`.
 * @param path File path.
 * @param out Destination buffer.
 * @param outOffset Byte offset into `out`. Default 0.
 * @param throwOnError If false, writes a zeroed digest on error. Default true.
 */
export const digestFileTo: <TOut extends Uint8Array = Buffer>(
  path: string,
  out: TOut,
  outOffset?: number,
  throwOnError?: boolean,
) => Promise<TOut> = XxHash128Stream.digestFileTo;

/**
 * Read multiple files sequentially and return the aggregate 128-bit digest.
 * @param paths Array of file paths.
 * @param throwOnError If false, skips unreadable files. Default true.
 */
export const digestFilesSequential: (paths: readonly string[], throwOnError?: boolean) => Promise<Buffer> =
  XxHash128Stream.digestFilesSequential;

/**
 * Read multiple files sequentially and write the aggregate digest into `out`.
 * @param paths Array of file paths.
 * @param out Destination buffer.
 * @param outOffset Byte offset into `out`. Default 0.
 * @param throwOnError If false, skips unreadable files. Default true.
 */
export const digestFilesSequentialTo: <TOut extends Uint8Array>(
  paths: readonly string[],
  out: TOut,
  outOffset?: number,
  throwOnError?: boolean,
) => Promise<TOut> = XxHash128Stream.digestFilesSequentialTo;

/**
 * Read multiple files in parallel and return the aggregate 128-bit digest.
 * @param paths Array of file paths.
 * @param concurrency Max parallel reads. `0` = auto from CPU count, capped at 10.
 * @param throwOnError If false, unreadable files contribute a zero digest. Default true.
 */
export const digestFilesParallel: (
  paths: readonly string[],
  concurrency?: number,
  throwOnError?: boolean,
) => Promise<Buffer> = XxHash128Stream.digestFilesParallel;

/**
 * Read multiple files in parallel and write the aggregate digest into `out`.
 * @param paths Array of file paths.
 * @param out Destination buffer.
 * @param outOffset Byte offset into `out`. Default 0.
 * @param concurrency Max parallel reads. `0` = auto from CPU count, capped at 10.
 * @param throwOnError If false, unreadable files contribute a zero digest. Default true.
 */
export const digestFilesParallelTo: <TOut extends Uint8Array>(
  paths: readonly string[],
  out: TOut,
  outOffset?: number,
  concurrency?: number,
  throwOnError?: boolean,
) => Promise<TOut> = XxHash128Stream.digestFilesParallelTo;

/**
 * Hash a file and return the digest as a 32-character hex string.
 * Convenience wrapper around {@link digestFile} + {@link hashToHex}.
 * @param path File path.
 * @param throwOnError If false, returns an all-zero hex string on error. Default true.
 */
export async function digestFileToHex(path: string, throwOnError?: boolean): Promise<string> {
  return hashToHex(await XxHash128Stream.digestFile(path, throwOnError));
}

/**
 * Hash multiple files in parallel and return an array of 32-character hex strings.
 * Each string is the individual xxHash3-128 digest of the corresponding file.
 * @param paths Array of file paths.
 * @param concurrency Max parallel file reads (JS-level batching, 1..64). Default 8.
 * @param throwOnError If false, returns all-zero hex for unreadable files. Default true.
 */
export async function digestFilesToHexArray(
  paths: readonly string[],
  concurrency?: number,
  throwOnError?: boolean,
): Promise<string[]> {
  const n = paths.length;
  if (n === 0) {
    return [];
  }
  const conc = concurrency && concurrency > 0 && concurrency <= 64 ? concurrency : 8;
  const result = new Array<string>(n);
  let i = 0;
  const run = async () => {
    while (i < n) {
      const idx = i++;
      result[idx] = hashToHex(await XxHash128Stream.digestFile(paths[idx], throwOnError));
    }
  };
  const workers = new Array(Math.min(conc, n));
  for (let w = 0; w < workers.length; w++) {
    workers[w] = run();
  }
  await Promise.all(workers);
  return result;
}
