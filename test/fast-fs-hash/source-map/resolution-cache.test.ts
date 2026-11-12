/**
 * One answer to "where does this specifier resolve to" per PROCESS, not per isolate.
 *
 * Node resolves a bare specifier by walking `node_modules` upwards and reading a `package.json` at each
 * level, and caches that per isolate — so a run that starts a worker per test file pays the whole walk
 * again in every one of them, for an answer identical in each.
 *
 * The stat on the way out is the safety argument, and has its own case: an entry whose file is gone is
 * dropped rather than served, so the tree moving under a long-lived process degrades to a slow resolve
 * instead of a wrong one.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, beforeEach, expect, test } from "vite-plus/test";

import { sharedResolutions } from "../../../packages/fast-fs-hash/src/loader-cache";
import { tmpRoot } from "../_tmp-root";

const ROOT = tmpRoot(join(__dirname, ".."), "resolution-cache");
// Its own name, so the test files vitest runs as threads over this one process cannot clear each
// other's entries — which is the whole reason a namespace is owned rather than global.
const cache = sharedResolutions("fast-fs-hash:test:resolution-cache");
const TARGET = join(ROOT, "target.mjs");
const OTHER = join(ROOT, "other.mjs");

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(TARGET, "export const v = 1;\n");
  writeFileSync(OTHER, "export const v = 2;\n");
});
afterAll(() => {
  cache.clear();
  rmSync(ROOT, { recursive: true, force: true });
});
beforeEach(() => {
  cache.clear();
});

test("remembers a resolution and hands it back", () => {
  const url = pathToFileURL(TARGET).href;
  expect(cache.get("k")).toBeUndefined();
  cache.set("k", url, TARGET);
  expect(cache.get("k")).toBe(url);
});

test("keys are opaque, so what the caller put in them is what separates the answers", () => {
  cache.set("a", pathToFileURL(TARGET).href, TARGET);
  cache.set("b", pathToFileURL(OTHER).href, OTHER);
  expect(cache.get("a")).toBe(pathToFileURL(TARGET).href);
  expect(cache.get("b")).toBe(pathToFileURL(OTHER).href);
  // Last write wins, which is what a rebuilt answer for the same question should do.
  cache.set("a", pathToFileURL(OTHER).href, OTHER);
  expect(cache.get("a")).toBe(pathToFileURL(OTHER).href);
});

test("drops an entry whose file is gone rather than serving it", () => {
  const gone = join(ROOT, "gone.mjs");
  writeFileSync(gone, "export const v = 3;\n");
  cache.set("k", pathToFileURL(gone).href, gone);
  expect(cache.get("k")).toBeDefined();

  rmSync(gone);
  expect(cache.get("k")).toBeUndefined();
  // Dropped, not merely refused: the next ask must not pay for the same stat again.
  expect(cache.clear()).toBe(0);
});

test("clear reports what it dropped", () => {
  cache.set("a", pathToFileURL(TARGET).href, TARGET);
  cache.set("b", pathToFileURL(TARGET).href, TARGET);
  expect(cache.clear()).toBe(2);
  expect(cache.get("a")).toBeUndefined();
});
