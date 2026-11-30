/**
 * `cachePath` setter + `configure({ cachePath })`: the new file is validated from scratch, a relative path resolves
 * against rootPath, and a change while a call is in flight applies to the next call.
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

  it("changes while a session is open: the session writes its own file, the next open waits for it", async () => {
    const first = cp();
    const second = cp();
    const cache = makeCache(first);
    const session = await cache.open();
    cache.cachePath = second;
    const next = cache.open();
    // While the session is live the next open holds nothing: another instance gets the new file at once.
    const other = makeCache(second);
    other.lockTimeoutMs = 0;
    const meanwhile = await other.open();
    const meanwhileStatus = meanwhile.status;
    meanwhile.close();
    expect(await session.write()).toBe(true);
    const reopened = await next;
    const seen = { status: reopened.status, needsOpen: cache.needsOpen, cachePath: cache.cachePath };
    reopened.close();
    using written = await makeCache(first).open();
    expect([meanwhileStatus, seen, written.status]).toEqual([
      "missing",
      { status: "missing", needsOpen: true, cachePath: second },
      "upToDate",
    ]);
  });

  it("the next open waits for the session on the old file within its lock timeout", async () => {
    const results: Record<string, unknown> = {};
    for (const released of [false, true]) {
      const cache = makeCache(cp());
      const session = await cache.open();
      cache.cachePath = cp();
      cache.lockTimeoutMs = released ? 2000 : 30;
      if (released) {
        setTimeout(() => session.close(), 15);
      }
      const next = await cache.open();
      results[released ? "released" : "kept"] = { next: next.status, session: session.disposed };
      next.close();
      session.close();
    }
    expect(results).toEqual({
      kept: { next: "lockFailed", session: false },
      released: { next: "missing", session: true },
    });
  });

  it("waitUnlocked() answers for the new file, not for the cache's own session on the old one", async () => {
    const cache = makeCache(cp());
    const session = await cache.open();
    const second = cp();
    cache.cachePath = second;
    const holder = await makeCache(second).lock();
    setTimeout(() => holder.close(), 15);
    const free = await cache.waitUnlocked(300);
    const sessionLive = !session.disposed;
    session.close();
    expect([free, sessionLive]).toEqual([true, true]);
  });

  it("changes while an overwrite runs: it writes the old file, and the new one starts unknown", async () => {
    const first = cp();
    const second = cp();
    const cache = makeCache(first);
    const writing = cache.overwrite();
    cache.cachePath = second;
    expect(await writing).toBe(true);
    const seen = { needsOpen: cache.needsOpen, checkCacheFile: cache.checkCacheFile() };
    using written = await makeCache(first).open();
    expect([seen, written.status]).toEqual([{ needsOpen: true, checkCacheFile: true }, "upToDate"]);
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

    void cache.closeWatcher();
  });
});
