import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

let tempDir: string;
let realPkgDir: string;
let symlinkedPkgDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), "precooked-symlink-"));
  realPkgDir = path.join(tempDir, "real-pkg");
  mkdirSync(realPkgDir, { recursive: true });
  writeFileSync(
    path.join(realPkgDir, "package.json"),
    JSON.stringify({ name: "@precooked-fixtures/symlinked", type: "module", main: "./index.mjs" }),
  );
  writeFileSync(path.join(realPkgDir, "index.mjs"), "export const value = 'symlinked';\n");

  // Create a symlink that points at the real package directory. The bundle
  // entry will go through this symlink — same behavior pnpm + npm
  // workspaces produce on disk via .pnpm/ or `node_modules/<name>` links.
  symlinkedPkgDir = path.join(tempDir, "linked-pkg");
  symlinkSync(realPkgDir, symlinkedPkgDir, "dir");
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: symlinked package paths", () => {
  test("an entry pointed at via a directory symlink resolves and bundles correctly", async () => {
    const symlinkedEntry = path.join(symlinkedPkgDir, "index.mjs");
    await using handle = definePrecookedBundles([
      {
        name: "sym",
        entries: { "@precooked-fixtures/symlinked": symlinkedEntry },
        cache: false,
      },
    ]);
    const built = await handle.resolve("sym");
    expect(readFileSync(built.file, "utf8")).toContain("symlinked");
    // The resolved subpath info should still carry the user-declared specifier.
    expect(built.subpaths.has("@precooked-fixtures/symlinked")).toBe(true);
  });
});
