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
  test("each bundle writes <name>.<fp>.mjs (code) and <name>.<fp>.mjs.map (sourcemap) alongside the .fsh fingerprint cache", async () => {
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

    const files = readdirSync(cacheDir).filter((f) => f.startsWith("audit."));
    const mjsFile = files.find((f) => f.endsWith(".mjs"));
    const mapFile = files.find((f) => f.endsWith(".mjs.map"));
    const fshFile = files.find((f) => f.endsWith(".fsh"));

    expect(mjsFile).toBeDefined();
    expect(mapFile).toBeDefined();
    expect(fshFile).toBeDefined();

    // The greeting is a string literal in the bundled source. The .mjs is
    // a real ESM file workers can `import()` directly — the source is
    // uncompressed and grep-friendly on disk.
    const code = readFileSync(path.join(cacheDir, mjsFile as string), "utf8");
    expect(code).toContain("hello from precooked");
    // No `//# sourceMappingURL=` directive: we use rolldown's "hidden"
    // sourcemap mode. The sibling .map is still emitted and our worker
    // setup file reads it via the convention `<file>.map` — but vite's
    // load pipeline doesn't auto-discover it (which avoids the
    // injectSourcesContent warnings on third-party source paths).
    expect(code).not.toMatch(/\/\/# sourceMappingURL=/);

    // The .fsh holds the small fingerprint + metadata only (not the code).
    // It should NOT contain the bundled source text.
    const fshBlob = readFileSync(path.join(cacheDir, fshFile as string));
    expect(fshBlob.includes(Buffer.from("hello from precooked"))).toBe(false);
  });
});
