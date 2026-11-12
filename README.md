# fast-fs-hash

[![CI](https://img.shields.io/github/actions/workflow/status/SalvatorePreviti/fast-fs-hash/ci.yml?branch=main&label=CI)](https://github.com/SalvatorePreviti/fast-fs-hash/actions/workflows/ci.yml)
[![GitHub](https://img.shields.io/github/license/SalvatorePreviti/fast-fs-hash)](https://github.com/SalvatorePreviti/fast-fs-hash)
[![API Docs](https://img.shields.io/badge/docs-API-blue)](https://salvatorepreviti.github.io/fast-fs-hash/)

Monorepo for two published packages: a native filesystem hashing library, and the Vite/Vitest
plugin built on top of it.

## Packages

| Package                                                 | Version                                                                                                           | Description                                                                                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [fast-fs-hash](packages/fast-fs-hash)                   | [![npm](https://img.shields.io/npm/v/fast-fs-hash)](https://www.npmjs.com/package/fast-fs-hash)                   | Blazing fast filesystem hashing for Node.js — xxHash3-128 via a native C++ addon, a binary file-hash cache, and a cross-platform file watcher. Zero dependencies. |
| [vite-plugin-precooked](packages/vite-plugin-precooked) | [![npm](https://img.shields.io/npm/v/vite-plugin-precooked)](https://www.npmjs.com/package/vite-plugin-precooked) | Precook heavy dependencies into virtual modules so Vitest workers skip per-file disk reads, parses and evaluations.                                               |

Each package has its own README, its own version counter, and is released independently — see
[CONTRIBUTING.md](CONTRIBUTING.md).

## Install

```sh
npm install fast-fs-hash
npm install -D vite-plugin-precooked
```

## Repository layout

```text
packages/fast-fs-hash/           the hashing library (C++ addon + TypeScript)
packages/vite-plugin-precooked/  the Vite/Vitest plugin
npm/                             10 platform-specific binary packages for the addon
test/fast-fs-hash/               tests for the library
test/vite-plugin-precooked/      tests for the plugin
scripts/                         build, release and maintenance tooling
```

## Development

```sh
npm install
npm run build      # native addon + both packages
npm test           # both suites
npm run typecheck
npm run lint
```

`npm run build:native` must have run at least once before the tests: both suites resolve
`fast-fs-hash` to source, which loads the addon.

## License

[MIT](LICENSE) © Salvatore Previti
