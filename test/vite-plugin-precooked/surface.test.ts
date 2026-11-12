import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const baseEntry = path.resolve(dir, "fixtures/lib-base/index.mjs");
const consumerEntry = path.resolve(dir, "fixtures/surface-consumer.mjs");

interface ResultModule {
  result: { keys: string[] };
}

describe("vite-plugin-precooked: namespace surface", () => {
  test("`import * as ns from <package>` exposes only the package's own exports — no synthetic names", async () => {
    const { module } = await runnerImport<ResultModule>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            {
              name: "lib",
              entries: { "@precooked-fixtures/lib-base": baseEntry },
              cache: false,
            },
          ],
        }),
      ],
    });

    // lib-base exports `Base` and `makeBase` (and indirectly via `mutable`
    // subpath, `counter` and `bump` — but those are NOT part of lib-base's
    // own surface). The bundle declares only `lib-base` as a specifier
    // here, so the namespace must contain Base and makeBase only.
    expect(module.result.keys).toEqual(["Base", "makeBase"]);

    // Defensive: nothing starting with `__precook` should ever leak.
    for (const key of module.result.keys) {
      expect(key).not.toMatch(/^__precook/);
    }
  });
});
