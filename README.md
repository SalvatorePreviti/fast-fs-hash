# fast-fs-hash

[![CI](https://img.shields.io/github/actions/workflow/status/SalvatorePreviti/fast-fs-hash/ci.yml?branch=main&label=CI)](https://github.com/SalvatorePreviti/fast-fs-hash/actions/workflows/ci.yml)
[![GitHub](https://img.shields.io/github/license/SalvatorePreviti/fast-fs-hash)](https://github.com/SalvatorePreviti/fast-fs-hash)
[![API Docs](https://img.shields.io/badge/docs-API-blue)](https://salvatorepreviti.github.io/fast-fs-hash/)

Monorepo for [fast-fs-hash](packages/fast-fs-hash): blazing fast filesystem hashing for Node.js —
xxHash3-128 via a native C++ addon, a binary file-hash cache, and a cross-platform file watcher. Zero
dependencies. Its own README is the documentation; [CONTRIBUTING.md](CONTRIBUTING.md) covers building
and releasing.

[![npm](https://img.shields.io/npm/v/fast-fs-hash)](https://www.npmjs.com/package/fast-fs-hash)

## Install

```sh
npm install fast-fs-hash
```

## Repository layout

```text
packages/fast-fs-hash/           the hashing library (C++ addon + TypeScript)
packages/typedoc/                TypeDoc for `npm run docs`, with the TypeScript 6 it needs
npm/                             10 platform-specific binary packages for the addon
test/fast-fs-hash/               tests for the library
scripts/                         build, release and maintenance tooling
```

## Development

```sh
npm install
npm run build      # native addon + the package
npm test
npm run typecheck
npm run lint
```

`npm run build:native` must have run at least once before the tests: the suite resolves
`fast-fs-hash` to source, which loads the addon.

## License

[MIT](LICENSE) © Salvatore Previti
