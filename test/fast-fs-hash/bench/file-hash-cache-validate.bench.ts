/**
 * Benchmark: FileHashCache update — nothing changed (hot path).
 *
 * The cache file is pre-seeded with valid data; each iteration opens
 * and stat-matches (all entries -> upToDate).
 *
 * Uses the same raw-data fixtures as hashfiles.bench.ts (~705 files).
 */

import path from "node:path";

import { FileHashCache } from "fast-fs-hash";
import { test } from "vite-plus/test";

import { IO_BENCH_OPTS } from "./_bench-options";

const { generate } = require("./generate-raw-data.cjs") as {
  generate: () => { files: string[]; modFilePath: string; cacheDir: string };
};

const RAW_DATA_DIR = path.join(import.meta.dirname, "raw-data");

let counter = 0;
function cp(cacheDir: string, label: string): string {
  return path.join(cacheDir, `${label}-${++counter}.cache`);
}

test("FileHashCache — no change", async ({ bench }) => {
  const { files, cacheDir } = generate();

  // Seed
  const seedCp = cp(cacheDir, "seed");
  {
    const cache = new FileHashCache({ cachePath: seedCp, files, rootPath: RAW_DATA_DIR });
    using session = await cache.open();
    await session.write();
  }

  const benchCp = cp(cacheDir, "unchanged");
  {
    const cache = new FileHashCache({ cachePath: benchCp, files, rootPath: RAW_DATA_DIR });
    using session = await cache.open();
    await session.write();
  }

  const benchCache = new FileHashCache({ cachePath: benchCp, files, rootPath: RAW_DATA_DIR });

  await bench("native  no change", async () => {
    benchCache.invalidateAll();
    using _session = await benchCache.open();
  }).run(IO_BENCH_OPTS);
});
