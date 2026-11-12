/**
 * A declared entry imported by PATH has to be the chunk's copy, not a second one loaded from disk.
 * Both spellings reach the same module, so anything module-level in it — a registry, a counter, a
 * `Symbol` — must be shared, and two copies would diverge with nothing to report it.
 *
 * The bundle here declares no `subpaths` on purpose: cherry-pick already covered its own packages
 * via the package-root `load` filter, so this is the case that had no `load` reach at all.
 */

import path from "node:path";

import { runnerImport } from "vite";
import { expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const entry = path.resolve(dir, "fixtures/barrel-path/index.mjs");
const consumerEntry = path.resolve(dir, "fixtures/barrel-path-consumer.mjs");

interface Consumer {
  result: { sameInstance: boolean; loads: number };
}

test("a declared entry imported by path is the same module as the bare specifier", async () => {
  const { module } = await runnerImport<Consumer>(consumerEntry, {
    configFile: false,
    plugins: [
      precooked({
        bundles: [{ name: "barrel-path", entries: { "@precooked-fixtures/barrel-path": entry } }],
      }),
    ],
  });
  expect(module.result.sameInstance).toBe(true);
  expect(module.result.loads).toBe(1);
});
