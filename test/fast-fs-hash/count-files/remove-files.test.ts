/**
 * removeFiles / removeFilesSync — delete every direct file matching the filters
 * (no retention policy). Shares the prune pipeline, so the guarantees it must
 * keep are prune's: only direct regular files, dot-files skipped by default,
 * subdirectories never entered, sync and async agreeing on identical trees.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { escapeGlob, removeFiles, removeFilesSync } from "fast-fs-hash";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const ROOT = tmpRoot(join(__dirname, ".."), "remove-files");

let seq = 0;
function freshDir(): string {
  const dir = join(ROOT, `case-${seq++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

function file(dir: string, name: string, size = 4, mtimeSec?: number): void {
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(size, 0x61));
  if (mtimeSec !== undefined) {
    utimesSync(p, mtimeSec, mtimeSec);
  }
}

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

type Result = { scanned: number; deleted: number; deletedBytes: bigint; errors: number; kept: number };

/** Run both variants on identical twin trees, assert they agree, return the result + survivors. */
async function remove(
  build: (dir: string) => void,
  options?: Parameters<typeof removeFiles>[1],
): Promise<{ result: Result; left: string[] }> {
  const a = freshDir();
  const s = freshDir();
  build(a);
  build(s);
  const [ra, rs] = [await removeFiles(a, options), removeFilesSync(s, options)];
  expect(ra).toEqual(rs);
  const [la, ls] = [readdirSync(a).sort(), readdirSync(s).sort()];
  expect(la).toEqual(ls);
  return { result: ra, left: la };
}

describe("removeFiles", () => {
  it("deletes every match and leaves non-matches", async () => {
    const { result, left } = await remove(
      (d) => {
        file(d, "a.fsh");
        file(d, "a.mjs");
        file(d, "b.fsh");
        file(d, "keep.txt");
      },
      { match: "*.fsh" },
    );
    expect(result.deleted).toBe(2);
    expect(result.kept).toBe(0);
    expect(result.deletedBytes).toBe(8n);
    expect(left).toEqual(["a.mjs", "keep.txt"]);
  });

  it("deletes everything matching when a policy would have kept survivors", async () => {
    // The whole point vs pruneFiles: no maxCount can express "keep nothing".
    const { result, left } = await remove(
      (d) => {
        for (let i = 0; i < 12; ++i) {
          file(d, `x${i}.tmp`);
        }
      },
      { match: "*.tmp" },
    );
    expect(result.deleted).toBe(12);
    expect(result.kept).toBe(0);
    expect(left).toEqual([]);
  });

  it("matches by extension", async () => {
    const { left } = await remove(
      (d) => {
        file(d, "a.log");
        file(d, "b.log");
        file(d, "c.txt");
      },
      { extensions: "log" },
    );
    expect(left).toEqual(["c.txt"]);
  });

  it("names each file it deleted with listDeleted, stalest first", async () => {
    const dir = freshDir();
    file(dir, "new.fsh", 4, 1_000_002);
    file(dir, "old.fsh", 4, 1_000_000);
    file(dir, "keep.txt", 4, 1_000_001);

    const r = await removeFiles(dir, { match: "*.fsh", listDeleted: true });

    expect(r.deletedPaths).toEqual([join(dir, "old.fsh"), join(dir, "new.fsh")]);
  });

  it("dryRun reports without deleting", async () => {
    const { result, left } = await remove(
      (d) => {
        file(d, "a.fsh");
        file(d, "b.fsh");
      },
      { match: "*.fsh", dryRun: true },
    );
    expect(result.deleted).toBe(2);
    expect(result.errors).toBe(0);
    expect(left).toEqual(["a.fsh", "b.fsh"]);
  });

  it("skips dot-files by default and includes them with skipHidden:false", async () => {
    const build = (d: string): void => {
      file(d, ".hidden.fsh");
      file(d, "a.fsh");
    };
    expect((await remove(build, { match: "*.fsh" })).left).toEqual([".hidden.fsh"]);
    expect((await remove(build, { match: "*.fsh", skipHidden: false })).left).toEqual([]);
  });

  it("deletes pruneFiles' interval markers too with skipHidden:false", async () => {
    const build = (d: string): void => {
      file(d, ".fast-fs-hash-prune");
      file(d, ".fast-fs-hash-prune.p");
      file(d, "a.fsh");
    };
    expect((await remove(build, { skipHidden: false })).left).toEqual([]);
  });

  it("never enters subdirectories and never deletes a directory", async () => {
    const { left } = await remove(
      (d) => {
        file(d, "a.fsh");
        mkdirSync(join(d, "sub.fsh"));
        file(join(d, "sub.fsh"), "nested.fsh");
      },
      { match: "*.fsh" },
    );
    expect(left).toEqual(["sub.fsh"]);
  });

  it("never deletes a symlink", async () => {
    const { left } = await remove(
      (d) => {
        file(d, "real.fsh");
        symlinkSync(join(d, "real.fsh"), join(d, "link.fsh"));
      },
      { match: "*.fsh" },
    );
    expect(left).toEqual(["link.fsh"]);
  });

  it("caps deletions with maxDeletes, stalest first", async () => {
    // Distinct mtimes: with identical ones there is no defined order to assert.
    const build = (d: string): void => {
      for (let i = 0; i < 6; ++i) {
        file(d, `x${i}.tmp`, 4, 1_700_000_000 + i * 60);
      }
    };
    const { result, left } = await remove(build, { match: "*.tmp", maxDeletes: 2 });
    expect(result.deleted).toBe(2);
    expect(left).toEqual(["x2.tmp", "x3.tmp", "x4.tmp", "x5.tmp"]);
  });

  it("groups sidecars so an artifact is removed whole", async () => {
    const { result, left } = await remove(
      (d) => {
        file(d, "bundle.mjs");
        file(d, "bundle.mjs.map");
        file(d, "bundle.fsh");
        file(d, "other.txt");
      },
      { match: "bundle.*", group: [".mjs", ".mjs.map", ".fsh"] },
    );
    expect(result.deleted).toBe(3);
    expect(left).toEqual(["other.txt"]);
  });

  it("leaves what exclude names, even when match takes it", async () => {
    const { result, left } = await remove(
      (d) => {
        file(d, "a.tmp");
        file(d, "keep.tmp");
        file(d, "b.tmp");
      },
      { match: "*.tmp", exclude: "keep.*" },
    );
    expect([result.deleted, left]).toEqual([2, ["keep.tmp"]]);
  });

  it("removes matching subdirectories whole with unit: dir, and leaves files", async () => {
    const { result, left } = await remove(
      (d) => {
        mkdirSync(join(d, "build-1"));
        file(join(d, "build-1"), "out.js");
        mkdirSync(join(d, "build-1", "nested"));
        file(join(d, "build-1", "nested"), "deep.js");
        mkdirSync(join(d, "src"));
        file(d, "build-2");
      },
      { match: "build-*", unit: "dir" },
    );
    expect([result.deleted, left]).toEqual([1, ["build-2", "src"]]); // under unit: dir, counts are directories
  });

  it("tolerates a missing directory", async () => {
    const gone = join(ROOT, "does-not-exist");
    expect(existsSync(gone)).toBe(false);
    expect(await removeFiles(gone, { match: "*" })).toEqual(removeFilesSync(gone, { match: "*" }));
    expect((await removeFiles(gone, { match: "*" })).deleted).toBe(0);
  });

  it("clears several directories in one call", async () => {
    const a = freshDir();
    const b = freshDir();
    file(a, "x.tmp");
    file(b, "y.tmp");
    file(b, "keep.txt");
    const r = await removeFiles([a, b], { match: "*.tmp" });
    expect(r.deleted).toBe(2);
    expect(readdirSync(a)).toEqual([]);
    expect(readdirSync(b)).toEqual(["keep.txt"]);
  });
});

describe("escapeGlob", () => {
  it("escapes the metacharacters wildmatch acts on", () => {
    expect(escapeGlob("a*b")).toBe("a\\*b");
    expect(escapeGlob("a?b")).toBe("a\\?b");
    expect(escapeGlob("a[b")).toBe("a\\[b");
    expect(escapeGlob("a\\b")).toBe("a\\\\b");
  });

  it("leaves ordinary text untouched", () => {
    expect(escapeGlob("vendor-lib-community")).toBe("vendor-lib-community");
    expect(escapeGlob("")).toBe("");
  });

  it("makes an interpolated name match itself and nothing else", async () => {
    const { left } = await remove(
      (d) => {
        file(d, "a[1].fsh"); // the literal name we mean
        file(d, "a1.fsh"); // what an unescaped `a[1]` character class would match
        file(d, "other.fsh");
      },
      { match: `${escapeGlob("a[1]")}.*` },
    );
    expect(left).toEqual(["a1.fsh", "other.fsh"]);
  });
});
