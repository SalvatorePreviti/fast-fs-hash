/**
 * Benchmark: pruneFiles — native vs Node.js cache pruning.
 *
 * A realistic prune decides which files to evict: enumerate the directory, read
 * each file's mtime, order newest-first, and select the surplus. The native
 * scanner does it in one C++ pass reading the type from the directory read; the
 * Node baseline is `fs.readdir` + a `stat` per entry + a sort. Both run with
 * `dryRun` so the work is identical and repeatable (no destructive deletes).
 *
 * The second scenario is the hot "cache not full yet" call — `maxCount` above
 * the entry count, so nothing is pruned. On macOS the native side confirms that
 * from directory metadata in O(1) (getattrlist); a Node prune must at least
 * `readdir` to count.
 */

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as native from "fast-fs-hash";
import { describe, test } from "vite-plus/test";

import { getBenchOptions } from "./_bench-options";

const ROOT = join(tmpdir(), `fast-fs-hash-prune-files-bench-${process.pid}`);
const FLAT = join(ROOT, "flat"); // 5000 direct files

function buildFixtures(): void {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(FLAT, { recursive: true });
  for (let i = 0; i < 5000; i++) {
    writeFileSync(join(FLAT, `file-${i}.log`), "x");
  }
}

// -- Node.js baselines --

/** Select the surplus (all but the newest `keep`) — the work a real prune does before unlinking. */
async function nodePrune(dir: string, keep: number): Promise<number> {
  const names = await readdir(dir);
  const stats = await Promise.all(names.map(async (n) => ({ n, s: await stat(join(dir, n)) })));
  const files = stats.filter((x) => x.s.isFile());
  files.sort((a, b) => b.s.mtimeMs - a.s.mtimeMs);
  return Math.max(0, files.length - keep);
}

function nodePruneSync(dir: string, keep: number): number {
  const files = readdirSync(dir)
    .map((n) => ({ n, s: statSync(join(dir, n)) }))
    .filter((x) => x.s.isFile());
  files.sort((a, b) => b.s.mtimeMs - a.s.mtimeMs);
  return Math.max(0, files.length - keep);
}

describe("pruneFiles", async () => {
  buildFixtures();
  await native.pruneFiles(FLAT, { maxCount: 100, dryRun: true }); // pre-warm the native pool
  const opts = getBenchOptions();

  // Over budget: everything must be examined to pick the oldest to evict.
  test("prune scan — over budget, dryRun (5000)", async ({ bench }) => {
    await bench.compare(
      bench("native (sync)", () => void native.pruneFilesSync(FLAT, { maxCount: 100, dryRun: true })),
      bench("native (async)", async () => void (await native.pruneFiles(FLAT, { maxCount: 100, dryRun: true }))),
      bench("Node.js (sync, readdir + stat + sort)", () => void nodePruneSync(FLAT, 100)),
      bench("Node.js (async, readdir + stat + sort)", async () => void (await nodePrune(FLAT, 100))),
      opts,
    );
  });

  // Under budget: nothing to prune — native confirms via directory metadata in
  // O(1) on macOS; a Node prune still has to readdir to count.
  test("nothing to prune — macOS O(1) guard (5000)", async ({ bench }) => {
    await bench.compare(
      bench("native (sync)", () => void native.pruneFilesSync(FLAT, { maxCount: 10_000 })),
      bench("native (async)", async () => void (await native.pruneFiles(FLAT, { maxCount: 10_000 }))),
      bench("Node.js (sync, readdir count)", () => void (readdirSync(FLAT).length <= 10_000)),
      bench("Node.js (async, readdir count)", async () => void ((await readdir(FLAT)).length <= 10_000)),
      opts,
    );
  });
});
