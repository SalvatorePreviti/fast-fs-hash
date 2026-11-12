/**
 * Benchmark: FileHashCache update — one file changed.
 *
 * The cache file is pre-seeded, then a single file is mutated once.
 * Each iteration restores the stale cache snapshot and runs open + write,
 * so only the actual cache update is timed (not the file mutation).
 *
 * Uses the same raw-data fixtures as hashfiles.bench.ts (~705 files).
 */

import { copyFileSync } from "node:fs";
import path from "node:path";

import { FileHashCache } from "fast-fs-hash";
import { test } from "vite-plus/test";

import { IO_BENCH_OPTS } from "./_bench-options";

const { generate, mutateModFile } = require("./generate-raw-data.cjs") as {
  generate: () => { files: string[]; modFilePath: string; cacheDir: string };
  mutateModFile: () => void;
};

const RAW_DATA_DIR = path.join(import.meta.dirname, "raw-data");

let counter = 0;
function cp(cacheDir: string, label: string): string {
  return path.join(cacheDir, `${label}-${++counter}.cache`);
}

test("FileHashCache — 1 file changed", async ({ bench }) => {
  const { files, cacheDir } = generate();

  // Warmup
  const warmupCp = cp(cacheDir, "warmup");
  {
    const cache = new FileHashCache({ cachePath: warmupCp, files, rootPath: RAW_DATA_DIR });
    using session = await cache.open();
    await session.write();
  }

  const benchCp = cp(cacheDir, "one-change");
  const stalePath = benchCp + ".stale";

  // Seed the cache
  {
    const cache = new FileHashCache({ cachePath: benchCp, files, rootPath: RAW_DATA_DIR });
    using session = await cache.open();
    await session.write();
  }

  // Save stale snapshot, then mutate one file
  copyFileSync(benchCp, stalePath);
  mutateModFile();

  const benchCache = new FileHashCache({ cachePath: benchCp, files, rootPath: RAW_DATA_DIR });

  await bench("native  1 file changed", async () => {
    copyFileSync(stalePath, benchCp);
    benchCache.invalidateAll();
    using session = await benchCache.open();
    if (session.status === "upToDate") {
      throw new Error("should not be upToDate");
    }
    await session.write();
  }).run(IO_BENCH_OPTS);
});
