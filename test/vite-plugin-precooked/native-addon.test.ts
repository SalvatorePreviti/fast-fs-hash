/**
 * A `.node` is a binary, so it can never be bundled — rolldown reads it as text and fails with
 * "stream did not contain valid UTF-8", naming the addon rather than whatever asked to bundle it.
 * The fixture's addon is real Mach-O bytes, so these fail without the externalization.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { precookedNodeEntry } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, testCacheDir } from "./_precooked.ts";

const nativeEntry = path.resolve(import.meta.dirname, "fixtures/native-pkg/index.js");

/** `transitivePackages: "bundle"` is the case that matters: the default already externalizes. */
function host(slot: string) {
  return definePrecookedBundles(
    [
      {
        name: "native-host",
        entries: { "@precooked-fixtures/native-pkg": nativeEntry },
        transitivePackages: "bundle",
        watch: false,
      },
    ],
    { cacheDir: path.join(testCacheDir(), slot) },
  );
}

describe("vite-plugin-precooked: native addons", () => {
  test("a package requiring a .node builds instead of failing on the binary", async () => {
    const built = await host("builds").resolve("native-host");

    expect(built.file).toMatch(/\.precook\.mjs$/);
  });

  test("the addon stays a runtime require rather than being inlined", async () => {
    const file = await precookedNodeEntry(host("runtime"), "@precooked-fixtures/native-pkg");

    // The fixture's binary is not a loadable addon, so a preserved `require` throws and its guard
    // reports false. Inlining it instead would have made the build fail long before this.
    const ns = (await import(pathToFileURL(file).href)) as { hasAddon?: boolean };
    expect(ns.hasAddon).toBe(false);
  });

  test("the require still points at the addon, wherever the artifact was written", async () => {
    const file = await precookedNodeEntry(host("path"), "@precooked-fixtures/native-pkg");
    const ns = (await import(pathToFileURL(file).href)) as { loadAddon?: () => unknown };

    // `ERR_DLOPEN_FAILED` means node found the file and rejected its contents; `MODULE_NOT_FOUND`
    // would mean the path was rewritten relative to the artifact instead of the importer, which the
    // guarded `hasAddon` above reports as `false` either way.
    let code: string | undefined;
    try {
      ns.loadAddon?.();
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }
    expect(code).toBe("ERR_DLOPEN_FAILED");
  });

  test("an alias naming a .node keeps it a runtime require when the alias is inlined", async () => {
    const dir = path.join(testCacheDir(), "alias");
    mkdirSync(dir, { recursive: true });
    const entry = path.join(dir, "entry.cjs");
    writeFileSync(entry, 'exports.loadAddon = () => require("native-alias");\n');
    await using handle = definePrecookedBundles(
      [
        {
          name: "native-alias",
          entries: { entry },
          aliases: [{ find: "native-alias", replacement: path.join(path.dirname(nativeEntry), "addon.node") }],
          transitivePackages: "bundle",
          watch: false,
        },
      ],
      { cacheDir: path.join(dir, "cache") },
    );
    const ns = (await import(pathToFileURL(await precookedNodeEntry(handle, "entry")).href)) as {
      loadAddon?: () => unknown;
    };

    let code: string | undefined;
    try {
      ns.loadAddon?.();
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }
    expect(code).toBe("ERR_DLOPEN_FAILED");
  });
});
