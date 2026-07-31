/**
 * Test-only decoder for the NUL-separated path buffer `encodeFilePaths` produces.
 *
 * Deliberately naive: the encoder is the optimized production code, so its oracle
 * must be independent of it. Lives here rather than in `src/` because nothing
 * ships a decoder — the encoded buffer is an internal transport to C++ and is
 * never handed back to JS.
 */

/** Split a NUL-terminated path buffer into its entries. */
export function decodeOracle(buf: Uint8Array): string[] {
  const paths: string[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      paths.push(Buffer.from(buf.subarray(start, i)).toString("utf-8"));
      start = i + 1;
    }
  }
  return paths;
}
