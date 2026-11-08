import path from "node:path";
import { defineConfig } from "vitest/config";
import { precooked } from "../../../packages/vite-plugin-precooked/src/index.ts";
import { cacheDirFor } from "../_cache-dir.ts";

const fixturesDir = path.resolve(import.meta.dirname, "../fixtures");
const mjsFixtureEntry = path.join(fixturesDir, "throwing-pkg/index.mjs");

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    precooked({
      id: "source-frame",
      cacheDir: cacheDirFor("integration-source-frame"),
      bundles: [
        {
          name: "throws",
          entries: { "@precooked-fixtures/throwing-pkg": mjsFixtureEntry },
          cache: false,
          watch: false,
        },
      ],
    }),
  ],
  // fsModuleCache off: the bundle cache dir is per process, so no entry could be reused.
  test: { include: ["source-frame/*.test.ts"], watch: false, reporters: ["default"], fsModuleCache: false },
});
