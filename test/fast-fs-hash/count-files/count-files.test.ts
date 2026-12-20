/**
 * countFiles / countFilesSync — directory entry counting. Default counts EVERY
 * entry (files, dirs, hidden), like readdir; `onlyFiles` / `skipHidden` narrow.
 * Covers glob/extension filters, recursion, a max early-exit, symlinks,
 * multi-dir summing, and tolerant behaviour. Sync and async must always agree.
 */

import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { countFiles, countFilesSync } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const TMP_DIR = tmpRoot("count-files");

// Fixture — direct entries of root (8): a.ts b.ts c.tsx d.js e.txt .hidden.ts sub .git
//   root/sub/       f.ts g.js  (+ deep/)
//   root/sub/deep/  h.ts
//   root/.git/      config.ts
function file(name: string): void {
  writeFileSync(join(TMP_DIR, name), "x");
}

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(join(TMP_DIR, "sub", "deep"), { recursive: true });
  mkdirSync(join(TMP_DIR, ".git"), { recursive: true });
  for (const n of ["a.ts", "b.ts", "c.tsx", "d.js", "e.txt", ".hidden.ts"]) {
    file(n);
  }
  file(join("sub", "f.ts"));
  file(join("sub", "g.js"));
  file(join("sub", "deep", "h.ts"));
  file(join(".git", "config.ts"));
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

/** Assert countFiles (async) and countFilesSync agree, and return the value. */
async function count(
  dir: Parameters<typeof countFiles>[0],
  options?: Parameters<typeof countFiles>[1],
): Promise<number> {
  const [asyncN, syncN] = [await countFiles(dir, options), countFilesSync(dir, options)];
  expect(asyncN).toBe(syncN);
  return asyncN;
}

describe("countFiles", () => {
  it("counts every direct entry by default (files, dirs, hidden)", async () => {
    expect(await count(TMP_DIR)).toBe(8); // a b c d e .hidden.ts sub .git
  });

  it("matches the raw directory entry count (macOS getattrlist fast path)", async () => {
    // readdirSync lists every entry except "."/".." incl. dotfiles — the same set
    // ATTR_DIR_ENTRYCOUNT reports; cross-checks the O(1) fast path vs enumeration.
    expect(await count(TMP_DIR)).toBe(readdirSync(TMP_DIR).length);
  });

  it("onlyFiles excludes directories (and symlinks)", async () => {
    expect(await count(TMP_DIR, { onlyFiles: true })).toBe(6); // a b c d e .hidden.ts
  });

  it("skipHidden excludes dot-prefixed entries", async () => {
    expect(await count(TMP_DIR, { skipHidden: true })).toBe(6); // a b c d e sub
  });

  it("onlyFiles + skipHidden = visible regular files", async () => {
    expect(await count(TMP_DIR, { onlyFiles: true, skipHidden: true })).toBe(5); // a b c d e
  });

  it("filters by extension (case-sensitive, dot optional)", async () => {
    expect(await count(TMP_DIR, { extensions: "ts" })).toBe(3); // a.ts b.ts .hidden.ts
    expect(await count(TMP_DIR, { extensions: ".ts" })).toBe(3);
    expect(await count(TMP_DIR, { extensions: ".TS" })).toBe(0); // case-sensitive
    expect(await count(TMP_DIR, { extensions: "ts", skipHidden: true })).toBe(2); // a.ts b.ts
    expect(await count(TMP_DIR, { extensions: ["ts", "tsx"] })).toBe(4); // a b c .hidden
  });

  it("filters by a glob on the file name", async () => {
    expect(await count(TMP_DIR, { match: "*.ts" })).toBe(3); // a b .hidden
    expect(await count(TMP_DIR, { match: "*.ts", skipHidden: true })).toBe(2);
    expect(await count(TMP_DIR, { match: ["*.ts", "*.tsx"] })).toBe(4);
    expect(await count(TMP_DIR, { match: "b.*" })).toBe(1);
    // As git reads it, a ** within a name is a *: a.ts b.ts c.tsx .hidden.ts
    expect(await count(TMP_DIR, { match: "**.ts*" })).toBe(4);
    expect(await count(TMP_DIR, { match: "a**s", exclude: "x**" })).toBe(1);
    expect(await count(TMP_DIR, { match: "*.ts", exclude: "b**" })).toBe(2);
  });

  it("exclude removes entries whatever the include filters say", async () => {
    expect(await count(TMP_DIR, { match: "*.ts", exclude: "b.*" })).toBe(2); // a .hidden
    expect(await count(TMP_DIR, { extensions: "ts", exclude: ["a.ts", "b.ts"] })).toBe(1); // .hidden
    // Alone it is a plain "everything but", which no include glob can express.
    expect(await count(TMP_DIR, { exclude: "*.ts" })).toBe(5); // c d e sub .git
  });

  it("intersects glob and extension filters (both must match)", async () => {
    expect(await count(TMP_DIR, { match: "a.*", extensions: "ts" })).toBe(1);
    expect(await count(TMP_DIR, { match: "a.*", extensions: "js" })).toBe(0);
  });

  it("recurses when recursive: true", async () => {
    // every entry, all levels: root 8 + sub(f,g,deep)=3 + deep(h)=1 + .git(config)=1
    expect(await count(TMP_DIR, { recursive: true })).toBe(13);
    // visible regular files only: a b c d e + f g + h
    expect(await count(TMP_DIR, { recursive: true, onlyFiles: true, skipHidden: true })).toBe(8);
    // .ts files only, visible: a b f h
    expect(await count(TMP_DIR, { recursive: true, extensions: "ts", onlyFiles: true, skipHidden: true })).toBe(4);
  });

  it("does not descend an excluded directory", async () => {
    // Everything under sub/ goes with it, not just sub's own entry: 13 − sub − f − g − deep − h.
    expect(await count(TMP_DIR, { recursive: true, exclude: "sub" })).toBe(8);
    // The headline case, and the one where skipping the walk is also the cheaper answer.
    expect(await count(TMP_DIR, { recursive: true, onlyFiles: true, exclude: [".git", "sub"] })).toBe(6);
    // Excluding a name that only files carry leaves the tree walked in full.
    expect(await count(TMP_DIR, { recursive: true, exclude: "*.ts" })).toBe(7); // 13 − a b .hidden f h config
  });

  it("stops early at max and never exceeds it", async () => {
    expect(await count(TMP_DIR, { max: 2 })).toBe(2);
    expect(await count(TMP_DIR, { max: 3 })).toBe(3);
    expect(await count(TMP_DIR, { max: 100 })).toBe(8); // fewer than max → real count
    expect(await count(TMP_DIR, { max: 3, recursive: true })).toBe(3);
  });

  it("treats max: 0 as unlimited", async () => {
    expect(await count(TMP_DIR, { max: 0 })).toBe(8);
  });

  it("sums counts across an array of directories in one scan", async () => {
    const sub = join(TMP_DIR, "sub");
    expect(await count([TMP_DIR, sub])).toBe(11); // 8 + sub(f,g,deep)=3
    expect(await count([TMP_DIR, sub], { extensions: "ts", onlyFiles: true, skipHidden: true })).toBe(3); // a b + f
    expect(await count([sub, sub])).toBe(6); // same dir twice → counted twice
    expect(await count([])).toBe(0); // no directories
    expect(await count([TMP_DIR, join(TMP_DIR, "does-not-exist")])).toBe(8); // missing dir ignored
  });

  it("applies max as a shared budget across an array of directories", async () => {
    const sub = join(TMP_DIR, "sub");
    expect(await count([TMP_DIR, sub], { max: 10 })).toBe(10); // capped below the total of 11
  });

  it("follows a root that is a symlink to a folder", async () => {
    const link = `${TMP_DIR}-root-link`;
    rmSync(link, { force: true });
    symlinkSync(TMP_DIR, link);
    try {
      const counts = [await count(link, { recursive: true, onlyFiles: true }), await count(link, { onlyFiles: true })];
      expect(counts).toEqual([
        await count(TMP_DIR, { recursive: true, onlyFiles: true }),
        await count(TMP_DIR, { onlyFiles: true }),
      ]);
      expect(counts[0]).toBeGreaterThan(0);
    } finally {
      rmSync(link, { force: true });
    }
  });

  it("counts symlinks by default but not with onlyFiles, and never descends them", async () => {
    const linkDir = join(TMP_DIR, "sub", "deep");
    const p = join(TMP_DIR, "link-to-file");
    const pd = join(TMP_DIR, "link-to-dir");
    try {
      symlinkSync(join(TMP_DIR, "a.ts"), p);
      symlinkSync(linkDir, pd);
    } catch {
      return; // symlink not permitted on this platform/user — skip
    }
    try {
      expect(await count(TMP_DIR)).toBe(10); // 8 + 2 symlinks (default counts everything)
      expect(await count(TMP_DIR, { onlyFiles: true, skipHidden: true })).toBe(5); // symlinks are not regular files
      expect(await count(TMP_DIR, { recursive: true, onlyFiles: true, skipHidden: true })).toBe(8); // symlinked dir not descended
    } finally {
      rmSync(p, { force: true });
      rmSync(pd, { force: true });
    }
  });

  it("returns 0 for a missing directory (tolerant)", async () => {
    expect(await count(join(TMP_DIR, "does-not-exist"))).toBe(0);
  });

  it("returns 0 when pointed at a file, not a directory", async () => {
    expect(await count(join(TMP_DIR, "a.ts"))).toBe(0);
  });

  it("returns 0 for an empty directory", async () => {
    const empty = join(TMP_DIR, "empty");
    mkdirSync(empty, { recursive: true });
    expect(await count(empty)).toBe(0);
    rmSync(empty, { recursive: true, force: true });
  });

  describe("input validation", () => {
    it("throws synchronously on a non-string directory (async variant)", () => {
      // @ts-expect-error deliberate wrong type
      expect(() => countFiles(123)).toThrow();
    });

    it("throws synchronously on a non-string directory (sync variant)", () => {
      // @ts-expect-error deliberate wrong type
      expect(() => countFilesSync(123)).toThrow();
    });
  });
});
