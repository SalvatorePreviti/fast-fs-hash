import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, precooked } from "./_precooked.ts";

const dir = path.resolve(import.meta.dirname, "fixtures/alias-shadow");
const pkgEntry = path.join(dir, "node_modules/shadow-pkg/index.mjs");
const decoy = path.join(dir, "decoy.mjs");
const consumer = path.join(dir, "consumer.mjs");

/** Imports the consumer through vite with `alias` in force, reporting what answered and any warnings. */
async function run(alias: { find: string | RegExp; replacement: string }[]) {
  const warnings: string[] = [];
  await using handle = definePrecookedBundles(
    [{ name: "shadow", entries: { "shadow-pkg": pkgEntry }, cache: false, watch: false }],
    { logger: { warn: (message: string) => warnings.push(message) } },
  );
  const { module: mod } = await runnerImport<{ servedBy: string }>(consumer, {
    configFile: false,
    resolve: { alias },
    plugins: [precooked({ handle })],
  });
  return { servedBy: mod.servedBy, warnings: warnings.join("\n") };
}

/**
 * Vite's alias stage runs before every plugin, `enforce: "pre"` included — so an alias on a specifier
 * this handle declares wins, and the package is never offered to precooked at all. Not inlined, not
 * duplicated: simply not precooked, with no artifact, no error and every test still green. The only
 * trace is a transform time nobody was watching, which is what makes it worth saying out loud.
 */
describe("vite-plugin-precooked: a consumer alias on a declared specifier", () => {
  test("wins, and is reported rather than silently un-precooking the package", async () => {
    const { servedBy, warnings } = await run([{ find: "shadow-pkg", replacement: decoy }]);
    // The alias genuinely wins — this plugin cannot outrank it, and says so instead of pretending.
    expect(servedBy).toBe("alias");
    expect(warnings).toContain("shadow-pkg");
    expect(warnings).toContain("will NOT be precooked");
  });

  test("a RegExp alias covering a declared specifier is reported too", async () => {
    const { warnings } = await run([{ find: /^shadow-pkg$/, replacement: decoy }]);
    expect(warnings).toContain("shadow-pkg");
  });

  test("no alias, no warning — and the bundle answers", async () => {
    const { servedBy, warnings } = await run([{ find: "something-else", replacement: decoy }]);
    expect(servedBy).toBe("precooked");
    expect(warnings).toBe("");
  });
});
