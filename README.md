# vite-plugin-precooked

A Vite/Vitest plugin that prebundles heavy dependencies once in the Vitest parent process and serves them to workers as virtual modules.

## Status

This repository now tracks only `vite-plugin-precooked`.
The legacy `vite-plugin-fuse` package and test suite have been removed.

## Package

- `packages/vite-plugin-precooked`

## Development

```bash
npm install
npm run build
npm test
npm run typecheck
npm run lint
```

## Notes

- Target stack: Vite 8 + Vitest 4
- Node.js: >= 22
