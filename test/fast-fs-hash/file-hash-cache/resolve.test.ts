/**
 * Tests: session.resolve() and session.wouldNeedWrite.
 */

import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

import { digestFile, FileHashCache, hashToHex } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const TEST_DIR = tmpRoot(import.meta.dirname, "fhc-resolve");
const FIXTURE_DIR = path.join(TEST_DIR, "fixtures");
const CACHE_DIR = path.join(TEST_DIR, "cache");

let cacheCounter = 0;
function cp(label = "test"): string {
  return path.join(CACHE_DIR, `${label}-${++cacheCounter}.cache`);
}

function fx(name: string): string {
  return path.join(FIXTURE_DIR, name);
}

/**
 * Writes `text` over `file` and sets its mtime a second past the cached one. The suite turns the racily-clean rule
 * off (vite.config.ts), so an edit that keeps the size and, on a coarse clock (NTFS's 15.6 ms), the mtime would be
 * unseen by the stat: as on a clock finer than the test, the stat tells the open the file moved, its hash what changed.
 */
function edit(file: string, text: string): void {
  const cachedAt = statSync(file).mtimeMs;
  writeFileSync(file, text);
  const later = new Date(cachedAt + 1000);
  utimesSync(file, later, later);
}

beforeAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  mkdirSync(FIXTURE_DIR, { recursive: true });
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(fx("a.txt"), "aaa\n");
  writeFileSync(fx("b.txt"), "bbb\n");
  writeFileSync(fx("c.txt"), "ccc\n");
});

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("session.resolve()", () => {
  it("resolves all entries and returns FileHashCacheEntries", async () => {
    const files = [fx("a.txt"), fx("b.txt"), fx("c.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    using session = await cache.open();
    expect(session.status).toBe("missing");

    const entries = await session.resolve();
    expect(entries.length).toBe(3);

    const entry = entries.get(0);
    expect(entry).toBeDefined();
    expect(entry?.size).toBeGreaterThan(0);
    expect(entry?.mtimeMs).toBeGreaterThan(0);
    expect(entry?.contentHashHex).toMatch(/^[0-9a-f]{32}$/);
    expect(entry?.path).toContain("a.txt");
  });

  it("decodes entries past an uncompressed payload section", async () => {
    // Indexing entries from HEADER_SIZE read the payload bytes instead, yielding
    // garbage sizes and a "content hash" made of payload filler.
    const files = [fx("a.txt"), fx("b.txt")];
    const path0 = cp("payload-offset");
    const payload = Buffer.alloc(64, 7);

    {
      const cache = new FileHashCache({ cachePath: path0, files, rootPath: FIXTURE_DIR });
      using s = await cache.open();
      await s.write({ uncompressedPayloads: [payload] });
    }

    const cache = new FileHashCache({ cachePath: path0, files, rootPath: FIXTURE_DIR });
    using session = await cache.open();
    expect(session.uncompressedPayloads[0]).toEqual(payload);

    const entries = await session.resolve();
    expect(entries.length).toBe(2);
    for (const e of entries) {
      expect(e.size).toBe(4); // "aaa\n" / "bbb\n"
      expect(e.contentHashHex).toMatch(/^[0-9a-f]{32}$/);
      expect(e.contentHashHex).not.toBe("07".repeat(16)); // the payload filler
    }
    // The two files differ, so their hashes must too.
    expect(entries.get(0)?.contentHashHex).not.toBe(entries.get(1)?.contentHashHex);
  });

  it("gives each file's content hash as digestFile does (the xxh128sum byte order)", async () => {
    const files = [fx("a.txt"), fx("b.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });
    using session = await cache.open();
    const entries = await session.resolve();
    const fromCache = [entries.get(0)?.contentHashHex, entries.get(1)?.contentHashHex];
    expect(fromCache).toEqual([hashToHex(await digestFile(files[0])), hashToHex(await digestFile(files[1]))]);
  });

  it("hashes the file the open stopped at, emptied, and re-checks the ones after it: edited or deleted", async () => {
    const [emptied, edited, deleted] = ["1-emptied", "2-edited", "3-deleted"].map((n) => fx(`unreached/${n}.txt`));
    mkdirSync(fx("unreached"), { recursive: true });
    for (const f of [emptied, edited, deleted]) {
      writeFileSync(f, `${f} as cached\n`);
    }
    const cache = new FileHashCache({ cachePath: cp(), files: [emptied, edited, deleted], rootPath: FIXTURE_DIR });
    await (await cache.open()).write();
    writeFileSync(emptied, ""); // the change the open stops at: its size alone says so, its hash is left to resolve()
    edit(edited, `${edited} as edited\n`); // the size it was cached at
    rmSync(deleted);

    using session = await cache.open();
    expect(session.status).toBe("changed");
    const entries = await session.resolve();
    const seen = [emptied, edited, deleted].map((f) => [entries.find(f)?.changed, entries.find(f)?.contentHashHex]);
    expect(seen).toEqual([
      [true, hashToHex(await digestFile(emptied))],
      [true, hashToHex(await digestFile(edited))],
      [true, "0".repeat(32)],
    ]);
  });

  it.each([2, 24])(
    "a deleted file the open reaches reads changed with an all-zero hash, and its return empty reads changed (%i files)",
    async (count) => {
      mkdirSync(fx(`deleted-${count}`), { recursive: true });
      const files = Array.from({ length: count }, (_, i) => fx(`deleted-${count}/${String(i).padStart(2, "0")}.txt`));
      for (const f of files) {
        writeFileSync(f, `${f}\n`);
      }
      const gone = files[0] as string; // first in order: the open reaches it, whichever path stats it
      const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });
      await (await cache.open()).write();
      rmSync(gone);
      {
        using session = await cache.open();
        const entry = (await session.resolve()).find(gone);
        expect([session.status, entry?.changed, entry?.contentHashHex]).toEqual(["changed", true, "0".repeat(32)]);
        expect(await session.write()).toBe(true);
      }
      writeFileSync(gone, "");
      using next = await cache.open();
      expect(next.status).toBe("changed");
    },
  );

  it.each(["text\n", ""])("a file touched but not edited reads unchanged in resolve()'s entries (%j)", async (text) => {
    const file = fx(`touched-${text.length}.txt`);
    writeFileSync(file, text);
    const cache = new FileHashCache({ cachePath: cp(), files: [file], rootPath: FIXTURE_DIR });
    await (await cache.open()).write();
    const later = new Date(Date.now() + 60_000);
    utimesSync(file, later, later);
    using session = await cache.open();
    expect([session.status, (await session.resolve()).find(file)?.changed]).toEqual(["statsDirty", false]);
  });

  it("an edit at the same size reads changed in resolve()'s entries", async () => {
    const file = fx("same-size.txt");
    writeFileSync(file, "aaa\n");
    const cache = new FileHashCache({ cachePath: cp(), files: [file], rootPath: FIXTURE_DIR });
    await (await cache.open()).write();
    edit(file, "bbb\n");
    using session = await cache.open();
    expect([session.status, (await session.resolve()).find(file)?.changed]).toEqual(["changed", true]);
  });

  it("entries are iterable", async () => {
    const files = [fx("a.txt"), fx("b.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    using session = await cache.open();
    const entries = await session.resolve();

    const paths: string[] = [];
    for (const entry of entries) {
      paths.push(entry.path);
      expect(entry.contentHashHex).toMatch(/^[0-9a-f]{32}$/);
    }
    expect(paths).toHaveLength(2);
  });

  it("returns cached result on second call", async () => {
    const files = [fx("a.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    using session = await cache.open();
    const e1 = await session.resolve();
    const e2 = await session.resolve();
    expect(e1).toBe(e2);
  });

  it("resolve then write succeeds", async () => {
    const files = [fx("a.txt"), fx("b.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    using session = await cache.open();
    expect(session.status).toBe("missing");

    const entries = await session.resolve();
    expect(entries.length).toBe(2);

    const ok = await session.write();
    expect(ok).toBe(true);

    {
      cache.invalidateAll();
      using s2 = await cache.open();
      expect(s2.status).toBe("upToDate");
    }
  });

  it.each([
    "a new cache",
    "a cache whose file list grew",
    "a cache whose file list grew before the write",
    "a cache whose file changed size before the open",
  ])(
    "write() after resolve() stores what resolve() returned, so a file edited between them reads changed (%s)",
    async (kind) => {
      const edited = fx("edited-between.txt");
      writeFileSync(edited, "as resolved\n");
      const cache = new FileHashCache({ cachePath: cp(), files: [edited], rootPath: FIXTURE_DIR });
      if (kind === "a cache whose file list grew") {
        await (await cache.open()).write();
        cache.files = [edited, fx("a.txt")];
      } else if (kind === "a cache whose file changed size before the open") {
        await (await cache.open()).write();
        writeFileSync(edited, "as resolved, at another size\n");
      }
      {
        using session = await cache.open();
        await session.resolve();
        edit(edited, `${"x".repeat(statSync(edited).size - 1)}\n`); // the same size: only the hash tells
        if (kind === "a cache whose file list grew before the write") {
          cache.files = [edited, fx("a.txt")]; // the write stores the cache's list as it is then
        }
        expect(await session.write()).toBe(true);
      }
      cache.invalidateAll();
      using next = await cache.open();
      expect(next.status).toBe("changed");
    },
  );

  it("a write without resolve() stores the new hash of a file whose size changed, the list grown before it too", async () => {
    const resized = fx("resized.txt");
    writeFileSync(resized, "v1\n");
    const cache = new FileHashCache({ cachePath: cp(), files: [resized], rootPath: FIXTURE_DIR });
    await (await cache.open()).write();
    writeFileSync(resized, "v2, at another size\n");
    {
      using session = await cache.open();
      expect(session.status).toBe("changed");
      cache.files = [resized, fx("a.txt")];
      expect(await session.write()).toBe(true);
    }
    using next = await cache.open();
    expect((await next.resolve()).find(resized)?.contentHashHex).toBe(hashToHex(await digestFile(resized)));
  });

  it("throws after close", async () => {
    const files = [fx("a.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    const session = await cache.open();
    session.close();

    await expect(session.resolve()).rejects.toThrow("already closed");
  });

  it("throws after write", async () => {
    const files = [fx("a.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    const session = await cache.open();
    await session.write();

    await expect(session.resolve()).rejects.toThrow("already closed");
  });

  it("find by path works", async () => {
    const files = [fx("a.txt"), fx("b.txt"), fx("c.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    using session = await cache.open();
    const entries = await session.resolve();

    const bEntry = entries.find(session.files[1]);
    expect(bEntry).toBeDefined();
    expect(bEntry?.path).toContain("b.txt");
    expect(bEntry?.index).toBe(1);

    expect(entries.find("/nonexistent")).toBeUndefined();
  });

  it("different files produce different hashes", async () => {
    const files = [fx("a.txt"), fx("b.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    using session = await cache.open();
    const entries = await session.resolve();

    expect(entries.get(0)?.contentHashHex).not.toBe(entries.get(1)?.contentHashHex);
  });

  it("changed flag is true for new files", async () => {
    const files = [fx("a.txt"), fx("b.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    using session = await cache.open();
    expect(session.status).toBe("missing");

    const entries = await session.resolve();
    // All files are new (no prior cache) → all changed
    for (const entry of entries) {
      expect(entry.changed).toBe(true);
    }
  });

  it("changed flag is false for unchanged files after write", async () => {
    const files = [fx("a.txt"), fx("b.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    // Seed the cache
    {
      using s = await cache.open();
      await s.write();
    }

    // Re-open: nothing changed
    cache.invalidateAll();
    using session = await cache.open();
    expect(session.status).toBe("upToDate");

    const entries = await session.resolve();
    for (const entry of entries) {
      expect(entry.changed).toBe(false);
    }
  });

  it("changed flag reflects file content changes", async () => {
    const files = [fx("a.txt"), fx("b.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    // Seed
    {
      using s = await cache.open();
      await s.write();
    }

    // Modify one file
    writeFileSync(fx("a.txt"), "aaa modified for changed test\n");

    cache.invalidateAll();
    using session = await cache.open();
    expect(session.status).toBe("changed");

    const entries = await session.resolve();
    // Find a.txt and b.txt
    const aEntry = entries.find(session.files.find((f) => f.includes("a.txt")) ?? "");
    const bEntry = entries.find(session.files.find((f) => f.includes("b.txt")) ?? "");

    expect(aEntry?.changed).toBe(true);
    expect(bEntry?.changed).toBe(false);

    // Restore
    writeFileSync(fx("a.txt"), "aaa\n");
  });

  it("out-of-range index returns undefined", async () => {
    const files = [fx("a.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    using session = await cache.open();
    const entries = await session.resolve();

    expect(entries.get(-1)).toBeUndefined();
    expect(entries.get(1)).toBeUndefined();
    expect(entries.get(0.5)).toBeUndefined();
  });

  it("entry fields are eagerly populated", async () => {
    const files = [fx("a.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    using session = await cache.open();
    const entries = await session.resolve();
    const entry = entries.get(0);
    expect(entry).toBeDefined();

    // All fields are direct properties, not getters
    expect(typeof entry?.size).toBe("number");
    expect(typeof entry?.mtimeMs).toBe("number");
    expect(typeof entry?.contentHashHex).toBe("string");
    expect(typeof entry?.path).toBe("string");
    expect(typeof entry?.index).toBe("number");
  });
});

describe("a file list that differs from the one on disk", () => {
  const seed = async (cachePath: string, names: readonly string[]): Promise<void> => {
    const cache = new FileHashCache({ cachePath, files: names.map(fx), rootPath: FIXTURE_DIR });
    using s = await cache.open();
    await s.write({
      payloadValue0: 7,
      compressedPayloads: [Buffer.from("pay")],
      uncompressedPayloads: [Buffer.from("raw")],
    });
  };
  const rows = async (names: readonly string[], cachePath: string) => {
    const cache = new FileHashCache({ cachePath, files: names.map(fx), rootPath: FIXTURE_DIR });
    using s = await cache.open();
    const entries = await s.resolve();
    return {
      payloadValue0: s.payloadValue0,
      payloads: s.compressedPayloads.map(String),
      entries: await Promise.all(
        [...entries].map(async (e) => ({
          name: path.basename(e.path),
          changed: e.changed,
          size: e.size,
          hashMatchesFile: e.contentHashHex === (await freshHash(e.path)),
        })),
      ),
    };
  };
  /** The file's hash as a cache with no earlier state computes it. */
  const freshHash = async (file: string): Promise<string> => {
    const cache = new FileHashCache({ cachePath: cp("fresh"), files: [file], rootPath: FIXTURE_DIR });
    using s = await cache.open();
    return (await s.resolve()).get(0)?.contentHashHex ?? "";
  };
  const entry = (name: string, changed: boolean, size: number) => ({ name, changed, size, hashMatchesFile: true });
  const cacheOfA = (cachePath: string): FileHashCache =>
    new FileHashCache({ cachePath, files: [fx("list-a.txt")], rootPath: FIXTURE_DIR });

  beforeAll(() => {
    writeFileSync(fx("list-a.txt"), "a\n");
    writeFileSync(fx("list-b.txt"), "bb\n");
    writeFileSync(fx("list-c.txt"), "ccc\n");
  });

  it("describes each file with its own data, and keeps the disk's payloads, at the same count", async () => {
    const cachePath = cp();
    await seed(cachePath, ["list-a.txt", "list-b.txt"]);
    expect(await rows(["list-a.txt", "list-c.txt"], cachePath)).toEqual({
      payloadValue0: 7,
      payloads: ["pay"],
      entries: [entry("list-a.txt", false, 2), entry("list-c.txt", true, 4)],
    });
  });

  it("describes each file with its own data, and keeps the disk's payloads, at another count", async () => {
    const cachePath = cp();
    await seed(cachePath, ["list-a.txt", "list-b.txt"]);
    expect(await rows(["list-a.txt", "list-b.txt", "list-c.txt"], cachePath)).toEqual({
      payloadValue0: 7,
      payloads: ["pay"],
      entries: [entry("list-a.txt", false, 2), entry("list-b.txt", false, 3), entry("list-c.txt", true, 4)],
    });
  });

  it("writes the disk's payloads back when the write names none", async () => {
    const cachePath = cp();
    await seed(cachePath, ["list-a.txt", "list-b.txt"]);
    const files = ["list-a.txt", "list-b.txt", "list-c.txt"].map(fx);
    {
      const cache = new FileHashCache({ cachePath, files, rootPath: FIXTURE_DIR });
      using s = await cache.open();
      expect(await s.write()).toBe(true);
    }
    const reader = new FileHashCache({ cachePath, files, rootPath: FIXTURE_DIR });
    using s = await reader.open();
    expect({ status: s.status, payloadValue0: s.payloadValue0, payloads: s.compressedPayloads.map(String) }).toEqual({
      status: "upToDate",
      payloadValue0: 7,
      payloads: ["pay"],
    });
  });

  it("an explicit empty list, or one of files all outside the root, tracks no files and keeps the payloads", async () => {
    const results = [];
    for (const files of [[], [path.join(TEST_DIR, "outside.txt")]]) {
      const cachePath = cp();
      await seed(cachePath, ["list-a.txt"]);
      const cache = new FileHashCache({ cachePath, files, rootPath: FIXTURE_DIR });
      {
        using s = await cache.open();
        results.push({ status: s.status, files: s.files, fileCount: s.fileCount, payloadValue0: s.payloadValue0 });
        expect(await s.write()).toBe(true);
      }
      const reader = new FileHashCache({ cachePath, rootPath: FIXTURE_DIR });
      using s = await reader.open();
      results.push({ status: s.status, files: s.files, fileCount: s.fileCount, payloadValue0: s.payloadValue0 });
      expect([s.compressedPayloads.map(String), s.uncompressedPayloads.map(String)]).toEqual([["pay"], ["raw"]]);
    }
    const opened = { status: "changed", files: [], fileCount: 0, payloadValue0: 7 };
    const reread = { status: "upToDate", files: [], fileCount: 0, payloadValue0: 7 };
    expect(results).toEqual([opened, reread, opened, reread]);
  });

  it("writes no files when the cache's files became empty after open", async () => {
    const cachePath = cp();
    await seed(cachePath, ["list-a.txt"]);
    const cache = new FileHashCache({ cachePath, files: [fx("list-a.txt")], rootPath: FIXTURE_DIR });
    {
      using s = await cache.open();
      cache.files = [];
      expect(await s.write()).toBe(true);
    }
    const reader = new FileHashCache({ cachePath, rootPath: FIXTURE_DIR });
    using s = await reader.open();
    expect({ fileCount: s.fileCount, payloads: s.compressedPayloads.map(String) }).toEqual({
      fileCount: 0,
      payloads: ["pay"],
    });
  });

  it("a files change while the open is in flight leaves the session describing the files it opened", async () => {
    const results = [];
    for (const reuse of [false, true]) {
      const cachePath = cp();
      await seed(cachePath, ["list-a.txt", "list-b.txt"]);
      const files = reuse ? null : ["list-a.txt", "list-b.txt"].map(fx);
      const cache = new FileHashCache({ cachePath, files, rootPath: FIXTURE_DIR });
      const opening = cache.open();
      cache.files = ["list-a.txt", "list-c.txt", "list-b.txt"].map(fx);
      using s = await opening;
      const entries = await s.resolve();
      results.push({
        files: s.files.map((f) => path.basename(f)),
        fileCount: s.fileCount,
        entries: [...entries].map((e) => path.basename(e.path)),
        cacheFiles: cache.files?.map((f) => path.basename(f)),
      });
    }
    const opened = {
      files: ["list-a.txt", "list-b.txt"],
      fileCount: 2,
      entries: ["list-a.txt", "list-b.txt"],
      cacheFiles: ["list-a.txt", "list-b.txt", "list-c.txt"],
    };
    expect(results).toEqual([opened, opened]);
  });

  it("a root or version change while the open is in flight applies to the next open, not this one", async () => {
    const cachePath = cp();
    await seed(cachePath, ["list-a.txt"]);
    const rooted = cacheOfA(cachePath);
    const opening = rooted.open();
    rooted.rootPath = TEST_DIR;
    {
      using s = await opening;
      expect({ status: s.status, files: s.files }).toEqual({ status: "upToDate", files: [fx("list-a.txt")] });
    }
    const versioned = cacheOfA(cachePath);
    const reopening = versioned.open();
    versioned.version = 2;
    {
      using s = await reopening;
      expect({ status: s.status, version: s.version, needsOpen: versioned.needsOpen }).toEqual({
        status: "upToDate",
        version: 0,
        needsOpen: true,
      });
    }
    const fingerprinted = cacheOfA(cachePath);
    const fingerprinting = fingerprinted.open();
    fingerprinted.fingerprint = new Uint8Array(16).fill(1);
    using s = await fingerprinting;
    expect({ status: s.status, needsOpen: fingerprinted.needsOpen }).toEqual({ status: "upToDate", needsOpen: true });
  });

  it("files set to null while an open with its own list is in flight leave the cache taking the disk's", async () => {
    const cachePath = cp();
    await seed(cachePath, ["list-a.txt", "list-b.txt"]);
    const cache = new FileHashCache({ cachePath, files: [fx("list-a.txt")], rootPath: FIXTURE_DIR });
    const opening = cache.open();
    cache.files = null;
    {
      using s = await opening;
      expect(s.files).toEqual([fx("list-a.txt")]);
    }
    expect(cache.files).toBeNull();
    using s = await cache.open();
    expect(s.files.map((f) => path.basename(f))).toEqual(["list-a.txt", "list-b.txt"]);
  });

  it("writes the session's files when the cache's files were set to null after open", async () => {
    const cachePath = cp();
    await seed(cachePath, ["list-a.txt", "list-b.txt"]);
    const cache = new FileHashCache({ cachePath, files: ["list-a.txt", "list-b.txt"].map(fx), rootPath: FIXTURE_DIR });
    {
      using s = await cache.open();
      cache.files = null;
      expect(await s.write()).toBe(true);
    }
    const reader = new FileHashCache({ cachePath, rootPath: FIXTURE_DIR });
    using s = await reader.open();
    expect(s.files.map((f) => path.basename(f))).toEqual(["list-a.txt", "list-b.txt"]);
  });

  it("resolve() after the cache's files changed describes the files the session opened", async () => {
    const cachePath = cp();
    await seed(cachePath, ["list-a.txt"]);
    const cache = new FileHashCache({ cachePath, files: [fx("list-a.txt")], rootPath: FIXTURE_DIR });
    using s = await cache.open();
    cache.files = ["list-a.txt", "list-b.txt", "list-c.txt"].map(fx);
    const entries = await s.resolve();
    expect({
      files: s.files.map((f) => path.basename(f)),
      fileCount: s.fileCount,
      entries: [...entries].map((e) => [path.basename(e.path), e.changed, e.size]),
    }).toEqual({ files: ["list-a.txt"], fileCount: 1, entries: [["list-a.txt", false, 2]] });
  });
});

describe("session.wouldNeedWrite", () => {
  it("returns true when status is missing", async () => {
    const files = [fx("a.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    using session = await cache.open();
    expect(session.status).toBe("missing");
    expect(session.wouldNeedWrite).toBe(true);
  });

  it("returns false when status is upToDate and no options", async () => {
    const files = [fx("a.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    {
      using s = await cache.open();
      await s.write();
    }

    cache.invalidateAll();
    using session = await cache.open();
    expect(session.status).toBe("upToDate");
    expect(session.wouldNeedWrite).toBe(false);
  });

  it("returns true when status is upToDate but version changes", async () => {
    const files = [fx("a.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR, version: 1 });

    {
      using s = await cache.open();
      await s.write();
    }

    cache.invalidateAll();
    using session = await cache.open();
    cache.configure({ version: 2 });
    expect(session.wouldNeedWrite).toBe(true);
    cache.configure({ version: 1 });
    expect(session.wouldNeedWrite).toBe(false);
  });

  it("returns false when same files, true when different files", async () => {
    const files = [fx("a.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    {
      using s = await cache.open();
      await s.write();
    }

    cache.invalidateAll();
    using session = await cache.open();
    // Same files as written — should not need write
    expect(session.wouldNeedWrite).toBe(false);
    // Change to different files — should need write
    cache.configure({ files: [fx("a.txt"), fx("b.txt")] });
    expect(session.wouldNeedWrite).toBe(true);
    cache.configure({ files: [fx("b.txt")] });
    expect(session.wouldNeedWrite).toBe(true);
  });

  it("returns true when status is changed", async () => {
    const files = [fx("a.txt")];
    const cache = new FileHashCache({ cachePath: cp(), files, rootPath: FIXTURE_DIR });

    {
      using s = await cache.open();
      await s.write();
    }

    writeFileSync(fx("a.txt"), "modified\n");
    cache.invalidateAll();
    using session = await cache.open();
    expect(session.status).toBe("changed");
    expect(session.wouldNeedWrite).toBe(true);

    writeFileSync(fx("a.txt"), "aaa\n");
  });
});
