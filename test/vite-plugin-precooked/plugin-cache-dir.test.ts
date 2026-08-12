import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { precooked } from "vite-plugin-precooked";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const entry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(path.join(tmpdir(), "precooked-plugin-cachedir-"));
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: plugin array-shorthand cacheDir", () => {
  test("forwards cacheDir to the internally-built handle", async () => {
    const plugin = precooked({
      bundles: [{ name: "h", entries: { hello: entry }, watch: false }],
      cacheDir,
    });

    const id = await plugin.resolveId?.handler("hello");
    expect(id).toMatch(/^virtual:precook:/);

    // The build wrote its artifact into the chosen folder, not the default.
    const files = readdirSync(cacheDir);
    expect(files.some((f) => f.endsWith(".precook.mjs"))).toBe(true);
  });
});
