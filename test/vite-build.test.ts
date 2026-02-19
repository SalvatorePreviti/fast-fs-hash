/**
 * Integration tests for the plugin with Vite's real `build()` API.
 *
 * These tests exercise the full Vite build lifecycle — config hooks,
 * configResolved, resolveId, load — with no mocking or faking.
 */

import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "vite";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ViteFuse } from "../packages/vite-plugin-fuse/src/index";
import { SIMPLE_PKG_DIR, simplePkg, TEST_ROOT, TMP_DIR } from "./helpers";

const CACHE_DIR = path.join(TMP_DIR, "integration-build");

const ENTRY_FILE = path.join(TMP_DIR, "vite-build-entry.mjs");
const ENTRY_CODE = `export { add, greet, VERSION } from "simple-pkg";\n`;

const INVALIDATION_GLOBS = [path.join(SIMPLE_PKG_DIR, "**")];

function testFuse(opts: ConstructorParameters<typeof ViteFuse>[0]): ViteFuse {
  return new ViteFuse({ cacheInvalidationGlobs: INVALIDATION_GLOBS, ...opts });
}

function writeEntry(code = ENTRY_CODE): void {
  writeFileSync(ENTRY_FILE, code, "utf8");
}

function cleanUp(): void {
  rmSync(CACHE_DIR, { recursive: true, force: true });
  rmSync(ENTRY_FILE, { force: true });
}

describe("Real Vite build lifecycle", () => {
  beforeAll(cleanUp);

  beforeEach(() => {
    cleanUp();
    writeEntry();
  });

  afterEach(cleanUp);

  it("builds through the full Vite plugin pipeline", async () => {
    const hookLog: string[] = [];
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });
    pb.onBuildStart = (pkg) => {
      hookLog.push(`start:${pkg.name}`);
    };
    pb.onBuildEnd = (pkg) => {
      hookLog.push(`end:${pkg.name}`);
      expect(pkg.bundleResult?.bundleSize).toBeGreaterThan(0);
      expect(pkg.bundleResult?.moduleCount).toBeGreaterThan(0);
    };

    const result = await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      build: {
        write: false,
        rollupOptions: { input: ENTRY_FILE, preserveEntrySignatures: "exports-only" },
      },
    });

    expect(pb.root).toBe(TEST_ROOT);
    expect(pb.resolvedConfig).toBeDefined();
    expect(pb.resolvedConfig?.command).toBe("build");
    expect(pb.watchMode).toBe(false);

    const cacheFile = path.join(CACHE_DIR, "simple-pkg.mjs.fuse");
    expect(existsSync(cacheFile)).toBe(true);

    const content = pb.packages[0].bundleResult?.loadResult?.code ?? "";
    expect(content).toContain("add");
    expect(content).toContain("greet");

    expect(hookLog).toEqual(["start:simple-pkg", "end:simple-pkg"]);

    const output = Array.isArray(result) ? result[0] : result;
    if ("output" in output) {
      const chunk = output.output.find((o: { type: string }) => o.type === "chunk") as { code: string } | undefined;
      expect(chunk).toBeDefined();
      expect(chunk?.code).toContain("add");
      expect(chunk?.code).toContain("greet");
    }
  }, 30_000);

  it("config hook strips conflicting aliases", async () => {
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      resolve: {
        alias: [
          { find: "simple-pkg", replacement: "/wrong/path" },
          { find: "other-pkg", replacement: "/other" },
        ],
      },
      build: { write: false, rollupOptions: { input: ENTRY_FILE } },
    });

    expect(existsSync(path.join(CACHE_DIR, "simple-pkg.mjs.fuse"))).toBe(true);
  }, 30_000);

  it("config hook strips record-style aliases", async () => {
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      resolve: { alias: { "simple-pkg": "/wrong/path", keep: "/keep" } },
      build: { write: false, rollupOptions: { input: ENTRY_FILE } },
    });

    expect(existsSync(path.join(CACHE_DIR, "simple-pkg.mjs.fuse"))).toBe(true);
  }, 30_000);

  it("produces sourcemap by default", async () => {
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      build: { write: false, rollupOptions: { input: ENTRY_FILE } },
    });

    const cacheFile = path.join(CACHE_DIR, "simple-pkg.mjs.fuse");
    expect(existsSync(cacheFile)).toBe(true);

    const rawMap = pb.packages[0].bundleResult?.loadResult?.map;
    expect(rawMap).toBeTruthy();
    const map = typeof rawMap === "string" ? JSON.parse(rawMap) : rawMap;
    expect(map.version).toBe(3);
    expect(Array.isArray(map.sources)).toBe(true);
  }, 30_000);

  it("sourcemap can be explicitly disabled via viteOptions", async () => {
    const pb = testFuse({
      packages: [simplePkg({ viteOptions: { build: { sourcemap: false } } })],
      outDir: CACHE_DIR,
    });

    await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      build: { write: false, rollupOptions: { input: ENTRY_FILE } },
    });

    const cacheFile = path.join(CACHE_DIR, "simple-pkg.mjs.fuse");
    expect(existsSync(cacheFile)).toBe(true);
    expect(pb.packages[0].bundleResult?.loadResult?.map).toBeFalsy();
  }, 30_000);

  it("disabled plugin does not interfere with build", async () => {
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
      disabled: true,
    });

    writeEntry(`export const DISABLED = true;\n`);

    await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      build: { write: false, rollupOptions: { input: ENTRY_FILE } },
    });

    expect(existsSync(path.join(CACHE_DIR, "simple-pkg.mjs.fuse"))).toBe(false);
  }, 30_000);

  it("inherits mode from real Vite build config", async () => {
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      mode: "production",
      plugins: [pb.plugin],
      build: { write: false, rollupOptions: { input: ENTRY_FILE } },
    });

    expect(pb.resolvedConfig?.mode).toBe("production");
    expect(existsSync(path.join(CACHE_DIR, "simple-pkg.mjs.fuse"))).toBe(true);
  }, 30_000);

  it("virtualize mode works through real Vite build", async () => {
    // Use greet.mjs as entry — it's self-contained with no imports.
    const greetEntry = path.join(SIMPLE_PKG_DIR, "src", "greet.mjs");
    writeEntry(`export { greet } from "greet-virt-build";\n`);

    const pb = testFuse({
      packages: [
        {
          name: "greet-virt-build",
          entryPoint: greetEntry,
          subpaths: false,
          mode: "virtualize",
        },
      ],
      outDir: CACHE_DIR,
    });

    const result = await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      build: {
        write: false,
        rollupOptions: { input: ENTRY_FILE, preserveEntrySignatures: "exports-only" },
      },
    });

    // Plugin should have resolved and loaded the virtualized code
    const pkg = pb.packages[0];
    expect(pkg.bundled).toBe(false);
    expect(pkg.bundleResult?.loadResult?.code).toContain("greet");

    // No .fuse cache file should exist for virtualized packages
    expect(existsSync(path.join(CACHE_DIR, "greet-virt-build.mjs.fuse"))).toBe(false);

    const output = Array.isArray(result) ? result[0] : result;
    if ("output" in output) {
      const chunk = output.output.find((o: { type: string }) => o.type === "chunk") as { code: string } | undefined;
      expect(chunk).toBeDefined();
      expect(chunk?.code).toContain("greet");
    }
  }, 30_000);

  it("does not inherit host plugins into inner package build", async () => {
    // Ensure the inner Vite build for the package does NOT receive
    // the host's plugins (like @vitejs/plugin-react). Only the
    // explicitly configured internal plugins should run.
    const hookLog: string[] = [];
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });
    pb.onBuildEnd = () => {
      hookLog.push("build-end");
    };

    // Add a custom plugin to the HOST build with a unique name.
    // It should NOT appear in the inner package build.
    const hostPluginTransformCalls: string[] = [];
    await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [
        {
          name: "test-host-spy",
          transform(_code, id) {
            if (id.includes("simple-pkg")) {
              hostPluginTransformCalls.push(id);
            }
            return null;
          },
        },
        pb.plugin,
      ],
      build: {
        write: false,
        rollupOptions: { input: ENTRY_FILE, preserveEntrySignatures: "exports-only" },
      },
    });

    // The inner build should have completed successfully
    expect(hookLog).toContain("build-end");

    // The host spy plugin should NOT have been called for simple-pkg's
    // internal source files — it only sees the HOST build's modules.
    // The HOST build sees simple-pkg's bundled output (entry file), not
    // internal source files like "src/folder/math.mts".
    const internalFiles = hostPluginTransformCalls.filter((id) => id.includes("src/folder/"));
    expect(internalFiles).toHaveLength(0);
  }, 30_000);
});
