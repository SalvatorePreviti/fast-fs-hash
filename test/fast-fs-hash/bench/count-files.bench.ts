/**
 * Benchmark: countFiles — native vs Node.js directory counting.
 *
 * Node's fastest idiomatic count is `fs.readdir(dir, { withFileTypes: true })`
 * then filtering `Dirent.isFile()` — it always materializes the full entry
 * array (and a Dirent per entry). The native scanner reads the entry type from
 * the directory read itself and filters inline.
 *
 * Scenarios: a flat directory, a recursive tree, and "all entries" — which on
 * macOS takes the getattrlist(ATTR_DIR_ENTRYCOUNT) O(1) metadata fast path
 * instead of enumerating (elsewhere it enumerates, same as the other rows).
 */

import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as native from "fast-fs-hash";
import { describe, test } from "vite-plus/test";

import { getBenchOptions } from "./_bench-options";

const ROOT = join(tmpdir(), `fast-fs-hash-count-files-bench-${process.pid}`);
const FLAT = join(ROOT, "flat"); // 5000 direct files
const TREE = join(ROOT, "tree"); // ~5000 files across 50 subdirs

function buildFixtures(): void {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(FLAT, { recursive: true });
  for (let i = 0; i < 5000; i++) {
    writeFileSync(join(FLAT, `file-${i}.${i % 5 === 0 ? "ts" : "js"}`), "");
  }
  for (let d = 0; d < 50; d++) {
    const sub = join(TREE, `dir-${d}`);
    mkdirSync(sub, { recursive: true });
    for (let i = 0; i < 100; i++) {
      writeFileSync(join(sub, `file-${i}.${i % 5 === 0 ? "ts" : "js"}`), "");
    }
  }
}

// -- Node.js baselines --

async function nodeCount(dir: string, recursive: boolean): Promise<number> {
  let n = 0;
  for (const e of await readdir(dir, { withFileTypes: true, recursive })) {
    if (e.isFile()) {
      n++;
    }
  }
  return n;
}

function nodeCountSync(dir: string, recursive: boolean): number {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive })) {
    if (e.isFile()) {
      n++;
    }
  }
  return n;
}

describe("countFiles", async () => {
  buildFixtures();
  await native.countFiles(FLAT); // pre-warm the native pool (one-time spawn cost)
  const opts = getBenchOptions();

  // `onlyFiles` forces enumeration (the fair "count only files" comparison to
  // Node's Dirent.isFile filter) — the unfiltered default would take the O(1)
  // fast path on macOS, benched separately below.
  test("flat directory, files only (5000)", async ({ bench }) => {
    await bench.compare(
      bench("native (sync)", () => void native.countFilesSync(FLAT, { onlyFiles: true })),
      bench("native (async)", async () => void (await native.countFiles(FLAT, { onlyFiles: true }))),
      bench("Node.js (sync, readdir withFileTypes)", () => void nodeCountSync(FLAT, false)),
      bench("Node.js (async, readdir withFileTypes)", async () => void (await nodeCount(FLAT, false))),
      opts,
    );
  });

  test("recursive tree, files only (~5000)", async ({ bench }) => {
    await bench.compare(
      bench("native (sync)", () => void native.countFilesSync(TREE, { recursive: true, onlyFiles: true })),
      bench("native (async)", async () => void (await native.countFiles(TREE, { recursive: true, onlyFiles: true }))),
      bench("Node.js (sync, readdir recursive)", () => void nodeCountSync(TREE, true)),
      bench("Node.js (async, readdir recursive)", async () => void (await nodeCount(TREE, true))),
      opts,
    );
  });

  // The default (count every entry, one level, unfiltered) → macOS reads the
  // count from directory metadata (getattrlist) in O(1); Node must enumerate.
  test("all entries — macOS O(1) fast path (5000)", async ({ bench }) => {
    await bench.compare(
      bench("native (sync)", () => void native.countFilesSync(FLAT)),
      bench("native (async)", async () => void (await native.countFiles(FLAT))),
      bench("Node.js (sync, readdir)", () => void readdirSync(FLAT).length),
      bench("Node.js (async, readdir)", async () => void (await readdir(FLAT)).length),
      opts,
    );
  });
});
