/**
 * The plugin's `sourceMaps` option drives two independent things:
 *
 *   1. Whether a node artifact self-installs the worker-side stack-trace remap, and in which mode
 *      (`"internal"` remaps only artifact frames; `"all-external"` remaps every frame it can).
 *   2. Whether a `.map` is written to disk beside the artifact at all.
 *
 * The remap arrives as a prologue inside the artifact rather than as a vitest setup file. Vitest builds
 * `inlineFiles` from `setupFiles` and checks it BEFORE `server.deps.external`, so a setup file is always
 * fetched and transformed by vite once per *test file*; the artifact is already external, loads once per
 * realm, and loads exactly when there is something to remap. It also means the plugin contributes no
 * `setupFiles` and no `define`, and nothing outside the vite root has to be readable.
 *
 * End-to-end proof that the remapped frames are correct lives in `source-frame-integration.test.ts`.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { definePrecookedBundles, precooked, testCacheDir } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

interface PluginShape {
  config?: (userConfig?: Record<string, unknown>) => Record<string, unknown> | undefined;
}

const baseBundles = [
  {
    name: "source-maps-test",
    entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
  },
];

/** The prologue's install call, or undefined when the artifact carries no remap. */
async function installCall(sourceMaps: unknown, target?: "node" | "browser"): Promise<boolean | undefined> {
  // Its own cache dir: the `.map` test below asserts on directory contents, and these builds emit maps.
  await using handle = definePrecookedBundles(
    [{ name: "sm", entries: { "@precooked-fixtures/hello-pkg": fixtureEntry }, watch: false }],
    { sourceMaps: sourceMaps as never, cacheDir: path.join(testCacheDir(), `install-${String(sourceMaps)}-${target}`) }
  );
  const built = await handle.resolve("sm", target);
  // Minified output, so the argument is `!0`/`!1` rather than a keyword.
  const arg = readFileSync(built.file, "utf8").match(
    /installPrecookedSourceMaps as (\w+)[\s\S]*?\1\((!0|!1|true|false)\)/
  )?.[2];
  return arg === undefined ? undefined : arg === "!0" || arg === "true";
}

describe("vite-plugin-precooked: sourceMaps option", () => {
  test("the plugin contributes no setupFiles and no define, whatever the mode", () => {
    for (const sourceMaps of [undefined, true, "internal", "all-external"] as const) {
      const plugin = precooked({ bundles: baseBundles, ...(sourceMaps === undefined ? {} : { sourceMaps }) });
      const cfg = (plugin as PluginShape).config?.() as { test?: { setupFiles?: unknown }; define?: unknown };
      expect(cfg?.define, `define for ${String(sourceMaps)}`).toBeUndefined();
      expect(cfg?.test?.setupFiles, `setupFiles for ${String(sourceMaps)}`).toBeUndefined();
    }
  });

  test('default ("internal"): the node artifact installs the remap, targeted at its own frames', async () => {
    expect(await installCall(undefined)).toBe(false);
  });

  test('"all-external": the node artifact installs the remap in all-frames mode', async () => {
    expect(await installCall("all-external")).toBe(true);
  });

  test("true is an alias for internal", async () => {
    expect(await installCall(true)).toBe(false);
  });

  test('false / "none": the artifact installs nothing', async () => {
    expect(await installCall(false)).toBeUndefined();
    expect(await installCall("none")).toBeUndefined();
  });

  test("a browser artifact never installs it — the remap is node-only", async () => {
    // `createRequire`/`process`/`prepareStackTrace` do not exist there, and a static import of the
    // installer would be resolved eagerly, so the prologue must be absent rather than guarded.
    expect(await installCall("all-external", "browser")).toBeUndefined();
  });

  test("false: also suppresses .map emission, not just the remap", async () => {
    // Regression: the plugin's `sourceMaps` used to feed only the setup-file
    // decision and never reached the build, so `false` still wrote maps to disk
    // — and a handle emitting maps could be paired with a plugin that skipped
    // the remap, silently losing it.
    const cacheDir = testCacheDir();
    const plugin = precooked({
      bundles: [{ name: "sm-off", entries: { "@precooked-fixtures/hello-pkg": fixtureEntry }, watch: false }],
      sourceMaps: false,
      cacheDir,
    });
    await plugin.resolveId?.handler("@precooked-fixtures/hello-pkg");
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".map"))).toEqual([]);
  });

  test("a single bundle asking for remap decides the mode for the whole handle", async () => {
    // The remap is installed once per realm, so the handle reports the strongest mode any bundle asks
    // for — a per-bundle opt-in used to be invisible to the plugin.
    await using handle = definePrecookedBundles(
      [
        { name: "quiet", entries: { a: fixtureEntry }, sourceMaps: "none", watch: false },
        { name: "loud", entries: { b: fixtureEntry }, sourceMaps: "all-external", watch: false },
      ],
      { cacheDir: testCacheDir() }
    );
    expect(handle.sourceMapsMode).toBe("all-external");
  });

  test('"all-external": process.env.PRECOOKED_REMAP_ALL is NOT mutated', () => {
    // The migration removed the env-var IPC channel; if anyone ever
    // re-introduces a `process.env.PRECOOKED_REMAP_ALL = "1"` they'd
    // pollute global state and silently affect other tests in the
    // same process.
    delete process.env.PRECOOKED_REMAP_ALL;
    const before = process.env.PRECOOKED_REMAP_ALL;
    const plugin = precooked({ bundles: baseBundles, sourceMaps: "all-external" }) as PluginShape;
    plugin.config?.();
    expect(process.env.PRECOOKED_REMAP_ALL).toBe(before);
  });
});
