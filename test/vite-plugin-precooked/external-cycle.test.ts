import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import type { PrecookedImport, TransitivePackagesOption } from "../../packages/vite-plugin-precooked/src/index.ts";
import { precooked } from "./_precooked.ts";

const project = path.resolve(import.meta.dirname, "fixtures/external-cycle");
const modules = path.join(project, "node_modules");
const packageEntry = path.join(modules, "@precooked-fixtures/external-cycle/index.mjs");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/external-cycle-consumer.mjs");

interface Result {
  made: string;
  chained: string;
  ringA: string;
  ringB: string;
}

const importConsumer = (
  placements: Map<string, string>,
  transitivePackages: TransitivePackagesOption | undefined,
): Promise<{ module: { result: Result } }> =>
  runnerImport<{ result: Result }>(consumerEntry, {
    configFile: false,
    plugins: [
      precooked({
        bundles: [
          {
            name: "external-cycle",
            entries: { "@precooked-fixtures/external-cycle": packageEntry },
            aliases: [{ find: "project-stub", replacement: path.join(project, "stub.mjs") }],
            cache: false,
            onImport: (info: PrecookedImport) => {
              if (info.placement !== "builtin" && !info.specifier.startsWith(".")) {
                placements.set(info.specifier, info.placement);
              }
            },
            ...(transitivePackages === undefined ? {} : { transitivePackages }),
          },
        ],
      }),
    ],
  });

describe("vite-plugin-precooked: a dependency that imports the bundled package back", () => {
  test("loads as it does unbundled, directly or through other dependencies, and only those are inlined", async () => {
    const placements = new Map<string, string>();
    const imported = await importConsumer(placements, undefined);

    expect(imported.module.result).toMatchObject({
      made: "derived from base",
      chained: "chained to base",
      ringA: "base",
      ringB: "base",
    });
    expect(Object.fromEntries(placements)).toEqual({
      "@precooked-fixtures/external-cycle": "entry",
      "cycle-dep": "inline",
      "chain-dep": "inline",
      "chain-mid": "inline",
      "plain-dep": "external",
      "plain-peer": "external",
      "ring-a": "inline",
      "ring-b": "inline",
      "ring-c": "inline",
      "project-stub": "external",
      "shallow-dual": "external",
    });
  });

  test("stays external when transitivePackages says so", async () => {
    const placements = new Map<string, string>();
    await importConsumer(placements, (id) => (id === "cycle-dep" ? "external" : undefined)).catch(() => undefined);

    expect(placements.get("cycle-dep")).toBe("external");
  });
});
