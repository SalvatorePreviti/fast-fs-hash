/**
 * `cachePath` setter + `configure({ cachePath })`.
 *
 * The path is embedded in the JS ↔ C++ state buffer (which is sized to it), so
 * assigning rebuilds that buffer. It exists so one instance — and the watcher it
 * owns — can survive a change of cache file, which is the content-addressed
 * layout where the filename carries a fingerprint.
 *
 * The contract under test: the new file is validated from scratch (nothing
 * learned about the old one may leak across), relative paths resolve against
 * rootPath, and the swap is refused while a session holds the old buffer.
 */

import { existsSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { FileHashCache } from "fast-fs-hash";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { setupCacheTestDir } from "./_fixture-utils";

const { FIXTURE_DIR, cachePath: cp, fixtureFile: fx } = setupCacheTestDir("fhc-cache-path");

let files: string[];

beforeAll(() => {
  writeFileSync(fx("a.txt"), "aaa\n");
  writeFileSync(fx("b.txt"), "bbb\n");
  files = [fx("a.txt"), fx("b.txt")];
});

const makeCache = (cacheFile: string): FileHashCache =>
  new FileHashCache({ cachePath: cacheFile, files, rootPath: FIXTURE_DIR, version: 1 });

describe("cachePath setter", () => {
  it("writes to the new path and leaves the old file untouched", async () => {
    const first = cp();
    const second = cp();
    const cache = makeCache(first);

    {
      const s = await cache.open();
      expect(s.status).toBe("missing");
      await s.write();
    }
    expect(existsSync(first)).toBe(true);

    cache.cachePath = second;
    expect(cache.cachePath).toBe(second);

    {
      const s = await cache.open();
      expect(s.status).toBe("missing"); // brand-new file, not the old one's state
      await s.write();
    }
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);
  });

  // The whole point of the setter: one instance across builds. A stale
  // `dirty === null` would tell C++ to trust entries this instance never
  // validated, so switching back must re-validate rather than assume upToDate.
  it("re-validates a previously written file instead of trusting stale state", async () => {
    const first = cp();
    const second = cp();
    const cache = makeCache(first);

    {
      const s = await cache.open();
      await s.write();
    }
    // Second path gets its own cache…
    cache.cachePath = second;
    {
      const s = await cache.open();
      await s.write();
    }
    // …and switching back finds the first one still valid.
    cache.cachePath = first;
    {
      const s = await cache.open();
      expect(s.status).toBe("upToDate");
      s.close();
    }

    // A real change must still be detected after a swap.
    writeFileSync(fx("a.txt"), "aaa-changed-and-longer\n");
    cache.cachePath = second;
    {
      const s = await cache.open();
      expect(s.status).not.toBe("upToDate");
      await s.write();
    }
    writeFileSync(fx("a.txt"), "aaa\n"); // restore for other tests
  });

  it("is a no-op when assigned the path it already has", async () => {
    const only = cp();
    const cache = makeCache(only);
    {
      const s = await cache.open();
      await s.write();
    }
    cache.cachePath = only; // must not discard the validated state
    {
      const s = await cache.open();
      expect(s.status).toBe("upToDate");
      s.close();
    }
  });

  it("resolves a relative path against rootPath", () => {
    const cache = makeCache(cp());
    cache.cachePath = "nested-name.fsh";
    expect(cache.cachePath).toBe(join(FIXTURE_DIR, "nested-name.fsh"));
  });

  it("throws while a session is open, and works once it is closed", async () => {
    const first = cp();
    const second = cp();
    const cache = makeCache(first);

    const session = await cache.open();
    expect(() => {
      cache.cachePath = second;
    }).toThrow(/cannot be changed while a session is open/);
    expect(cache.cachePath).toBe(first); // unchanged after the throw

    session.close();
    cache.cachePath = second;
    expect(cache.cachePath).toBe(second);
  });

  it("configure({ cachePath }) resolves against a rootPath set in the same call", () => {
    const cache = makeCache(cp());
    cache.configure({ rootPath: FIXTURE_DIR, cachePath: "from-configure.fsh" });
    expect(cache.cachePath).toBe(join(FIXTURE_DIR, "from-configure.fsh"));
    expect(basename(cache.cachePath)).toBe("from-configure.fsh");
  });

  it("keeps an attached watcher alive across a cache-file swap", async () => {
    const first = cp();
    const second = cp();
    const cache = makeCache(first);
    {
      const s = await cache.open();
      await s.write();
    }

    cache.watch({ debounceMs: 10 });
    const watcher = cache.watcher;
    expect(watcher).not.toBeNull();

    cache.cachePath = second;
    // Same watcher instance, still running — no teardown/re-baseline needed.
    expect(cache.watcher).toBe(watcher);
    expect(watcher?.closed).toBe(false);

    cache.closeWatcher();
  });
});
