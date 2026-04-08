/**
 * Stat-based hashing of files matched by glob patterns for cache invalidation.
 *
 * Resolves glob patterns, collects unique file paths, stats them in parallel
 * (mtime + size — no content reads), and returns a deterministic 16-byte
 * xxHash3-128 digest via {@link XxHash128Stream}.
 *
 * Using mtime+size instead of content hashing makes cache validation orders of
 * magnitude faster for large packages (hundreds of files). The trade-off is
 * that an mtime change without a content change triggers a spurious cache miss,
 * which is acceptable because the rebuild is cheap compared to the I/O saved.
 *
 * @module
 */

import { stat } from "node:fs/promises";
import { glob } from "node:fs/promises";
import path from "node:path";
import { XxHash128Stream } from "fast-fs-hash";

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
 * Stat-hashes files matched by the given glob entries.
 *
 * 1. Resolves all include patterns (relative from `root`), filtering
 *    out entries rejected by `exclude`.
 * 2. Deduplicates and sorts matched file paths.
 * 3. Stats each file in parallel (mtime + size only — no content reads).
 * 4. Combines `path + mtime + size` in sorted order into an xxHash3-128 digest.
 *
 * Returns a 16-byte Buffer digest, or an empty Buffer when no patterns are
 * provided, no files match, or an error occurs.
 */
export async function computeGlobContentHash(root: string, entries: InvalidationGlobEntry[]): Promise<Buffer> {
  try {
    if (entries.length === 0) {
      return Buffer.alloc(0);
    }

    const fileSet = new Set<string>();
    for (let i = 0, len = entries.length; i < len; ++i) {
      await resolveGlobEntry(root, entries[i], fileSet);
    }

    if (fileSet.size === 0) {
      return Buffer.alloc(0);
    }

    const files = Array.from(fileSet).sort();

    // Stat all files in parallel — mtime+size is enough for invalidation.
    const statPromises = new Array<Promise<{ mtimeMs: number; size: number } | null>>(files.length);
    for (let i = 0, len = files.length; i < len; ++i) {
      statPromises[i] = stat(files[i]).then(
        (st) => ({ mtimeMs: st.mtimeMs, size: st.size }),
        () => null
      );
    }
    const stats = await Promise.all(statPromises);

    const hasher = new XxHash128Stream();
    for (let i = 0, len = stats.length; i < len; ++i) {
      const st = stats[i];
      if (st) {
        hasher.addString(files[i]);
        hasher.addString("\0");
        // Encode mtime as integer ms and size — deterministic across runs.
        hasher.addString(`${Math.round(st.mtimeMs)}:${st.size}`);
        hasher.addString("\0");
      }
    }
    return hasher.digest();
  } catch {
    return Buffer.alloc(0);
  }
}
