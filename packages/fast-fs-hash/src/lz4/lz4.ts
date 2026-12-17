/**
 * LZ4 blocks of buffers and files.
 *
 * @module
 * @internal
 */

import { binding } from "../core/init-native";
import type { Lz4ReadAndCompressResult } from "../core/public-types";

/**
 * Returns the maximum compressed size for a given input size.
 * @param inputSize Uncompressed input size in bytes.
 */
export const lz4CompressBound: (inputSize: number) => number = binding.lz4CompressBound;

/**
 * Compress a buffer (synchronous, new allocation).
 * @param input Data to compress.
 * @param offset Start offset in bytes. Default 0.
 * @param length Number of bytes to compress. Default rest of buffer.
 */
export const lz4CompressBlock: (input: Uint8Array, offset?: number, length?: number) => Buffer =
  binding.lz4CompressBlock;

/**
 * Compress into a pre-allocated output buffer (synchronous, zero-alloc). Returns bytes written.
 * @param input Data to compress.
 * @param output Pre-allocated destination buffer.
 * @param outputOffset Byte offset into `output`. Default 0.
 * @param inputOffset Start offset in `input`. Default 0.
 * @param inputLength Number of bytes to compress from `input`. Default rest of buffer.
 */
export const lz4CompressBlockTo: (
  input: Uint8Array,
  output: Uint8Array,
  outputOffset?: number,
  inputOffset?: number,
  inputLength?: number,
) => number = binding.lz4CompressBlockTo;

/**
 * Compress on a pool thread (asynchronous, non-blocking).
 * @param input Data to compress. Read on a pool thread — do not detach or resize
 *   its backing ArrayBuffer until the returned promise settles, or the read may
 *   see freed/truncated memory.
 * @param offset Start offset in bytes. Default 0.
 * @param length Number of bytes to compress. Default rest of buffer.
 */
export const lz4CompressBlockAsync: (input: Uint8Array, offset?: number, length?: number) => Promise<Buffer> =
  binding.lz4CompressBlockAsync;

/**
 * Decompress LZ4 block data (synchronous, new allocation). `uncompressedSize` must match exactly.
 * @param input Compressed data.
 * @param uncompressedSize Expected decompressed size in bytes.
 * @param offset Start offset in `input`. Default 0.
 * @param length Number of compressed bytes. Default rest of buffer.
 */
export const lz4DecompressBlock: (
  input: Uint8Array,
  uncompressedSize: number,
  offset?: number,
  length?: number,
) => Buffer = binding.lz4DecompressBlock;

/**
 * Decompress into a pre-allocated output buffer (synchronous, zero-alloc). Returns bytes written.
 * @param input Compressed data.
 * @param uncompressedSize Expected decompressed size in bytes.
 * @param output Pre-allocated destination buffer.
 * @param outputOffset Byte offset into `output`. Default 0.
 * @param inputOffset Start offset in `input`. Default 0.
 * @param inputLength Number of compressed bytes from `input`. Default rest of buffer.
 */
export const lz4DecompressBlockTo: (
  input: Uint8Array,
  uncompressedSize: number,
  output: Uint8Array,
  outputOffset?: number,
  inputOffset?: number,
  inputLength?: number,
) => number = binding.lz4DecompressBlockTo;

/**
 * Decompress on a pool thread (asynchronous, non-blocking). `uncompressedSize` must match exactly.
 * @param input Compressed data. Read on a pool thread — do not detach or resize
 *   its backing ArrayBuffer until the returned promise settles, or the read may
 *   see freed/truncated memory.
 * @param uncompressedSize Expected decompressed size in bytes.
 * @param offset Start offset in `input`. Default 0.
 * @param length Number of compressed bytes. Default rest of buffer.
 */
export const lz4DecompressBlockAsync: (
  input: Uint8Array,
  uncompressedSize: number,
  offset?: number,
  length?: number,
) => Promise<Buffer> = binding.lz4DecompressBlockAsync;

/**
 * Read a file and LZ4-block-compress it asynchronously on a pool thread.
 * Returns the compressed data and the original uncompressed size (needed for decompression).
 * Max file size: 512 MiB.
 * @param path File path.
 */
export const lz4ReadAndCompress: (path: string) => Promise<Lz4ReadAndCompressResult> = binding.lz4ReadAndCompress;

/**
 * Decompress LZ4 data and write to a file asynchronously on a pool thread.
 * Creates parent directories if needed. The inverse of {@link lz4ReadAndCompress}.
 * @param compressedData LZ4-compressed data. Read on a pool thread — do not detach
 *   or resize its backing ArrayBuffer until the returned promise settles.
 * @param uncompressedSize Original uncompressed size (from lz4ReadAndCompress).
 * @param path Output file path.
 */
export const lz4DecompressAndWrite: (
  compressedData: Uint8Array,
  uncompressedSize: number,
  path: string,
) => Promise<boolean> = binding.lz4DecompressAndWrite;
