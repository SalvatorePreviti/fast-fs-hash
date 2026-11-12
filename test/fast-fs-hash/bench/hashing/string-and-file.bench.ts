/**
 *
 * Tests digestString, digestStringTo, digestFile, digestFileTo,
 * digestFilesSequential, digestFilesParallel across various inputs.
 *
 * Run with: npx vitest bench test/bench/hashing/string-and-file.bench.ts
 */

import { resolve } from "node:path";

import * as native from "fast-fs-hash";
import { describe, test } from "vite-plus/test";

import { getBenchOptions } from "../_bench-options";

const benchOptions = getBenchOptions({ time: 100, warmupTime: 50, warmupIterations: 3 });

const SMALL_STR = "hello world xxhash128 benchmark test string";
const MEDIUM_STR = "x".repeat(4096);
const LARGE_STR = "x".repeat(256 * 1024);

const STRINGS = [
  { label: "44 chars", value: SMALL_STR },
  { label: "4 K chars", value: MEDIUM_STR },
  { label: "256 K chars", value: LARGE_STR },
] as const;

const OUT_BUF = Buffer.alloc(16);
const OUT_BUF_32 = Buffer.alloc(32);

const FIXTURE_DIR = resolve(__dirname, "../../fixtures/hash-fixture");
const FIXTURE_FILES = [
  resolve(FIXTURE_DIR, "a.txt"),
  resolve(FIXTURE_DIR, "b.txt"),
  resolve(FIXTURE_DIR, "data-4k.bin"),
];

describe.each(STRINGS)("digestString", ({ label, value }) => {
  test(label, async ({ bench }) => {
    const n = native.digestString;
    await bench("Native", () => {
      n(value);
    }).run(benchOptions);
  });
});

describe.each(STRINGS)("digestStringTo", ({ label, value }) => {
  test(label, async ({ bench }) => {
    const n = native.digestStringTo;
    await bench("Native", () => {
      n(value, OUT_BUF);
    }).run(benchOptions);
  });
});

describe.each(STRINGS)("digestStringTo (with offset)", ({ label, value }) => {
  test(label, async ({ bench }) => {
    const n = native.digestStringTo;
    await bench("Native", () => {
      n(value, OUT_BUF_32, 8);
    }).run(benchOptions);
  });
});

test("digestFile (4 KB)", async ({ bench }) => {
  const filePath = resolve(FIXTURE_DIR, "data-4k.bin");
  const n = native.digestFile;
  await bench("Native", async () => {
    await n(filePath);
  }).run(benchOptions);
});

test("digestFileTo (4 KB)", async ({ bench }) => {
  const filePath = resolve(FIXTURE_DIR, "data-4k.bin");
  const n = native.digestFileTo;
  await bench("Native", async () => {
    await n(filePath, OUT_BUF);
  }).run(benchOptions);
});

test("digestFilesSequential (3 files)", async ({ bench }) => {
  const n = native.digestFilesSequential;
  await bench("Native", async () => {
    await n(FIXTURE_FILES);
  }).run(benchOptions);
});

test("digestFilesParallel (3 files)", async ({ bench }) => {
  const n = native.digestFilesParallel;
  await bench("Native", async () => {
    await n(FIXTURE_FILES);
  }).run(benchOptions);
});
