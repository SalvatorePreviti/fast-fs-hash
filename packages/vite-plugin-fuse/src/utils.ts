/**
 * General-purpose utility helpers.
 * @internal
 */

/** Shared no-op function. Used as a `.then`/`.catch` handler to avoid allocating new closures. @internal */
export function _noop(): void {}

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

/**
 * Extracts a human-readable message from an unknown error value.
 * Returns the `.message` property for `Error` instances, or `String(err)` otherwise.
 * @internal
 */
export function _errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Matches a valid ECMAScript `IdentifierName` (supports Unicode via `\p{ID_Start}` / `\p{ID_Continue}`). @internal */
const _identifierRe = /^[$_\p{ID_Start}](?:[$\p{ID_Continue}]|\u200C|\u200D)*$/u;

/**
 * Returns `true` if the string is a valid ECMAScript `IdentifierName`.
 * Used to filter export names that can safely appear in generated proxy modules.
 * @internal
 */
export function _isIdentifier(name: string): boolean {
  return _identifierRe.test(name);
}
