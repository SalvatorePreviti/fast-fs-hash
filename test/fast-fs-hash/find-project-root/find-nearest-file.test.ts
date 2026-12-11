/**
 * findNearestFile / findNearestFileSync — walk up the parent chain and return
 * the first of the requested names, optionally reading it in the same pass.
 * Sync and async share the core walker, so every case asserts they agree.
 */

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findNearestFile, findNearestFileSync } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

// realpath'd as the OS resolves it: the walker canonicalizes, so `/var/…` comes back as `/private/var/…` on macOS,
// and a short name (`RUNNER~1`) in its long form on Windows, which the JS realpathSync keeps.
const ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), "ffh-nearest-file-")));

/** `<ROOT>/a/b/c`, with markers seeded at several levels. */
const A = join(ROOT, "a");
const B = join(A, "b");
const C = join(B, "c");
mkdirSync(C, { recursive: true });
writeFileSync(join(ROOT, "package.json"), '{"name":"root"}');
writeFileSync(join(A, "package.json"), '{"name":"a"}');
writeFileSync(join(A, "tsconfig.json"), "{}");
writeFileSync(join(B, ".marker"), "hello");

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

type Opts = Parameters<typeof findNearestFile>[2];

/** Run both variants, assert they agree, return the result. */
async function find(start: string, names: string | readonly string[], options?: Opts) {
  const [a, s] = [await findNearestFile(start, names, options), findNearestFileSync(start, names, options)];
  expect(a).toEqual(s);
  return a;
}

describe("findNearestFile", () => {
  it("finds the nearest match walking up", async () => {
    expect((await find(C, "package.json")).path).toBe(join(A, "package.json"));
    expect((await find(B, "package.json")).path).toBe(join(A, "package.json"));
    expect((await find(A, "package.json")).path).toBe(join(A, "package.json"));
  });

  it("starts from a file's directory", async () => {
    expect((await find(join(C, "some-file.ts"), "package.json")).path).toBe(join(A, "package.json"));
  });

  it("returns path:null when nothing matches, without throwing", async () => {
    const r = await find(C, "definitely-not-here.json", { stopPath: ROOT });
    expect(r.path).toBeNull();
    expect(r.content).toBeNull();
  });

  it("stops at stopPath without probing it", async () => {
    // <ROOT>/package.json exists but the walk must not reach it.
    expect((await find(C, "package.json", { stopPath: A })).path).toBeNull();
  });

  it("keeps distinct stopPaths apart (boundary resolutions are memoized natively)", async () => {
    const elsewhere = join(ROOT, "unrelated", "deep");
    mkdirSync(elsewhere, { recursive: true });
    // More distinct boundaries than the native cache holds, interleaved twice so
    // a stale or mis-keyed entry would leak one walk's boundary into another.
    const expectations: [string, string | null][] = [
      [ROOT, join(A, "package.json")], // above A — walk reaches it
      [A, null], // stops before probing A
      [B, null],
      [C, null],
      [join(ROOT, "unrelated"), join(A, "package.json")], // not on the chain
      [elsewhere, join(A, "package.json")],
    ];
    for (let pass = 0; pass < 2; pass++) {
      for (const [stopPath, expected] of expectations) {
        expect([stopPath, (await find(C, "package.json", { stopPath })).path]).toEqual([stopPath, expected]);
      }
    }
  });

  it("picks up a stopPath that only starts existing after an earlier miss", async () => {
    // A missing boundary resolves to its longest existing ancestor (ROOT), which
    // is above A — so the walk still finds it. Caching that would be wrong.
    const stopPath = join(ROOT, "late-boundary");
    expect((await find(C, "package.json", { stopPath })).path).toBe(join(A, "package.json"));
    symlinkSync(B, stopPath);
    expect((await find(C, "package.json", { stopPath })).path).toBeNull();
  });

  it("probes names in order within a directory, nearest directory still wins", async () => {
    // `tsconfig.json` only exists at A; `package.json` exists at A and ROOT.
    expect((await find(C, ["tsconfig.json", "package.json"])).path).toBe(join(A, "tsconfig.json"));
    expect((await find(C, ["package.json", "tsconfig.json"])).path).toBe(join(A, "package.json"));
    // A nearer directory beats name priority: `.marker` is at B, below A.
    expect((await find(C, ["tsconfig.json", ".marker"])).path).toBe(join(B, ".marker"));
  });

  it("accepts a single name or an array", async () => {
    expect((await find(C, "package.json")).path).toBe((await find(C, ["package.json"])).path);
  });

  it("reads the match only when asked", async () => {
    expect((await find(C, "package.json")).content).toBeNull();
    const r = await find(C, "package.json", { read: true });
    expect(r.path).toBe(join(A, "package.json"));
    expect(r.content?.toString("utf8")).toBe('{"name":"a"}');
    expect(JSON.parse(r.content?.toString("utf8") as string)).toEqual({ name: "a" });
  });

  it("returns an empty buffer for an empty file, not null", async () => {
    const dir = join(ROOT, "empty-case");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "empty.txt"), "");
    const r = await find(dir, "empty.txt", { read: true });
    expect(r.path).toBe(join(dir, "empty.txt"));
    expect(r.content).not.toBeNull();
    expect(r.content?.length).toBe(0);
  });

  it("reads binary content byte-exactly", async () => {
    const dir = join(ROOT, "binary-case");
    mkdirSync(dir, { recursive: true });
    const bytes = Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]);
    writeFileSync(join(dir, "blob.bin"), bytes);
    const r = await find(dir, "blob.bin", { read: true });
    expect(r.content).toEqual(bytes);
  });

  it("skips a directory with the requested name", async () => {
    // A directory must not shadow a real file further up the chain.
    const dir = join(ROOT, "dir-shadow", "inner");
    mkdirSync(join(ROOT, "dir-shadow", "package.json"), { recursive: true });
    mkdirSync(dir, { recursive: true });
    expect((await find(dir, "package.json")).path).toBe(join(ROOT, "package.json"));
  });

  it("ignores empty names", async () => {
    expect((await find(C, ["", "package.json"])).path).toBe(join(A, "package.json"));
  });

  it("throws when no usable name is given", async () => {
    await expect(findNearestFile(C, [])).rejects.toThrow(/at least one file name/);
    expect(() => findNearestFileSync(C, [])).toThrow(/at least one file name/);
    await expect(findNearestFile(C, [""])).rejects.toThrow(/at least one file name/);
  });

  it("throws on an empty start path", async () => {
    await expect(findNearestFile("", "package.json")).rejects.toThrow(/start path is empty/);
    expect(() => findNearestFileSync("", "package.json")).toThrow(/start path is empty/);
  });

  it("walks from the longest existing ancestor of a missing start path", async () => {
    expect((await find(join(C, "no", "such", "dir"), "package.json")).path).toBe(join(A, "package.json"));
  });

  it("reports a match it cannot read as path-without-content", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      return; // chmod-based denial is not meaningful for root or on Windows
    }
    const dir = join(ROOT, "unreadable-case");
    mkdirSync(dir, { recursive: true });
    const p = join(dir, "secret.txt");
    writeFileSync(p, "nope");
    chmodSync(p, 0o000);
    try {
      const r = await find(dir, "secret.txt", { read: true });
      expect(r.path).toBe(p);
      expect(r.content).toBeNull();
    } finally {
      chmodSync(p, 0o600);
    }
  });

  it("follows a symlinked file", async () => {
    const dir = join(ROOT, "symlink-case");
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(A, "package.json"), join(dir, "linked.json"));
    const r = await find(dir, "linked.json", { read: true });
    expect(r.path).toBe(join(dir, "linked.json"));
    expect(r.content?.toString("utf8")).toBe('{"name":"a"}');
  });

  it("skips a dangling link with the requested name, as a missing file", async () => {
    const dir = join(ROOT, "dangling-case");
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(dir, "gone.json"), join(dir, "package.json"));
    const r = await find(dir, "package.json", { read: true });
    expect({ path: r.path, content: r.content?.toString("utf8") }).toEqual({
      path: join(ROOT, "package.json"),
      content: '{"name":"root"}',
    });
  });

  it("finds and reads a file under a folder with a non-ASCII name", async () => {
    const dir = join(ROOT, "José", "sub");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(ROOT, "José", "marker.json"), "é");
    const r = await find(dir, "marker.json", { read: true });
    const fromMissing = await find(join(dir, "missing", "deeper"), "marker.json");
    expect({ path: r.path, content: r.content?.toString("utf8"), fromMissing: fromMissing.path }).toEqual({
      path: join(ROOT, "José", "marker.json"),
      content: "é",
      fromMissing: join(ROOT, "José", "marker.json"),
    });
  });

  it("reports a match under a symlinked start folder by the folder the link points at", async () => {
    const link = join(ROOT, "link-to-b");
    symlinkSync(B, link, "dir");
    expect((await find(join(link, "c"), ".marker")).path).toBe(join(B, ".marker"));
  });
});
