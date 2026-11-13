/**
 * Without the intrinsics' per-file `require`, rolldown injects its own `createRequire(import.meta.url)` —
 * anchored at the artifact in the cache dir. A relative computed `require` then fails outright, and
 * a BARE one silently resolves from `node_modules/.precooked/...`, which is a second copy of the
 * package with nothing to report it.
 */
import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const entry = path.resolve(import.meta.dirname, "fixtures/esm-bare-require/index.ts");
const consumer = path.resolve(import.meta.dirname, "fixtures/esm-bare-require-consumer.mjs");

describe("vite-plugin-precooked: `require` inside an ESM-parsed source", () => {
  test("every form resolves against the ORIGINAL file, not the artifact", async () => {
    const { module } = await runnerImport<{
      result: { value: string; aliasValue: string; resolvedEndsWith: boolean; computedValue: string };
    }>(consumer, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [{ name: "bare", entries: { "@precooked-fixtures/esm-bare-require": entry }, cache: false }],
        }),
      ],
    });
    expect(module.result.value).toBe("from-cjs-dep");
    expect(module.result.aliasValue).toBe("from-cjs-dep");
    expect(module.result.resolvedEndsWith).toBe(true);
    expect(module.result.computedValue).toBe("from-cjs-dep");
  });
});
