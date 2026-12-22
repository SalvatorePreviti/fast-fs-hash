# LZ4 (vendored)

Fast LZ compression algorithm (block format) used by fast-fs-hash to compress
cache payloads. Single-file embed — `lz4.c` is compiled directly into each addon
target, no separate static library.

- **Upstream:** https://github.com/lz4/lz4
- **Author:** Yann Collet.
- **Version:** 1.11.1.
- **License:** BSD 2-Clause — see [`LICENSE`](./LICENSE). BSD 2-Clause is
  permissive and compatible with this project's MIT license (retain the
  copyright notice).

## Files

| File      | Purpose                                              |
| --------- | ---------------------------------------------------- |
| `lz4.c`   | Block compression/decompression implementation.      |
| `lz4.h`   | Public API.                                          |
| `LICENSE` | BSD 2-Clause license text.                           |

## Usage in this project

Compiled into each `.node` addon target from `CMakeLists.txt`. The build defines
`LZ4LIB_VISIBILITY=` (hidden symbols → dead-strip unused functions) and
`LZ4_STATIC_LINKING_ONLY_DISABLE_MEMORY_ALLOCATION` (we never use the streaming
alloc functions). No SIMD intrinsics — relies on compiler auto-vectorization;
`LZ4_FAST_DEC_LOOP` auto-enables on x86_64 and aarch64.

## Updating

Manually re-copy `lz4.c`, `lz4.h`, and `LICENSE` from `lib/` of the desired upstream
release tag. Kept verbatim but for one line, so upstream fixes apply cleanly:

- `LZ4_DECOMPRESS_INPLACE_MARGIN` in `lz4.h` is that of
  https://github.com/lz4/lz4/pull/2104: with upstream's margin up to 1.11.1 a block
  decompressed in place, as the cache's body is, could fail or come out wrong. It
  goes with the update to the first release holding that pull request.
