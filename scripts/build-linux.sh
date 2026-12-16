#!/usr/bin/env bash
# Builds the native addon in a Linux container: GCC and libstdc++ refuse code macOS's clang and libc++ accept.
# Arguments: vitest filters of fast-fs-hash's test files to run then, not as root, which no file mode stops. The
# checkout goes in through stdin: a mount of a folder the Docker VM does not share is empty, with no error.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"

COPYFILE_DISABLE=1 tar -C "$root" --exclude=./node_modules --exclude=./tmp --exclude=./.git --exclude='./packages/*/build' --exclude='./packages/*/dist' -cf - . |
docker run --rm -i -v fast-fs-hash-npm:/root/.npm node:22 bash -euo pipefail -c '
  mkdir /work && cd /work && tar -xf -
  apt-get update -qq && apt-get install -qq -y cmake >/dev/null
  npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
  npm run build:native
  if [ "$#" -gt 0 ]; then
    npm run build:ts
    chown -R node /work
    runuser -u node -- env HOME=/home/node npx vitest run --project fast-fs-hash "$@"
  fi
' build-linux "$@"
