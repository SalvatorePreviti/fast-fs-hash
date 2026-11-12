import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { runnerImport } from "vite";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-slot-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: slot-name collision", () => {
  test("entry index 13 (base36 'd') with a non-identifier export does not collide with entry 0's default", async () => {
    // 14 entries: index 0 has a default; index 13 has a string-literal
    // (non-identifier) export. Under the old `d_<i>` default-slot scheme,
    // entry-13's fallback slot `__precooked_d_0` aliased entry-0's default
    // slot `__precooked_d_0` → duplicate export in the merged module.
    const entries: Record<string, string> = {};
    for (let i = 0; i < 14; ++i) {
      const file = path.join(dir, `e${i}.mjs`);
      if (i === 0) {
        writeFileSync(file, `export default "d0";\nexport const a0 = "a0";\n`);
      } else if (i === 13) {
        writeFileSync(file, `const w = "w13";\nexport { w as "weird-name" };\n`);
      } else {
        writeFileSync(file, `export const v = "v${i}";\n`);
      }
      entries[`pkg${i}`] = file;
    }

    const consumer = path.join(dir, "consumer.mjs");
    writeFileSync(
      consumer,
      `import def0 from "pkg0";\nimport { "weird-name" as weird } from "pkg13";\nexport const result = { def0, weird };\n`,
    );

    const { module } = await runnerImport<{ result: { def0: string; weird: string } }>(consumer, {
      configFile: false,
      plugins: [precooked({ bundles: [{ name: "many", entries, cache: false }] })],
    });

    expect(module.result.def0).toBe("d0");
    expect(module.result.weird).toBe("w13");
  });
});
