/**
 * Files the hashing opens reach as Node's fs reaches them: one another handle holds open for writing, and one under a
 * folder path past Windows' MAX_PATH (260). POSIX opens both already; the rows pin Windows' share mode and long paths.
 */

import { closeSync, mkdirSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

import { digestBuffer, digestFile, digestFilesParallel, FileHashCache } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "file-access");
/** Three 100-character folder names: past 300 characters whatever TMP_DIR's length. */
const LONG_DIR = join(TMP_DIR, "a".repeat(100), "b".repeat(100), "c".repeat(100));

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(LONG_DIR, { recursive: true });
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

describe("file access", () => {
  it("hashes a file another handle holds open for writing", async () => {
    const path = join(TMP_DIR, "held.txt");
    writeFileSync(path, "held open");
    const fd = openSync(path, "r+");
    try {
      writeSync(fd, "HELD", 0);
      expect(await digestFile(path, true)).toEqual(digestBuffer(Buffer.from("HELD open")));
    } finally {
      closeSync(fd);
    }
  });

  it("hashes a file under a folder path past 260 characters", async () => {
    const path = join(LONG_DIR, "long.txt");
    const twin = join(TMP_DIR, "short.txt"); // the same bytes at a short path: the aggregate reads contents alone
    writeFileSync(path, "far down");
    writeFileSync(twin, "far down");
    expect({
      length: path.length > 300,
      one: await digestFile(path, true),
      parallel: await digestFilesParallel([path], 1, true),
    }).toEqual({
      length: true,
      one: digestBuffer(Buffer.from("far down")),
      parallel: await digestFilesParallel([twin], 1, true),
    });
  });

  it("hashes a relative name whose resolved path passes 260 characters", async () => {
    // A working folder Windows can enter without long paths (under 248), and a name taking the path past 260.
    const cwdDir = join(TMP_DIR, "m".repeat(Math.max(1, 200 - TMP_DIR.length - 1)));
    const name = `${"r".repeat(80)}.txt`;
    mkdirSync(cwdDir, { recursive: true });
    writeFileSync(join(cwdDir, name), "relative");
    const cwd = process.cwd();
    process.chdir(cwdDir); // forks pool: this file's process alone
    try {
      expect({
        lengths: cwdDir.length < 248 && join(cwdDir, name).length > 260,
        digest: await digestFile(name, true),
      }).toEqual({ lengths: true, digest: digestBuffer(Buffer.from("relative")) });
    } finally {
      process.chdir(cwd);
    }
  });

  it("writes, reads back and sees changes through a cache whose file and files sit past 260 characters", async () => {
    const file = join(LONG_DIR, "cached.txt");
    writeFileSync(file, "v1");
    const cache = new FileHashCache({
      cachePath: join(LONG_DIR, "nested", "cache.bin"),
      files: [file],
      rootPath: LONG_DIR,
      version: 1,
    });
    const statuses: string[] = [];
    {
      using s = await cache.open();
      statuses.push(s.status);
      await s.write();
    }
    cache.invalidateAll();
    {
      using s = await cache.open();
      statuses.push(s.status);
    }
    writeFileSync(file, "v2 changed");
    cache.invalidateAll();
    {
      using s = await cache.open();
      statuses.push(s.status);
    }
    expect(statuses).toEqual(["missing", "upToDate", "changed"]);
  });
});
