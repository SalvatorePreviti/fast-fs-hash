#!/usr/bin/env bash
# Builds the native addon in a Linux container: GCC and libstdc++ refuse code macOS's clang and libc++ accept.
# Arguments: vitest filters of fast-fs-hash's test files to run then. The checkout is mounted read-only.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"

docker run --rm -v "$root:/src:ro" -v fast-fs-hash-npm:/root/.npm node:22 bash -euo pipefail -c '
  apt-get update -qq && apt-get install -qq -y cmake >/dev/null
  mkdir /work && cd /work
  tar -C /src --exclude=./node_modules --exclude=./tmp --exclude=./.git --exclude=./packages/*/build --exclude=./packages/*/dist -cf - . | tar -xf -
  npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
  npm run build:native
  if [ "$#" -gt 0 ]; then
    npm run build:ts
    npx vitest run --project fast-fs-hash "$@"
  fi
' build-linux "$@"
