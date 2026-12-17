/**
 * toRelativePath / normalizeFilePaths under Windows path rules, on any host: `node:path` is swapped for `path.win32`,
 * so the module's Windows branch runs here as it runs on Windows (where `\` is a separator too).
 */

import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("node:path", async () => {
  const actual = await vi.importActual<typeof import("node:path")>("node:path");
  return { ...actual.win32, default: actual.win32 };
});

const { normalizeFilePaths, toRelativePath } = await import("../../../packages/fast-fs-hash/src/core/utils");

describe("toRelativePath with Windows paths", () => {
  it("rejects a path leaving the root through backslash dot-segments, in any separator mix", () => {
    const results = ["C:/proj/a\\..\\..\\secret", "C:/proj/a/../../secret", "C:\\proj\\a\\..\\..\\secret"].map((f) =>
      toRelativePath("C:/proj", f),
    );
    expect(results).toEqual([null, null, null]);
  });

  it("resolves dot-segments that stay inside the root", () => {
    expect([
      toRelativePath("C:/proj", "C:/proj/a\\.\\b\\..\\c.ts"),
      toRelativePath("C:\\proj", "C:\\proj\\a\\c.ts"),
    ]).toEqual(["a/c.ts", "a/c.ts"]);
  });

  it("never returns a rooted-looking path for an empty first segment", () => {
    expect([toRelativePath("C:/proj", "C:/proj\\\\b.ts"), toRelativePath("C:\\proj", "C:\\proj\\\\b.ts")]).toEqual([
      "b.ts",
      "b.ts",
    ]);
  });

  it("drops a backslash-escaping path from normalizeFilePaths and reports it outside", () => {
    const outside: string[] = [];
    expect(normalizeFilePaths("C:/proj", ["C:/proj/ok.ts", "C:/proj/x\\..\\..\\secret"], outside)).toEqual(["ok.ts"]);
    expect(outside).toEqual(["C:/proj/x\\..\\..\\secret"]);
  });
});
