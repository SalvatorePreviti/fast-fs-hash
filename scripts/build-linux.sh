#!/usr/bin/env bash
# Builds the native addon in a Linux container: GCC and libstdc++ refuse code macOS's clang and libc++ accept.
# Arguments: vitest filters of fast-fs-hash's test files to run then, not as root, which no file mode stops. The
# checkout goes in through stdin: a mount of a folder the Docker VM does not share is empty, with no error.
set -euo pipefail

# The tests compare with git, whose answers change by release: this one, which no Debian has, is built once into a volume
GIT_VERSION=2.98.0
GIT_SHA256=e47d8a27b093a7f1c3bb7dd0b11af9a9f187b14b62349033f45e7e3c7ad15725

root="$(cd "$(dirname "$0")/.." && pwd)"

COPYFILE_DISABLE=1 tar -C "$root" --exclude=./node_modules --exclude=./tmp --exclude=./.git --exclude='./packages/*/build' --exclude='./packages/*/dist' -cf - . |
docker run --rm -i -v fast-fs-hash-npm:/root/.npm -v fast-fs-hash-git:/opt/git -e GIT_VERSION="$GIT_VERSION" -e GIT_SHA256="$GIT_SHA256" \
  node:22 bash -euo pipefail -c '
  mkdir /work && cd /work && tar -xf -
  apt-get update -qq && apt-get install -qq -y cmake >/dev/null
  npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
  npm run build:native
  if [ "$#" -gt 0 ]; then
    git="/opt/git/$GIT_VERSION-pcre2"  # without it git grep -w takes minutes on a long line
    if [ ! -x "$git/bin/git" ]; then
      apt-get install -qq -y libpcre2-dev >/dev/null
      mkdir /tmp/git && cd /tmp/git
      curl -fsSLo git.tar.xz "https://mirrors.edge.kernel.org/pub/software/scm/git/git-$GIT_VERSION.tar.xz"
      echo "$GIT_SHA256  git.tar.xz" | sha256sum -c --quiet -
      tar -xf git.tar.xz --strip-components 1
      make -s -j"$(nproc)" prefix="$git" USE_LIBPCRE2=1 NO_CURL=1 NO_EXPAT=1 NO_GETTEXT=1 NO_TCLTK=1 NO_PERL=1 NO_PYTHON=1 NO_RUST=1 install >/dev/null
      cd /work
    fi
    npm run build:ts
    chown -R node /work
    runuser -u node -- env HOME=/home/node FFH_GIT="$git/bin/git" npx vitest run --project fast-fs-hash "$@"
  fi
' build-linux "$@"
