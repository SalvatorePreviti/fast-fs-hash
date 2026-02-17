import { copyFileSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";

// ── File move helpers ───────────────────────────────────────────────────────

/** Moves matching output files from tmpDir to cacheDir. */
export function moveOutputFiles(tmpDir: string, cacheDir: string, basename: string): void {
  mkdirSync(cacheDir, { recursive: true });
  try {
    for (const entry of readdirSync(tmpDir)) {
      if (entry === basename || entry.startsWith(`${basename}.`)) {
        moveFileSync(path.join(tmpDir, entry), path.join(cacheDir, entry));
      }
    }
  } catch {}
}

/** Moves a file via rename, falling back to copy+unlink for cross-device or locked files. */
function moveFileSync(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    try {
      unlinkSync(src);
    } catch {}
  }
}
