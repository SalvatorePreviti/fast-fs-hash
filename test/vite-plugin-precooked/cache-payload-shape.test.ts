import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runnerImport } from "vite";
import { definePrecookedBundles, precooked } from "vite-plugin-precooked";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/consumer.mjs");

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(path.join(tmpdir(), "precooked-payload-"));
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: cache payload shape", () => {
  test("the cache file contains the merged source code uncompressed and greppable on disk", async () => {
    const handle = definePrecookedBundles(
      [
        {
          name: "audit",
          entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
        },
      ],
      { cacheDir }
    );

    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: handle })],
    });

    const cacheFile = readdirSync(cacheDir).find((f) => f.startsWith("audit."));
    expect(cacheFile).toBeDefined();
    const blob = readFileSync(path.join(cacheDir, cacheFile as string));

    // The greeting is a string literal in the bundled source. With code stored
    // uncompressed, it appears verbatim in the cache file. (LZ4-compressed
    // content would not contain the raw bytes.)
    expect(blob.includes(Buffer.from("hello from precooked"))).toBe(true);
  });
});
