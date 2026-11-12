import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const entry = path.resolve(import.meta.dirname, "fixtures/wild-cjs-pkg/index.cjs");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/wild-cjs-consumer.mjs");

describe("vite-plugin-precooked: single CJS wildcard+default entry", () => {
  test("`import * as ns` exposes default but not the internal `__precooked_*` default slot", async () => {
    const { module } = await runnerImport<{ result: { greet: string; leakedSlots: string[] } }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({ bundles: [{ name: "wc", entries: { "@precooked-fixtures/wild-cjs-pkg": entry }, cache: false }] }),
      ],
    });
    expect(module.result.greet).toBe("hello from wild-cjs");
    expect(module.result.leakedSlots).toEqual([]);
  });
});
