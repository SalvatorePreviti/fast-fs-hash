/**
 * Shared source text, as a standalone entry point (`fast-fs-hash/source-text`).
 *
 * Separate from the index for the same reason as `./source-map`: the one caller that matters is a module
 * load hook, on the boot path of every worker, where parsing the whole package would cost more than the
 * thing it is trying to save.
 *
 * @module
 */

import { binding } from "./init-native";

/**
 * A file's text, shared across every isolate in this process.
 *
 * The string points straight at one process-wide buffer instead of each isolate holding its own copy —
 * measured at 5.76 MB of isolate heap per worker for a 2.9 MB artifact, against 0.02 MB through here.
 * That only pays off for text several isolates load, which is exactly what a module load hook sees.
 *
 * `undefined` when the file is missing or unreadable — the caller should just read it itself, so this
 * never throws. The two guards answer `undefined` for the same reason, and mean the same thing:
 *
 * - `minBytes`: skip files too small to share. V8 copies a short string instead of externalizing it,
 *   which drops the last reference and expires the entry, so every call would re-read it for nothing.
 * - `minAgeMs`: skip files written within this window. The cache is keyed on size and mtime, which is
 *   airtight only where mtime has real resolution; on a filesystem that rounds it, an in-place rewrite
 *   of identical length inside one tick would repeat the key. Leave it 0 where the *name* already
 *   changes with the content, since then the key cannot lie.
 *
 * The buffer is released when the isolates that used it are gone. Repeated calls for the same path
 * return the same shared text while it is live, and re-read it once its size or mtime changes.
 */
export function sharedSourceTextSync(path: string, minBytes?: number, minAgeMs?: number): string | undefined {
  return binding.sourceTextSync(path, minBytes, minAgeMs);
}
