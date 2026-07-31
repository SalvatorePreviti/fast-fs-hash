/**
 * Benchmark: findNearestFile — native vs Node.js "walk up looking for a config".
 *
 * Scenarios mirror find-nearest-project-files.bench.ts so the numbers are
 * directly comparable, plus the two things this API adds over it:
 *  - multiple candidate names probed per level (3 names instead of 1)
 *  - `read: true`, which folds the file read into the same walk
 */

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { findNearestFile, findNearestFileSync } from "fast-fs-hash";
import { bench, describe } from "vitest";
import { getBenchOptions } from "./_bench-options";

const FIXTURE_DIR = path.join(tmpdir(), `fast-fs-hash-bench-find-nearest-file-${process.pid}`);

//  - Fixture setup

function buildFixture(depth: number): { root: string; start: string } {
  const root = path.join(FIXTURE_DIR, `d${depth}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "package.json"), `{"name":"root"}\n`);

  let dir = root;
  for (let i = 0; i < depth; i++) {
    dir = path.join(dir, `lvl${i}`);
    mkdirSync(dir, { recursive: true });
  }
  return { root, start: dir };
}

//  - Pure-Node implementations for comparison.

const MAX_DEPTH = 128;

function nodeFindSync(startPath: string, names: readonly string[], read: boolean): string | null {
  let dir = path.resolve(startPath);
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    for (const name of names) {
      const p = path.join(dir, name);
      try {
        if (statSync(p).isFile()) {
          if (read) {
            readFileSync(p);
          }
          return p;
        }
      } catch {
        // keep probing
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return null;
}

async function nodeFind(startPath: string, names: readonly string[], read: boolean): Promise<string | null> {
  let dir = path.resolve(startPath);
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    for (const name of names) {
      const p = path.join(dir, name);
      try {
        if ((await stat(p)).isFile()) {
          if (read) {
            await readFile(p);
          }
          return p;
        }
      } catch {
        // keep probing
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return null;
}

//  - Benchmark suites

const ONE = ["package.json"];
const THREE = ["tsconfig.build.json", "tsconfig.json", "package.json"];

describe("findNearestFile", () => {
  const shallow = buildFixture(3);
  const deep = buildFixture(12);

  describe("shallow (3 levels deep, 1 name)", () => {
    bench(
      "native (sync)",
      () => {
        findNearestFileSync(shallow.start, ONE);
      },
      getBenchOptions()
    );
    bench(
      "native (async)",
      async () => {
        await findNearestFile(shallow.start, ONE);
      },
      getBenchOptions()
    );
    bench(
      "Node.js (sync, fs.statSync)",
      () => {
        nodeFindSync(shallow.start, ONE, false);
      },
      getBenchOptions()
    );
    bench(
      "Node.js (async, fs.stat)",
      async () => {
        await nodeFind(shallow.start, ONE, false);
      },
      getBenchOptions()
    );
  });

  describe("deep (12 levels deep, 1 name)", () => {
    bench(
      "native (sync)",
      () => {
        findNearestFileSync(deep.start, ONE);
      },
      getBenchOptions()
    );
    bench(
      "native (async)",
      async () => {
        await findNearestFile(deep.start, ONE);
      },
      getBenchOptions()
    );
    bench(
      "Node.js (sync, fs.statSync)",
      () => {
        nodeFindSync(deep.start, ONE, false);
      },
      getBenchOptions()
    );
  });

  describe("deep (12 levels deep, 3 names)", () => {
    bench(
      "native (sync)",
      () => {
        findNearestFileSync(deep.start, THREE);
      },
      getBenchOptions()
    );
    bench(
      "Node.js (sync, fs.statSync)",
      () => {
        nodeFindSync(deep.start, THREE, false);
      },
      getBenchOptions()
    );
  });

  describe("deep (12 levels deep, 1 name, read)", () => {
    bench(
      "native (sync)",
      () => {
        findNearestFileSync(deep.start, ONE, { read: true });
      },
      getBenchOptions()
    );
    bench(
      "native (async)",
      async () => {
        await findNearestFile(deep.start, ONE, { read: true });
      },
      getBenchOptions()
    );
    bench(
      "Node.js (sync, fs.statSync + readFileSync)",
      () => {
        nodeFindSync(deep.start, ONE, true);
      },
      getBenchOptions()
    );
  });

  describe("hit in the start directory (1 name)", () => {
    bench(
      "native (sync)",
      () => {
        findNearestFileSync(shallow.root, ONE);
      },
      getBenchOptions()
    );
    bench(
      "Node.js (sync, fs.statSync)",
      () => {
        nodeFindSync(shallow.root, ONE, false);
      },
      getBenchOptions()
    );
  });
});
