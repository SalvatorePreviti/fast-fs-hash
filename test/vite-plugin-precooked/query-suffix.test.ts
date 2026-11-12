import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { runnerImport } from "vite";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-query-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: query/hash suffixes", () => {
  test("a `?query` suffix on a precooked specifier still resolves through the bundle", async () => {
    const entry = path.join(dir, "e.mjs");
    writeFileSync(entry, `export const value = "ok";\n`);
    const consumer = path.join(dir, "consumer.mjs");
    // Suffixed specifier: previously bypassed the proxy map and fell through
    // to a nonexistent disk module.
    writeFileSync(consumer, `import { value } from "pkg?precooktest";\nexport const result = value;\n`);

    const { module } = await runnerImport<{ result: string }>(consumer, {
      configFile: false,
      plugins: [precooked({ bundles: [{ name: "q", entries: { pkg: entry }, cache: false }] })],
    });

    expect(module.result).toBe("ok");
  });
});
