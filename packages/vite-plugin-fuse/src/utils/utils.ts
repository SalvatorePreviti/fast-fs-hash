/**
 * General-purpose utility helpers.
 * @internal
 */

/** Virtual module prefix for subpath proxy module IDs emitted by vite-fuse. @internal */
export const VIRTUAL_PREFIX = "virtual:vite-fuse:";

/** Virtual module prefix for bundle module IDs (writeOutFiles is false). @internal */
export const BUNDLE_VIRTUAL_PREFIX = "virtual:vite-fuse-bundle:";

/** Matches a valid ECMAScript `IdentifierName` (supports Unicode via `\p{ID_Start}` / `\p{ID_Continue}`). @internal */
const identifierRe = /^[$_\p{ID_Start}](?:[$\p{ID_Continue}]|\u200C|\u200D)*$/u;

/**
 * Returns `true` if the string is a valid ECMAScript `IdentifierName`.
 * Used to filter export names that can safely appear in generated proxy modules.
 * @internal
 */
export function isIdentifier(name: string): boolean {
  return identifierRe.test(name);
}

/**
 * Sorts an array of strings in-place and removes consecutive duplicates.
 * @internal
 */
export function deduplicateSorted(arr: string[]): void {
  if (arr.length === 0) {
    return;
  }
  arr.sort();
  let w = 1;
  for (let i = 1, len = arr.length; i < len; ++i) {
    if (arr[i] !== arr[i - 1]) {
      arr[w++] = arr[i];
    }
  }
  arr.length = w;
}

/**
 * Extracts a human-readable message from an unknown error value.
 * Returns the `.message` property for `Error` instances, or `String(err)` otherwise.
 * @internal
 */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
