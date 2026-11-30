/**
 * toComparablePath — the canonical key for comparing paths produced by different
 * subsystems. On POSIX it must be free (identity); on Windows it must fold the
 * two ways subsystems disagree: separator and drive-letter case.
 */

import { sep } from "node:path";

import { toComparablePath } from "fast-fs-hash";
import { describe, expect, it } from "vite-plus/test";

const isWindows = sep === "\\";

describe("toComparablePath", () => {
  it("is idempotent", () => {
    for (const p of ["/a/b/c.ts", "C:\\a\\b\\c.ts", "c:/a/b/c.ts", "", "/", "x"]) {
      expect(toComparablePath(toComparablePath(p))).toBe(toComparablePath(p));
    }
  });

  it("leaves a path with no separator or drive alone", () => {
    expect(toComparablePath("index.ts")).toBe("index.ts");
  });

  it("tolerates degenerate input", () => {
    expect(toComparablePath("")).toBe("");
    expect(toComparablePath("/")).toBe("/");
  });

  it.runIf(!isWindows)("[posix only] is identity — a backslash is a real filename character there", () => {
    expect(toComparablePath("/a/b/c.ts")).toBe("/a/b/c.ts");
    // Must NOT be rewritten: `a\b.ts` is a single file named with a backslash.
    expect(toComparablePath("/dir/a\\b.ts")).toBe("/dir/a\\b.ts");
    // Case is significant on POSIX and must survive.
    expect(toComparablePath("/A/B.ts")).toBe("/A/B.ts");
  });

  it.runIf(isWindows)("[win32 only] folds separator and drive-letter case", () => {
    expect(toComparablePath("c:\\a\\b.ts")).toBe("C:/a/b.ts");
    expect(toComparablePath("C:/a/b.ts")).toBe("C:/a/b.ts");
    // The two forms the same file arrives in must collide.
    expect(toComparablePath("c:\\Proj\\src\\x.ts")).toBe(toComparablePath("C:/Proj/src/x.ts"));
    // Only the drive letter is case-folded — the rest of the path is preserved.
    expect(toComparablePath("c:\\Proj\\X.ts")).toBe("C:/Proj/X.ts");
    // A UNC path has no drive letter to fold.
    expect(toComparablePath("\\\\server\\share\\f.ts")).toBe("//server/share/f.ts");
  });

  it("agrees with the form Watcher canonicalizes its watched set into", async () => {
    // Watcher keys membership on this same function, so a caller can build its own
    // maps with it and have them match the paths the watcher reports.
    const { Watcher } = await import("fast-fs-hash");
    const w = new Watcher({ files: [import.meta.filename] });
    try {
      expect(w.files).toEqual([toComparablePath(import.meta.filename)]);
    } finally {
      void w.close();
    }
  });
});
