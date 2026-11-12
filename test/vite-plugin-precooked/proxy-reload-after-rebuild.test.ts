/**
 * A proxy id handed out by `resolveId` must still load. A worker resolves and loads in two separate
 * round-trips, so a rebuild can land in between; the runner would report "Cannot find module
 * <virtual id>", naming a specifier the test imported perfectly legally.
 */
import path from "node:path";

import type { PrecookedBundlesHandle } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, precooked } from "./_precooked.ts";

const SPEC = "@precooked-fixtures/two-internals";
const entry = path.resolve(import.meta.dirname, "fixtures/two-internals/index.mjs");

/** `subpaths` is what mints cherry-pick proxies — the ones a rebuild drops. */
function setup(): { plugin: ReturnType<typeof precooked>; handle: PrecookedBundlesHandle } {
  const handle = definePrecookedBundles([
    { name: "two", entries: { [SPEC]: entry }, subpaths: true, watch: false, cache: false },
  ]);
  return { plugin: precooked({ handle }), handle };
}

describe("vite-plugin-precooked: proxy load across a rebuild", () => {
  test("a cherry-pick proxy still loads after a later rebuild dropped it", async () => {
    const { plugin, handle } = setup();
    try {
      const first = (await plugin.resolveId?.handler.call({}, `${SPEC}/internal/one`, undefined)) as string;
      expect(first).toMatch(/^virtual:precook:/);

      // Rebuild, then cherry-pick a *different* subpath, so the new build is in place before `first` loads.
      handle.invalidate();
      await plugin.resolveId?.handler.call({}, `${SPEC}/internal/two`, undefined);

      const code = await plugin.load?.handler.call({}, first);
      expect(typeof code).toBe("string");
      expect(code as string).toContain("ONE");
    } finally {
      handle.dispose();
    }
  });

  test("an unknown virtual id is still reported as unresolvable, not rebuilt for", async () => {
    const { plugin, handle } = setup();
    try {
      // A well-formed id of this plugin, naming a bundle it does not have.
      const minted = (await plugin.resolveId?.handler.call({}, `${SPEC}/internal/one`, undefined)) as string;
      const code = await plugin.load?.handler.call({}, minted.replace("virtual:precook:two:", "virtual:precook:nope:"));
      expect(code ?? null).toBeNull();
    } finally {
      handle.dispose();
    }
  });
});
