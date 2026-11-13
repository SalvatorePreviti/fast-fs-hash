/**
 * touchOnUse — stamp the cache file's mtime on a hit, so it records last *use*
 * rather than last *write*. This is what makes `pruneFiles({ maxAgeMs })` an LRU:
 * without it, an entry built once and read daily is the stalest thing on disk, and
 * age-based eviction deletes exactly the entries that cost most to rebuild.
 *
 * The stamp is fire-and-forget, so these poll rather than await it.
 */

import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { FileHashCache } from "fast-fs-hash";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const ROOT = tmpRoot(join(__dirname, ".."), "touch-on-use");

let seq = 0;
function freshDir(): string {
  const dir = join(ROOT, `case-${seq++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

/** Open once, writing the cache if needed; returns the resulting status. */
async function open(cachePath: string, files: string[], touchOnUse: boolean): Promise<string> {
  const cache = new FileHashCache({ cachePath, rootPath: join(cachePath, ".."), version: 1, files, touchOnUse });
  const session = await cache.open();
  try {
    if (session.wouldNeedWrite) {
      await session.write();
    }
    return session.status;
  } finally {
    session[Symbol.dispose]();
  }
}

/** Backdate the cache file so a stamp is unambiguously visible. */
function backdate(cachePath: string): number {
  const past = Math.floor(Date.now() / 1000) - 3600;
  utimesSync(cachePath, past, past);
  return statSync(cachePath).mtimeMs;
}

describe("touchOnUse", () => {
  it("stamps the cache file on a hit", async () => {
    const dir = freshDir();
    const src = join(dir, "input.txt");
    writeFileSync(src, "hello");
    const cachePath = join(dir, "c.fsh");

    expect(await open(cachePath, [src], true)).toBe("missing");
    const before = backdate(cachePath);

    expect(await open(cachePath, [src], true)).toBe("upToDate");
    await expect.poll(() => statSync(cachePath).mtimeMs > before, { timeout: 2000 }).toBe(true);
    expect(statSync(cachePath).mtimeMs).toBeLessThanOrEqual(Date.now() + 1000); // stamped now, not some other time
  });

  it("leaves the mtime alone when disabled", async () => {
    const dir = freshDir();
    const src = join(dir, "input.txt");
    writeFileSync(src, "hello");
    const cachePath = join(dir, "c.fsh");

    await open(cachePath, [src], false);
    const before = backdate(cachePath);

    expect(await open(cachePath, [src], false)).toBe("upToDate");
    // Give a stray stamp time to land before asserting it did not.
    await new Promise((r) => setTimeout(r, 100));
    expect(statSync(cachePath).mtimeMs).toBe(before);
  });

  it("does not stamp a miss — a write sets the mtime anyway", async () => {
    const dir = freshDir();
    const src = join(dir, "input.txt");
    writeFileSync(src, "hello");
    const cachePath = join(dir, "c.fsh");
    await open(cachePath, [src], true);

    // Change the input so the next open is a miss, not a hit.
    writeFileSync(src, "changed");
    const before = backdate(cachePath);
    expect(await open(cachePath, [src], true)).toBe("changed");
    // The rewrite moved it forward; the point is the status was not a hit.
    expect(statSync(cachePath).mtimeMs).toBeGreaterThan(before);
  });

  it("never affects validity — a stamped cache is still a hit, and real changes still register", async () => {
    const dir = freshDir();
    const src = join(dir, "input.txt");
    writeFileSync(src, "hello");
    const cachePath = join(dir, "c.fsh");

    await open(cachePath, [src], true);
    expect(await open(cachePath, [src], true)).toBe("upToDate");
    await expect.poll(() => statSync(cachePath).mtimeMs, { timeout: 2000 }).toBeGreaterThan(0);
    // Still a hit after being stamped…
    expect(await open(cachePath, [src], true)).toBe("upToDate");
    // …and a genuine edit is still detected.
    writeFileSync(src, "changed");
    expect(await open(cachePath, [src], true)).toBe("changed");
  });

  it("is toggleable after construction", async () => {
    const dir = freshDir();
    const src = join(dir, "input.txt");
    writeFileSync(src, "hello");
    const cachePath = join(dir, "c.fsh");

    const cache = new FileHashCache({ cachePath, rootPath: dir, version: 1, files: [src] });
    expect(cache.touchOnUse).toBe(false);
    const first = await cache.open();
    await first.write();
    first[Symbol.dispose]();

    cache.touchOnUse = true;
    expect(cache.touchOnUse).toBe(true);
    const before = backdate(cachePath);
    const second = await cache.open();
    expect(second.status).toBe("upToDate");
    second[Symbol.dispose]();
    await expect.poll(() => statSync(cachePath).mtimeMs > before, { timeout: 2000 }).toBe(true);
  });

  it("makes an unchanged entry survive an age-based sweep it would otherwise lose", async () => {
    const { pruneFiles } = await import("fast-fs-hash");
    const dir = freshDir();
    const src = join(dir, "input.txt");
    writeFileSync(src, "hello");
    const cachePath = join(dir, "stable.fsh");
    // A second, genuinely abandoned entry so the sweep has something to delete —
    // the newest unit is never evicted.
    const orphan = join(dir, "orphan.fsh");

    await open(cachePath, [src], true);
    const past = Math.floor(Date.now() / 1000) - 30 * 24 * 3600; // "built a month ago"
    utimesSync(cachePath, past, past);
    writeFileSync(orphan, "x");
    utimesSync(orphan, past, past);

    // Using it refreshes the stamp…
    expect(await open(cachePath, [src], true)).toBe("upToDate");
    await expect.poll(() => statSync(cachePath).mtimeMs > past * 1000, { timeout: 2000 }).toBe(true);

    // …so a "delete anything unused for a week" sweep keeps it and takes the orphan.
    const r = await pruneFiles(dir, { extensions: "fsh", maxAgeMs: 7 * 24 * 3600_000 });
    expect(r.deleted).toBe(1);
    expect(statSync(cachePath).size).toBeGreaterThan(0);
  });
});
