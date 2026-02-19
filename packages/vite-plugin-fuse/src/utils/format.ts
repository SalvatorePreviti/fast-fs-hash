/**
 * Human-readable formatting utilities.
 * @internal
 */

const KB = 1024;
const MB = 1024 * 1024;

/** Formats a byte count as a human-readable string (B, kB, or MB). */
export function formatBytes(bytes: number): string {
  if (bytes < KB) {
    return `${bytes} B`;
  }
  if (bytes < MB) {
    return `${(bytes / KB).toFixed(1)} kB`;
  }
  return `${(bytes / MB).toFixed(1)} MB`;
}
