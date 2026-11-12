/**
 * Regression: subpath resolution must honor `exports` conditions
 * (specifically the `import` condition), not fall back to CJS-only
 * resolution.
 *
 * Earlier code (commit c1719b0) used `node:module.createRequire(...).resolve(s)`,
 * which is CJS-default and picks the `require` condition. Modern
 * packages that ship dual exports (`{ "./sub": { "import": "...",
 * "require": "..." } }`) would silently get the CJS file. The fix
 * routes through rolldown's experimental `ResolverFactory`, which
 * honors the `import` condition by default.
 *
 * Uses `date-fns` (installed as a workspace devDep) because its
 * `exports` map has many condition-keyed subpaths
 * (`{ "./constants": { "import": "...", "require": "..." } }`) and
 * it ships both `.js` (ESM) and `.cjs` (CJS) files for each subpath
 * with distinguishable content.
 */

import path from "node:path";

import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles } from "./_precooked.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const dateFnsEntry = path.join(repoRoot, "node_modules", "date-fns", "index.js");

describe("vite-plugin-precooked: subpath resolution honors exports conditions", () => {
  test("date-fns/constants resolves to the ESM file via the `import` condition", async () => {
    await using handle = definePrecookedBundles([
      {
        name: "date-fns-cond",
        entries: { "date-fns": dateFnsEntry },
        subpaths: ["constants"],
        cache: false,
        watch: false,
      },
    ]);

    const built = await handle.resolve("date-fns-cond");

    // The subpath made it into the resolution map.
    expect(built.subpaths.has("date-fns/constants")).toBe(true);

    // The resolved path must end with `.js` (ESM), NOT `.cjs`. This
    // is the simplest assertion that exercises the condition choice:
    // a CJS-default resolver would pick `constants.cjs`.
    const subInfo = built.subpaths.get("date-fns/constants");
    expect(subInfo).toBeDefined();

    // The resolved entry's on-disk path is in `inputFiles` (rolldown
    // records every source file it consumed). Look for a constants
    // path and assert it's the .js file.
    const inputs = Array.from(built.inputFiles);
    const constantsFile = inputs.find(
      (f) => f.endsWith(`${path.sep}constants.js`) || f.endsWith(`${path.sep}constants.cjs`),
    );
    expect(constantsFile).toBeDefined();
    expect(constantsFile).toMatch(/constants\.js$/);
    expect(constantsFile).not.toMatch(/constants\.cjs$/);
  });
});
