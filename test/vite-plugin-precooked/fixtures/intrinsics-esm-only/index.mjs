// Uses only ESM-compatible intrinsics so the off-mode test (preservePaths: false)
// doesn't crash on undefined `__dirname`/`__filename`. The off-mode test only
// proves that paths leak to the merged bundle's location.
export const url = import.meta.url;
