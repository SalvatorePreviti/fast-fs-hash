/**
 * Benchmark: dirStats — native vs Node.js "count files + sum sizes".
 *
 * Node must `readdir` and then `stat` every file (each stat a separate syscall /
 * async round-trip). The native scanner does the whole walk + size accounting in
 * one C++ pass on a pool thread (and on Windows the size is free from the
 * directory read).
 *
 * Two representative scenarios: a flat directory and a recursive tree.
 */

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as native from "fast-fs-hash";
import { describe, test } from "vite-plus/test";

import { getBenchOptions } from "./_bench-options";

const ROOT = join(tmpdir(), `fast-fs-hash-dir-stats-bench-${process.pid}`);
const FLAT = join(ROOT, "flat"); // 5000 direct files
const TREE = join(ROOT, "tree"); // ~5000 files across 50 subdirs

function buildFixtures(): void {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(FLAT, { recursive: true });
  const body = Buffer.alloc(64, 0x61);
  for (let i = 0; i < 5000; i++) {
    writeFileSync(join(FLAT, `file-${i}.ts`), body);
  }
  for (let d = 0; d < 50; d++) {
    const sub = join(TREE, `dir-${d}`);
    mkdirSync(sub, { recursive: true });
    for (let i = 0; i < 100; i++) {
      writeFileSync(join(sub, `file-${i}.ts`), body);
    }
  }
}

// -- Node.js baselines: readdir + stat each file --

async function nodeDirStats(dir: string, recursive: boolean): Promise<{ count: number; bytes: bigint }> {
  let count = 0;
  let bytes = 0n;
  for (const e of await readdir(dir, { withFileTypes: true, recursive })) {
    if (e.isFile()) {
      const st = await stat(join(e.parentPath, e.name));
      count++;
      bytes += BigInt(st.size);
    }
  }
  return { count, bytes };
}

function nodeDirStatsSync(dir: string, recursive: boolean): { count: number; bytes: bigint } {
  let count = 0;
  let bytes = 0n;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive })) {
    if (e.isFile()) {
      const st = statSync(join(e.parentPath, e.name));
      count++;
      bytes += BigInt(st.size);
    }
  }
  return { count, bytes };
}

describe("dirStats", async () => {
  buildFixtures();
  await native.dirStats(FLAT); // pre-warm the native pool
  const opts = getBenchOptions();

  test("flat directory (5000 files)", async ({ bench }) => {
    await bench.compare(
      bench("native (sync)", () => void native.dirStatsSync(FLAT)),
      bench("native (async)", async () => void (await native.dirStats(FLAT))),
      bench("Node.js (sync, readdir + statSync)", () => void nodeDirStatsSync(FLAT, false)),
      bench("Node.js (async, readdir + stat)", async () => void (await nodeDirStats(FLAT, false))),
      opts,
    );
  });

  test("recursive tree (~5000 files)", async ({ bench }) => {
    await bench.compare(
      bench("native (sync)", () => void native.dirStatsSync(TREE, { recursive: true })),
      bench("native (async)", async () => void (await native.dirStats(TREE, { recursive: true }))),
      bench("Node.js (sync, readdir + statSync)", () => void nodeDirStatsSync(TREE, true)),
      bench("Node.js (async, readdir + stat)", async () => void (await nodeDirStats(TREE, true))),
      opts,
    );
  });
});
