/**
 * File system operation helpers for moving build output files.
 * @internal
 */

import { copyFileSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";

/** Moves matching output files (bundle + sourcemap) from tmpDir to cacheDir. @internal */
export function _moveOutputFiles(tmpDir: string, cacheDir: string, basename: string): void {
  mkdirSync(cacheDir, { recursive: true });
  const prefix = `${basename}.`;
  for (const entry of readdirSync(tmpDir)) {
    if (entry === basename || entry.startsWith(prefix)) {
      _moveFileSync(path.join(tmpDir, entry), path.join(cacheDir, entry));
    }
  }
}

/** Moves a file via rename, falling back to copy+unlink for cross-device or locked files. @internal */
function _moveFileSync(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    try {
      unlinkSync(src);
    } catch {}
  }
}
