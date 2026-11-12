/**
 * Who releases the handle. The shorthand form builds one inside `precooked()`, and that handle arms a
 * native watcher per bundle — so if the plugin does not release it, a `vite dev` session leaks one set
 * per config reload and they stay armed for the process's life.
 *
 * A handle passed in is the opposite case: several plugin instances share one across a workspace, and
 * whichever tears down first must not take the others' bundles with it.
 */
import path from "node:path";

import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const fixtureEntry = path.resolve(dir, "fixtures/hello-pkg/index.mjs");

const SPECIFIER = "@precooked-fixtures/hello-pkg";
const BUNDLE = { name: "hello", entries: { [SPECIFIER]: fixtureEntry }, watch: false } as const;

/** A specifier no earlier resolve cached, so answering it has to go back to the handle. */
const UNCACHED = `${SPECIFIER}/not-yet-asked`;

describe("vite-plugin-precooked: handle ownership", () => {
  test("the shorthand's own handle is disposed when the plugin closes", async () => {
    const plugin = precooked({ bundles: [BUNDLE] });
    await plugin.configResolved?.();
    expect(await plugin.resolveId?.handler(SPECIFIER)).toBeTruthy();
    // Reaches the handle and is answered, which is what makes the rejection below mean disposal
    // rather than a specifier this plugin never served.
    expect(await plugin.resolveId?.handler(UNCACHED)).toBeNull();

    plugin.closeBundle?.();

    await expect(plugin.resolveId?.handler(`${SPECIFIER}/asked-after-close`)).rejects.toThrow(/disposed/);
  });

  test("a handle passed in survives the plugin closing", async () => {
    await using handle = definePrecookedBundles([BUNDLE]);
    const plugin = precooked({ handle });
    await plugin.configResolved?.();
    await plugin.resolveId?.handler(SPECIFIER);

    plugin.closeBundle?.();

    // The caller's to dispose, so it still builds — another project's plugin may still be using it.
    await expect(handle.resolve("hello")).resolves.toBeTruthy();
  });

  test("a build keeps its own handle, because `build --watch` has more builds coming", async () => {
    const plugin = precooked({ bundles: [BUNDLE] });
    plugin.config?.({}, { command: "build" });
    await plugin.configResolved?.();

    plugin.closeBundle?.();

    // Vite fires `closeBundle` after every build, so disposing there would break the next one.
    expect(await plugin.resolveId?.handler(SPECIFIER)).toBeTruthy();
  });
});
