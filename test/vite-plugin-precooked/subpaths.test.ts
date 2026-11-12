import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const rootEntry = path.resolve(dir, "fixtures/lib-subpaths/index.mjs");
const consumerEntry = path.resolve(dir, "fixtures/subpaths-consumer.mjs");

describe("vite-plugin-precooked: subpaths", () => {
  test("subpaths: true opts into eager resolution of every `exports` subpath", async () => {
    type Result = { name: string; sum: number; product: number; shouted: string };
    const { module } = await runnerImport<{ result: Result }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "lib",
              entries: { "@precooked-fixtures/lib-subpaths": rootEntry },
              subpaths: true,
            },
          ],
        }),
      ],
    });

    const r = module.result;
    expect(r.name).toBe("lib-subpaths");
    expect(r.sum).toBe(5);
    expect(r.product).toBe(20);
    expect(r.shouted).toBe("HI!");
  });

  test("default (subpaths omitted): deep imports fall through to vite", async () => {
    // The default flipped to `false` because eager subpath resolution
    // bloats large packages (every internal IDL wrapper inflates jsdom's
    // merged chunk). Users opt in with `subpaths: true` per bundle.
    let threw: unknown;
    try {
      await runnerImport(consumerEntry, {
        configFile: false,
        plugins: [
          precooked({
            bundles: [
              {
                name: "lib",
                entries: { "@precooked-fixtures/lib-subpaths": rootEntry },
              },
            ],
          }),
        ],
      });
    } catch (e) {
      threw = e;
    }
    expect(threw).toBeDefined();
    expect(String(threw)).toMatch(/lib-subpaths/);
  });

  test("subpaths: false explicitly disables subpath resolution; deep imports fall through to vite", async () => {
    let threw: unknown;
    try {
      await runnerImport(consumerEntry, {
        configFile: false,
        plugins: [
          precooked({
            bundles: [
              {
                name: "lib",
                entries: { "@precooked-fixtures/lib-subpaths": rootEntry },
                subpaths: false,
              },
            ],
          }),
        ],
      });
    } catch (e) {
      threw = e;
    }
    // When subpaths are off, "@precooked-fixtures/lib-subpaths/math" is not in our
    // resolution map, so the resolveId filter rejects it and vite tries normal
    // resolution. The fixture isn't in node_modules, so vite fails.
    expect(threw).toBeDefined();
    expect(String(threw)).toMatch(/lib-subpaths/);
  });

  test("subpaths: ['math'] narrows to one declared subpath", async () => {
    // Importing `/strings` should fail because the allowlist excludes it.
    let threw: unknown;
    try {
      await runnerImport(consumerEntry, {
        configFile: false,
        plugins: [
          precooked({
            bundles: [
              {
                name: "lib",
                entries: { "@precooked-fixtures/lib-subpaths": rootEntry },
                subpaths: ["math"],
              },
            ],
          }),
        ],
      });
    } catch (e) {
      threw = e;
    }
    expect(threw).toBeDefined();
    expect(String(threw)).toMatch(/strings/);
  });
});
