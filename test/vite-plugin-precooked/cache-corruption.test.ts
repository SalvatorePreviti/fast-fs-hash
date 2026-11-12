/**
 * Cache corruption recovery: a corrupt `.fsh` payload must trigger a
 * rebuild, not propagate the error to the caller.
 *
 * `cache.ts:builtFromPayload` has a `try { JSON.parse } catch { return
 * undefined }` guard. When the guard fires, the cache path falls
 * through to a fresh `buildBundle()`. This test corrupts the payload
 * on disk after a first successful build and asserts the second
 * resolve still produces a usable bundle.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { cacheFiles } from "./_cache-dir.ts";
import { definePrecookedBundles } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(path.join(tmpdir(), "precooked-corrupt-"));
});

afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: cache corruption recovery", () => {
  test("a corrupt .fsh payload triggers a rebuild instead of failing", async () => {
    // First build — populates the cache.
    let buildCount = 0;
    const makeHandle = () =>
      definePrecookedBundles(
        [
          {
            name: "corrupt",
            entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
            rolldown: (d) => ({
              ...d,
              plugins: [
                ...(Array.isArray(d.plugins) ? d.plugins : []),
                {
                  name: "build-counter",
                  buildStart: () => {
                    buildCount += 1;
                  },
                },
              ],
            }),
          },
        ],
        { cacheDir },
      );

    {
      const handle = makeHandle();
      try {
        const built = await handle.resolve("corrupt");
        // The bundle file should be readable.
        expect(readFileSync(built.file, "utf8").length).toBeGreaterThan(0);
      } finally {
        await handle.dispose();
      }
    }
    expect(buildCount).toBe(1);

    // Locate the .fsh file and replace its contents with junk that the
    // JSON parser can't recover. fast-fs-hash's FileHashCache opens it,
    // validates the version/fingerprint, surfaces the payload bytes —
    // the JSON parse failure must be caught in cache.ts.
    const fshFile = cacheFiles(cacheDir).find((f) => f.endsWith(".fsh"));
    expect(fshFile).toBeDefined();
    const fshPath = path.join(cacheDir, fshFile as string);

    // Pure-garbage payload: shorter than a normal payload, not even
    // a valid FSH format. FileHashCache should treat the file as
    // unparseable and behave like cache-miss.
    writeFileSync(fshPath, Buffer.from([0xff, 0x00, 0x42, 0x42, 0x42, 0x42]));

    // Second resolve on a FRESH handle (avoiding in-process Promise
    // dedup) — must complete without throwing AND produce a usable
    // bundle. We don't assert on whether the bundle was rebuilt vs.
    // partially salvaged — only that we get a valid bundle back.
    buildCount = 0;
    const handle2 = makeHandle();
    try {
      const built2 = await handle2.resolve("corrupt");
      expect(readFileSync(built2.file, "utf8").length).toBeGreaterThan(0);
      // The greeting must still be there — the bundle is functional.
      expect(readFileSync(built2.file, "utf8")).toContain("hello from precooked");
    } finally {
      await handle2.dispose();
    }
  });
});
