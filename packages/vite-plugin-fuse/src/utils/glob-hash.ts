/**
 * Content-hashes files matched by glob patterns for cache invalidation.
 *
 * Resolves glob patterns, collects unique file paths, reads their
 * contents in parallel (with bounded concurrency), and returns a
 * deterministic MD5 hex digest.
 *
 * @module
 */

import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { glob, open } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";

/** Number of concurrent file reads — scales with host CPU count. */
const READ_CONCURRENCY = availableParallelism() * 4;

/** Size of the reusable read buffer for streaming file hashing (64 KiB). */
const READ_BUFFER_SIZE = 64 * 1024;

/**
 * A single invalidation-glob entry.
 *
 * - `string` — a glob include pattern (relative patterns resolve from
 *   the provided `root`).
 * - `object` — an include pattern with an optional `exclude` predicate.
 *   `exclude` receives the absolute path and returns `true` to skip it.
 */
export type InvalidationGlobEntry =
  | string
  | {
      /** Glob include pattern(s). */
      include: string | string[];
      /** Return `true` to exclude a matched file from hashing. Receives the absolute path. */
      exclude?: ((absolutePath: string) => boolean) | undefined;
    };

/**
 * Resolves a single glob entry into matching absolute file paths,
 * appending them to `fileSet`. Uses `withFileTypes` to avoid extra
 * stat calls.
 */
async function resolveGlobEntry(root: string, entry: InvalidationGlobEntry, fileSet: Set<string>): Promise<void> {
  const isString = typeof entry === "string";
  const patterns = isString ? [entry] : Array.isArray(entry.include) ? entry.include : [entry.include];
  const exclude = isString ? undefined : entry.exclude;

  for (let p = 0, plen = patterns.length; p < plen; ++p) {
    const pattern = patterns[p];
    const cwd = path.isAbsolute(pattern) ? undefined : root;
    for await (const dirent of glob(pattern, { cwd, withFileTypes: true })) {
      if (!dirent.isFile()) {
        continue;
      }
      const abs = dirent.parentPath ? path.join(dirent.parentPath, dirent.name) : path.resolve(root, dirent.name);
      if (exclude?.(abs)) {
        continue;
      }
      fileSet.add(abs);
    }
  }
}

/**
 * Hashes an array of file paths in parallel with bounded concurrency,
 * using a sliding 64 KiB buffer per lane to avoid loading entire files
 * into memory.
 *
 * Each file is hashed independently into its own MD5 digest.  The
 * per-file digests are stored at their original sorted index, so the
 * final combined hash is deterministic regardless of I/O completion
 * order.  Unreadable files are silently skipped (null digest).
 */
async function hashFilesParallel(files: string[]): Promise<(Buffer | null)[]> {
  const digests = new Array<Buffer | null>(files.length);

  let cursor = 0;
  const readNext = async (): Promise<void> => {
    // Each lane gets its own buffer to avoid contention.
    const buf = Buffer.allocUnsafe(READ_BUFFER_SIZE);
    while (cursor < files.length) {
      const idx = cursor++;
      const filePath = files[idx];
      let fh: FileHandle | undefined;
      try {
        fh = await open(filePath, "r");
        const h = createHash("md5");
        for (;;) {
          const { bytesRead } = await fh.read(buf, 0, READ_BUFFER_SIZE);
          if (bytesRead === 0) {
            break;
          }
          h.update(bytesRead === READ_BUFFER_SIZE ? buf : buf.subarray(0, bytesRead));
        }
        digests[idx] = h.digest();
      } catch {
        digests[idx] = null;
      } finally {
        await fh?.close();
      }
    }
  };

  const lanes = Math.min(READ_CONCURRENCY, files.length);
  const workers: Promise<void>[] = new Array(lanes);
  for (let i = 0; i < lanes; ++i) {
    workers[i] = readNext();
  }
  await Promise.all(workers);
  return digests;
}

/**
 * Content-hashes files matched by the given glob entries.
 *
 * 1. Resolves all include patterns (relative from `root`), filtering
 *    out entries rejected by `exclude`.
 * 2. Deduplicates and sorts matched file paths.
 * 3. Hashes each file's content in parallel (up to {@link READ_CONCURRENCY}
 *    concurrent reads) using a sliding 64 KiB buffer per lane.
 * 4. Combines `path + per-file digest` in sorted order into a final MD5.
 *
 * Returns the hex digest, or `""` when no patterns are provided,
 * no files match, or an error occurs (errors are silently ignored).
 */
export async function computeGlobContentHash(root: string, entries: InvalidationGlobEntry[]): Promise<string> {
  try {
    if (entries.length === 0) {
      return "";
    }

    const fileSet = new Set<string>();
    for (let i = 0, len = entries.length; i < len; ++i) {
      await resolveGlobEntry(root, entries[i], fileSet);
    }

    if (fileSet.size === 0) {
      return "";
    }

    const files = Array.from(fileSet).sort();
    const digests = await hashFilesParallel(files);

    const hash = createHash("md5");
    for (let i = 0, len = digests.length; i < len; ++i) {
      const d = digests[i];
      if (d) {
        hash.update(files[i]);
        hash.update("\0");
        hash.update(d);
        hash.update("\0");
      }
    }
    return hash.digest("hex");
  } catch {
    return "";
  }
}
