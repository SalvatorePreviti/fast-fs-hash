# Contributing

An npm-workspaces monorepo publishing `packages/fast-fs-hash`, the hashing library (C++ N-API addon

- TypeScript), and its 10 platform binary packages under `npm/`.

## Requirements

- Node.js ≥ 22.0.0
- A C++ toolchain and CMake, for the native addon

## Setup

```bash
npm install
npm run build          # required at least once — see below
```

The test suite resolves `fast-fs-hash` to source, which loads the native addon; the processes some tests start load the
built package. Both must be built before `npm test`: the run fails with an explicit message where one is missing or
built from other sources. `FAST_FS_HASH_NO_NATIVE=1` skips the native paths.

## Build

```bash
npm run build              # native addon + the package + generated files
npm run build:native       # C++ addon (and the package, when built from other native sources)
npm run build:ts           # the package's JS/TS (and the local addon, when built from other sources)
npm run build:linux        # the addon on Linux, in Docker: run it before merging a change under src/native
npm run build:linux -- git-status watch/   # then those test files, by vitest's file filter
```

Where [ccache](https://ccache.dev) is installed (macOS, Linux) and its folder writable, a release build for this machine's
own architecture repeats no compile done before in any checkout with the same `node_modules`, nor on macOS the link's
optimization, kept in `thinlto/` in ccache's folder. That build's addon is the same bytes either way;
`CMAKE_C_COMPILER_LAUNCHER=env` in the environment turns both off on a fresh build folder (CMake 3.17 or later).

## Test

```bash
npm test
npm run test:watch
FFH_GIT=/usr/bin/git npm run test:ffh -- git-status   # compares with that git, not with PATH's first

npm run bench:ffh          # benchmarks: they take minutes, and write test/tmp/bench-fast-fs-hash.json, which the README generator reads back
```

The `git-*` tests compare with git, whose answers change by release: a run's last line says with which. The rows tell only
the newest release's behaviour for certain; the weekly workflow "Newest git" runs them with git's newest tag.

The rows of a `git-*.test.ts` file run in up to eight processes at once, one a core, as they wait for git (in watch
mode, in one). Each share is listed as `<file>?rows=<share>of<shares>`; to run one again, give that name in quotes. A row
must not read what another row made. What a file makes outside its rows is made in each process, so a fixture of many
files goes in a `beforeAll` of its `describe`, whose rows then run in one process.

## Lint, format and types

```bash
npm run lint       # vp check (format, lint, types) + clang-format over the C++
npm run lint:fix
npm run typecheck  # all three tsconfig projects, in parallel
```

The pre-commit hook (`.githooks/pre-commit`, which `npm install` sets as git's `core.hooksPath` when none is set; with another hooks path, `git config core.hooksPath .githooks`) checks the staged files, as staged, and writes nothing. When vp check or
clang-format fails, run `npm run lint:fix`, stage the fixed lines (`git add -p` for a partly staged file) and
commit again. A staged `LICENSE` or `NOTICES.md` needs its package copies staged with it: run
`node scripts/build-readme.js` and stage them.

## Generated files

Several files are generated; `npm run build` regenerates them, and CI fails when a committed one is
out of date.

- `packages/fast-fs-hash/README.md` is the authored source. The repo root `README.md` is a landing page
  and is copied nowhere.
- `build-readme.js` copies `LICENSE`/`NOTICES.md` into every publishable directory, and
  `packages/fast-fs-hash/README.md` into the 10 `npm/<platform>` packages: those README copies are not
  committed (ignored), written by `npm run build` and by the publish job.
- `update-benchmarks.js` writes the benchmark tables into the package's README.
- `update-versions.js` syncs `packages/fast-fs-hash/package.json`'s version and metadata out to the
  platform packages.

## Releasing

Bump the version in `packages/fast-fs-hash/package.json`; the root `package.json` deliberately has
no version.

## Project structure

```text
packages/fast-fs-hash/           library source, C++ under src/native/
packages/typedoc/                TypeDoc for `npm run docs`, with the TypeScript 6 it needs
npm/                             10 platform-specific binary packages
test/fast-fs-hash/               library tests, benchmarks and npm smoke test
scripts/                         build, release and maintenance tooling
tsconfig.base.json               settings every tsconfig project shares
```
