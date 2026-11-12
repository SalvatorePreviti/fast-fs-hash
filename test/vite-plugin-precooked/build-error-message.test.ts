import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

let dir: string;
const silent = { error() {}, warn() {}, info() {}, debug() {} };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-builderr-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: build-failure ergonomics", () => {
  test("a failed build throws an error naming the offending bundle, keeping the original as cause", async () => {
    const entry = path.join(dir, "does-not-exist.mjs");
    const handle = definePrecookedBundles(
      [{ name: "brokenbundle", entries: { "@precooked-fixtures/broken": entry }, cache: false, watch: false }],
      { cacheDir: path.join(dir, "cache"), logger: silent },
    );
    try {
      let caught: unknown;
      try {
        await handle.resolve("brokenbundle");
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/bundle "brokenbundle" failed to build/);
      // The original rolldown error is preserved as `cause` for diagnosis.
      expect((caught as Error).cause).toBeInstanceOf(Error);
    } finally {
      await handle.dispose();
    }
  });
});
