import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const tsxEntry = path.resolve(import.meta.dirname, "fixtures/tsx-pkg/index.tsx");
const jsxEntry = path.resolve(import.meta.dirname, "fixtures/jsx-pkg/index.jsx");
const consumerEntry = path.resolve(import.meta.dirname, "fixtures/jsx-tsx-consumer.mjs");

interface Result {
  tsxTag: string;
  jsxTag: string;
  greetType: string;
  cardType: string;
  greetIsObject: boolean;
  cardIsObject: boolean;
}

describe("vite-plugin-precooked: TSX and JSX entries", () => {
  test("TSX (TypeScript + JSX) and JSX entries bundle and produce React elements at runtime", async () => {
    const { module } = await runnerImport<{ result: Result }>(consumerEntry, {
      configFile: false,
      plugins: [
        precooked({
          bundles: [
            // JSX transforms emit `import { jsx } from "react/jsx-runtime"`,
            // and react/jsx-runtime is CJS. Under the new default
            // ("external"), those would be left as runtime requires —
            // which works in a real vitest worker but trips runnerImport's
            // ESM-only loading path. Pin "auto" so this test exercises
            // the JSX-compile pipeline end-to-end inside runnerImport.
            {
              name: "tsx",
              entries: { "@precooked-fixtures/tsx-pkg": tsxEntry },
              cache: false,
              transitivePackages: "bundle",
            },
            {
              name: "jsx",
              entries: { "@precooked-fixtures/jsx-pkg": jsxEntry },
              cache: false,
              transitivePackages: "bundle",
            },
          ],
        }),
      ],
    });

    expect(module.result.tsxTag).toBe("tsx-pkg");
    expect(module.result.jsxTag).toBe("jsx-pkg");
    expect(module.result.greetIsObject).toBe(true);
    expect(module.result.cardIsObject).toBe(true);
    // JSX runtime preserves the original element tag in `.type`. If
    // rolldown failed to compile the JSX, calling `Greet({...})` would
    // either throw at parse/transform time or produce an undefined
    // element. Either way these assertions catch it.
    expect(module.result.greetType).toBe("section");
    expect(module.result.cardType).toBe("article");
  });
});
