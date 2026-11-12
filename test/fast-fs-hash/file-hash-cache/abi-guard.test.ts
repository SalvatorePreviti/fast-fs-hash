/**
 * Cross-language ABI guard tests.
 *
 * The `rs/` corruption bug was a JS↔native state-buffer layout skew: a stale
 * `.node` read `cachePath` 4 bytes off, so the cache was written to a cwd-relative
 * truncation of the intended absolute path. These tests catch that class directly:
 * the native-exported layout constants must match JS, and a written cache must land
 * at the exact absolute path requested.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { FileHashCache } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import {
  CACHE_ABI_VERSION,
  HEADER_SIZE,
  STATE_HEADER_SIZE,
} from "../../../packages/fast-fs-hash/src/file-hash-cache-format";
import { binding } from "../../../packages/fast-fs-hash/src/init-native";
import { tmpRoot } from "../_tmp-root";

const TEST_DIR = tmpRoot(import.meta.dirname, "fhc-abi-guard");
const FIXTURE_DIR = path.join(TEST_DIR, "fixtures");
const CACHE_DIR = path.join(TEST_DIR, "cache");

beforeAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(FIXTURE_DIR, { recursive: true });
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(path.join(FIXTURE_DIR, "a.txt"), "hello\n");
});

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("FileHashCache ABI guard [native]", () => {
  it("native-exported layout constants match the JS layout", () => {
    expect(binding.cacheAbiVersion).toBe(CACHE_ABI_VERSION);
    expect(binding.cacheAbiStateHeaderSize).toBe(STATE_HEADER_SIZE);
    expect(binding.cacheAbiHeaderSize).toBe(HEADER_SIZE);
  });

  it("writes the cache to the exact absolute cachePath (no path skew)", async () => {
    const cp = path.join(CACHE_DIR, "abs-landing.cache");
    const cache = new FileHashCache({
      cachePath: cp,
      files: [path.join(FIXTURE_DIR, "a.txt")],
      rootPath: FIXTURE_DIR,
      version: 1,
    });
    using session = await cache.open();
    await session.write();

    // A layout skew would materialize the file at a cwd-relative truncation of
    // `cp` instead of `cp` itself, so an exact-path existence check pins it down.
    expect(existsSync(cp)).toBe(true);
  });
});
