import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { WatchBatch } from "fast-fs-hash";
import { getWatchEventsSince, writeWatchSnapshot } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmpRoot } from "../_tmp-root";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "watch-snap");
let seq = 0;

beforeEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

function freshDir(): string {
  const d = join(TMP_DIR, `d${seq++}`);
  mkdirSync(d, { recursive: true });
  return d;
}

function toPosix(p: string): string {
  return process.platform === "win32" ? p.replaceAll("\\", "/") : p;
}

function has(batch: WatchBatch, path: string, type: string): boolean {
  const want = toPosix(path);
  return batch.events.some((e) => e.path === want && e.type === type);
}

describe("writeWatchSnapshot / getWatchEventsSince", () => {
  it("returns the snapshot path from writeWatchSnapshot", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "a.txt"), "a");
    const snap = join(TMP_DIR, "s0.snap");
    const returned = await writeWatchSnapshot(dir, snap);
    expect(returned).toBe(resolve(snap));
  });

  it("reports no changes immediately after a snapshot", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "a.txt"), "a");
    writeFileSync(join(dir, "b.txt"), "b");
    const snap = join(TMP_DIR, "s1.snap");
    await writeWatchSnapshot(dir, snap);

    const batch = await getWatchEventsSince(dir, snap);
    expect(batch.events.length).toBe(0);
    expect(batch.overflow).toBe(false);
  });

  // Windows reads a symlink root's own attributes, never its target's.
  it.skipIf(process.platform === "win32")(
    "reports a write under every followed symlink path that reaches it",
    async () => {
      const dir = freshDir();
      const root = join(dir, "root");
      const target = join(dir, "t");
      mkdirSync(root);
      mkdirSync(target);
      writeFileSync(join(target, "a.txt"), "1");
      symlinkSync(target, join(root, "L"));
      symlinkSync(target, join(root, "M"));
      const snap = join(TMP_DIR, "s-alias.snap");
      await writeWatchSnapshot(root, snap, { followSymlinks: true });

      writeFileSync(join(target, "a.txt"), "22");
      const batch = await getWatchEventsSince(root, snap, { followSymlinks: true });

      expect(batch.events.map((e) => `${e.type} ${toPosix(relative(root, e.path))}`).sort()).toEqual([
        "update L/a.txt",
        "update M/a.txt",
      ]);
    }
  );

  it.skipIf(process.platform === "win32")("reports a write to the file a symlink root points at", async () => {
    const dir = freshDir();
    const target = join(dir, "target.txt");
    const link = join(dir, "link");
    writeFileSync(target, "a");
    symlinkSync(target, link);
    const snap = join(TMP_DIR, "s-link.snap");
    await writeWatchSnapshot(link, snap);

    writeFileSync(target, "a-much-longer-content");
    const batch = await getWatchEventsSince(link, snap);

    expect(batch.events.map((e) => `${e.type} ${e.path}`)).toEqual([`update ${toPosix(link)}`]);
  });

  it("detects create / update / delete since the snapshot", async () => {
    const dir = freshDir();
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    writeFileSync(a, "a");
    writeFileSync(b, "b");

    const snap = join(TMP_DIR, "s2.snap");
    await writeWatchSnapshot(dir, snap);

    writeFileSync(a, "a-much-longer-content"); // update (size differs)
    rmSync(b); // delete
    const c = join(dir, "c.txt");
    writeFileSync(c, "c"); // create

    const batch = await getWatchEventsSince(dir, snap);
    expect(has(batch, a, "update")).toBe(true);
    expect(has(batch, b, "delete")).toBe(true);
    expect(has(batch, c, "create")).toBe(true);
    expect(batch.events.length).toBe(3);
  });

  it("respects ignore globs", async () => {
    const dir = freshDir();
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    const snap = join(TMP_DIR, "s3.snap");
    await writeWatchSnapshot(dir, snap, { ignore: ["**/node_modules/**"] });

    writeFileSync(join(dir, "node_modules", "x.js"), "x");
    writeFileSync(join(dir, "kept.txt"), "kept");

    const batch = await getWatchEventsSince(dir, snap, { ignore: ["**/node_modules/**"] });
    expect(has(batch, join(dir, "kept.txt"), "create")).toBe(true);
    expect(batch.events.some((e) => e.path.includes("node_modules"))).toBe(false);
  });

  it("returns an empty batch (not the raw events) when a RegExp ignore filters everything", async () => {
    // Regression: `postProcessBatch(...) ?? native` used to fall back to the
    // UNFILTERED native batch when every event was RegExp-filtered out.
    const dir = freshDir();
    const snap = join(TMP_DIR, "s5.snap");
    await writeWatchSnapshot(dir, snap);

    writeFileSync(join(dir, "a.log"), "1");
    writeFileSync(join(dir, "b.log"), "2");

    const batch = await getWatchEventsSince(dir, snap, { ignore: [/\.log$/] });
    expect(batch.events.length).toBe(0);
    expect(batch.paths.length).toBe(0);
    expect(batch.overflow).toBe(false);
  });

  it("treats a missing snapshot as everything-created", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "only.txt"), "1");
    const batch = await getWatchEventsSince(dir, join(TMP_DIR, "does-not-exist.snap"));
    expect(has(batch, join(dir, "only.txt"), "create")).toBe(true);
  });

  it("treats a corrupt/garbage snapshot as everything-created (no crash)", async () => {
    const dir = freshDir();
    writeFileSync(join(dir, "only.txt"), "1");
    const snap = join(TMP_DIR, "corrupt.snap");
    writeFileSync(snap, Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x42, 0x42, 0x42]));
    const batch = await getWatchEventsSince(dir, snap);
    expect(has(batch, join(dir, "only.txt"), "create")).toBe(true);
  });

  // Regression: the shared no-change batch was only shallow-frozen, so a consumer
  // that push/sort'ed its `paths` corrupted every later no-change result.
  it("does not let a consumer mutate the shared no-change batch", async () => {
    const dir = freshDir();
    const snap = join(TMP_DIR, "shared.snap");
    writeFileSync(join(dir, "stable.txt"), "1");
    await writeWatchSnapshot(dir, snap);

    const first = await getWatchEventsSince(dir, snap);
    expect(first.paths).toEqual([]);
    expect(() => (first.paths as string[]).push("MUTATED")).toThrow(TypeError);
    expect(() => (first.events as unknown[]).push({})).toThrow(TypeError);

    const second = await getWatchEventsSince(dir, snap);
    expect(second.paths).toEqual([]);
    expect(second.events).toEqual([]);
  });

  it("emits absolute forward-slash paths", async () => {
    const dir = freshDir();
    const snap = join(TMP_DIR, "s4.snap");
    await writeWatchSnapshot(dir, snap);
    writeFileSync(join(dir, "p.txt"), "1");
    const batch = await getWatchEventsSince(dir, snap);
    const p = batch.events[0].path;
    expect(p.includes("\\")).toBe(false);
    expect(p.endsWith("/p.txt")).toBe(true);
  });
});
