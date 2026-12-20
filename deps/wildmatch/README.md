# wildmatch (vendored)

git/rsync-style filename/pathname pattern matcher used by the fast-fs-hash file
watcher to evaluate `ignore` glob rules (`**`/globstar, `?`, `[...]` classes,
ranges, negation). Pure-C string matching with no syscalls, so it behaves
identically on every OS.

- **Upstream:** https://github.com/davvid/wildmatch
- **Author:** David Aguilar, based on the OpenBSD `fnmatch(3)` implementation
  (derived from Berkeley `fnmatch`).
- **License:** BSD 3-Clause — see [`LICENSE`](./LICENSE). The `wildmatch.c` /
  `wildmatch.h` file headers retain the original Berkeley copyright notice.

## Files

| File           | Purpose                                                     |
| -------------- | ----------------------------------------------------------- |
| `wildmatch.c`  | Single-TU implementation (compiled into each addon target). |
| `wildmatch.h`  | Public API: `int wildmatch(const char *pat, const char *str, int flags)`. |
| `LICENSE`      | BSD 3-Clause license text.                                  |

## Usage in this project

Called with flags `WM_PATHNAME | WM_WILDSTAR` (gitignore semantics: `**` crosses
`/`, a single `*` does not; dotfiles are matchable by `*`) by
`src/native/core/glob.h` (git's ignore, attribute and `includeIf` patterns, and
watcher globs) and by the
name globs of `countFiles`, `pruneFiles` and `cloneTree`; with `0` or
`WM_PATHNAME` alone by git's pathspecs and `diff.orderFile`. Compiled directly
into each `.node` addon target from `CMakeLists.txt`, like `deps/lz4/lz4.c`.

## Updating

Re-copy `wildmatch.c`, `wildmatch.h`, and `LICENSE` from the upstream repo, then
keep the local `wildmatch()`, as three things differ.

It is a loop, and goes back to the last star within a name and to the last `**/`
between slashes alone: upstream's `match()` calls itself at each star, which ends
the process where the stars are many and the stack small (256 KiB on our pool
threads), and takes a pattern of twelve stars past any time on a name of 200 bytes.

It has no `WM_PERIOD` nor `WM_LEADING_DIR`, and a `**/` that follows neither a
slash nor the start stands for nothing, where upstream lets it take folders. We
match such a pattern against names alone: git's reach it rewritten (`core/glob.h`).

`**/` looks for its next `/` from where the match has
come to (`strchr(string, '/')`), where upstream starts again at the beginning
(`strchr(stringstart, '/')`) and lets `a/c/**/c/d` match `a/c/d`, as git does not.
