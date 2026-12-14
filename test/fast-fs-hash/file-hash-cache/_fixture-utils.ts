import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

let epoch = 1_700_000_000;

/**
 * Writes `content` to `filePath` and stamps it with a whole second of its own, never reused, so the stat tells every
 * edit apart: the suite turns the racily-clean rule off (vite.config.ts), and Windows' clock ticks every 15.6 ms, so an
 * edit at the same size right after another can keep its size, mtime and ctime.
 */
export function writeWithMtime(filePath: string, content: string): void {
  writeFileSync(filePath, content);
  const t = new Date(++epoch * 1000);
  utimesSync(filePath, t, t);
}

export interface CacheTestDirs {
  TEST_DIR: string;
  FIXTURE_DIR: string;
  CACHE_DIR: string;
  cachePath: (label?: string, subdir?: string) => string;
  fixtureFile: (name: string) => string;
}

/**
 * Per-test-file fixture scaffolding. Registers vitest `beforeAll`/`afterAll`
 * hooks to create and tear down `tmp/<label>/{fixtures,cache}`, and returns
 * helpers:
 *   - `cachePath(label?, subdir?)` — unique cache file path; `subdir` (e.g.
 *     `"nested/deep"`) is created on demand under CACHE_DIR.
 *   - `fixtureFile(name)` — absolute path under FIXTURE_DIR.
 *
 * Callers add their own `beforeAll` to write fixture file contents.
 */
export function setupCacheTestDir(label: string): CacheTestDirs {
  const TEST_DIR = tmpRoot(import.meta.dirname, label);
  const FIXTURE_DIR = path.join(TEST_DIR, "fixtures");
  const CACHE_DIR = path.join(TEST_DIR, "cache");

  let counter = 0;
  const cachePath = (name = "test", subdir?: string): string => {
    const dir = subdir ? path.join(CACHE_DIR, subdir) : CACHE_DIR;
    return path.join(dir, `${name}-${++counter}.cache`);
  };
  const fixtureFile = (name: string): string => path.join(FIXTURE_DIR, name);

  beforeAll(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
    mkdirSync(FIXTURE_DIR, { recursive: true });
    mkdirSync(CACHE_DIR, { recursive: true });
  });

  afterAll(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  return { TEST_DIR, FIXTURE_DIR, CACHE_DIR, cachePath, fixtureFile };
}
