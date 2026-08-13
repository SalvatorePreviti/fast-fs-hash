/**
 * The plugin's `sourceMaps` option drives two independent things:
 *
 *   1. The worker-side stack-trace remap: vite's `define` substitutes
 *      `__PRECOOKED_REMAP_ALL__` to the literal `"true"` in the setup
 *      file (`packages/vite-plugin-precooked/src/setup-source-maps.mjs`)
 *      when (and only when) the user picks `"all-external"`.
 *   2. Whether the setup file is even emitted in `test.setupFiles` —
 *      `false`/`"none"` skips it entirely so vitest workers don't pay
 *      the install cost.
 *
 * Two layers of test coverage:
 *
 *   1. White-box: invoke the plugin's `config()` hook directly and
 *      check the returned shape.
 *   2. Black-box (end-to-end): spin up a vite dev server with the
 *      plugin and ask it to transform the setup file via SSR (the
 *      path vitest uses for setup files in node workers).
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { createServer } from "vite";
import { describe, expect, test } from "vitest";
import { precooked, testCacheDir } from "./_precooked.ts";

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

describe("vite-plugin-precooked: sourceMaps option", () => {
  test('"all-external": config() returns define with __PRECOOKED_REMAP_ALL__ = "true"', () => {
    const plugin = precooked({ bundles: baseBundles, sourceMaps: "all-external" }) as PluginShape;
    const cfg = plugin.config?.();
    expect(cfg).toBeDefined();
    expect(cfg?.define).toEqual({ __PRECOOKED_REMAP_ALL__: "true" });
  });

  test('default ("internal"): config() does NOT include a define, but DOES include the setup file', () => {
    const plugin = precooked({ bundles: baseBundles }) as PluginShape;
    const cfg = plugin.config?.() as { test: { setupFiles: string[] }; define?: Record<string, string> };
    expect(cfg.define).toBeUndefined();
    expect(cfg.test.setupFiles).toHaveLength(1);
    expect(cfg.test.setupFiles[0]).toMatch(/setup-source-maps\.mjs$/);
  });

  test('"internal" (explicit): same as default — setup file emitted, no define', () => {
    const plugin = precooked({ bundles: baseBundles, sourceMaps: "internal" }) as PluginShape;
    const cfg = plugin.config?.() as { test: { setupFiles: string[] }; define?: Record<string, string> };
    expect(cfg.define).toBeUndefined();
    expect(cfg.test.setupFiles).toHaveLength(1);
  });

  test("true (alias for internal): same as default", () => {
    const plugin = precooked({ bundles: baseBundles, sourceMaps: true }) as PluginShape;
    const cfg = plugin.config?.() as { test: { setupFiles: string[] }; define?: Record<string, string> };
    expect(cfg.define).toBeUndefined();
    expect(cfg.test.setupFiles).toHaveLength(1);
  });

  test("false: setup file is NOT emitted, no define, no remap installed", () => {
    const plugin = precooked({ bundles: baseBundles, sourceMaps: false }) as PluginShape;
    const cfg = plugin.config?.() as { test?: { setupFiles?: string[] }; define?: Record<string, string> };
    expect(cfg.define).toBeUndefined();
    // Either `test` is absent or `test.setupFiles` is absent — both shapes
    // mean "no setup file was emitted." Asserting the behavior rather than
    // a specific shape keeps this test robust to plugin-config refactors.
    expect(cfg.test?.setupFiles).toBeUndefined();
  });

  test('"none" (alias for false): setup file is NOT emitted, no define', () => {
    const plugin = precooked({ bundles: baseBundles, sourceMaps: "none" }) as PluginShape;
    const cfg = plugin.config?.() as { test?: { setupFiles?: string[] }; define?: Record<string, string> };
    expect(cfg.define).toBeUndefined();
    expect(cfg.test?.setupFiles).toBeUndefined();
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

  test("a single bundle asking for remap installs the setup file for the whole handle", () => {
    // The remap is installed once per process, so the handle reports the
    // strongest mode any bundle asks for — a per-bundle opt-in used to be
    // invisible to the plugin.
    const plugin = precooked({
      bundles: [
        { name: "quiet", entries: { a: fixtureEntry }, sourceMaps: "none" },
        { name: "loud", entries: { b: fixtureEntry }, sourceMaps: "all-external" },
      ],
    }) as PluginShape;
    const cfg = plugin.config?.() as { test: { setupFiles: string[] }; define?: Record<string, string> };
    expect(cfg.test.setupFiles).toHaveLength(1);
    expect(cfg.define).toEqual({ __PRECOOKED_REMAP_ALL__: "true" });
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

  // ── Black-box: drive vite's actual transform pipeline ────────────────
  //
  // Vitest loads setup files through vite's SSR transform path (node
  // workers, not browser). `transformRequest(file, { ssr: true })`
  // exercises that exact path. The browser path does NOT apply
  // `define` to plain `.mjs` files — only the SSR path does — so this
  // is the pipeline that matters.

  test('"all-external": SSR transform substitutes __PRECOOKED_REMAP_ALL__ → true in the REMAP_ALL assignment', async () => {
    const plugin = precooked({ bundles: baseBundles, sourceMaps: "all-external" }) as PluginShape & {
      name: string;
    };
    const cfg = plugin.config?.() as { test: { setupFiles: string[] } };
    const setupFilePath = cfg.test.setupFiles[0] as string;

    const server = await createServer({
      configFile: false,
      root: path.resolve(import.meta.dirname, "fixtures"),
      plugins: [plugin],
      logLevel: "silent",
    });
    try {
      const result = await server.transformRequest(setupFilePath, { ssr: true });
      expect(result).not.toBeNull();
      const code = result?.code as string;
      const remapAllLine = code.split("\n").find((l) => /^const REMAP_ALL\s*=/.test(l));
      expect(remapAllLine, "expected `const REMAP_ALL = …` line in transformed output").toBeDefined();
      expect(remapAllLine).not.toMatch(/__PRECOOKED_REMAP_ALL__/);
      expect(remapAllLine).toMatch(/typeof\s+true\s*!==\s*["']undefined["']\s*&&\s*true/);
    } finally {
      await server.close();
    }
  });

  test('"internal" (default): SSR transform leaves the identifier intact, runtime guard handles it', async () => {
    const plugin = precooked({ bundles: baseBundles }) as PluginShape & { name: string };
    const cfg = plugin.config?.() as { test: { setupFiles: string[] } };
    const setupFilePath = cfg.test.setupFiles[0] as string;

    const server = await createServer({
      configFile: false,
      root: path.resolve(import.meta.dirname, "fixtures"),
      plugins: [plugin],
      logLevel: "silent",
    });
    try {
      const result = await server.transformRequest(setupFilePath, { ssr: true });
      expect(result).not.toBeNull();
      const code = result?.code as string;
      // Without `define`, the identifier survives the transform. The
      // setup file's `typeof __PRECOOKED_REMAP_ALL__ !== "undefined"`
      // guard catches it at runtime — `typeof` on an undeclared
      // identifier is the only safe way to test for absence in
      // strict mode.
      const remapAllLine = code.split("\n").find((l) => /^const REMAP_ALL\s*=/.test(l));
      expect(remapAllLine).toBeDefined();
      expect(remapAllLine).toMatch(/typeof\s+__PRECOOKED_REMAP_ALL__/);
    } finally {
      await server.close();
    }
  });
});
