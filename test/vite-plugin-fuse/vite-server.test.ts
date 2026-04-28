/**
 * Integration tests for the plugin with Vite's real `createServer()` API.
 *
 * These tests exercise dev server SSR module loading, watch mode,
 * middleware mode, and server lifecycle hooks.
 */

import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ViteDevServer } from "vite";
import { createServer } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FusedPackage } from "../../packages/vite-plugin-fuse/src/fused-package/FusedPackage";
import { ViteFuse } from "../../packages/vite-plugin-fuse/src/index";
import { SIMPLE_PKG_DIR, simplePkg, TEST_ROOT, TMP_DIR } from "./helpers";

const CACHE_DIR = path.join(TMP_DIR, "integration-server");

const ENTRY_FILE = path.join(TMP_DIR, "vite-server-entry.mjs");
const ENTRY_CODE = `export { add, greet, VERSION } from "simple-pkg";\n`;

function testFuse(opts: ConstructorParameters<typeof ViteFuse>[0] & { outDir?: string; cache?: boolean }): ViteFuse {
  const { outDir, cache, ...rest } = opts;
  for (const b of rest.bundles ?? []) {
    b.silent = true;
    if (outDir) {
      b.options.outDir ??= outDir;
    }
    if (cache !== undefined) {
      b.options.cache ??= cache;
    }
  }
  return new ViteFuse(rest);
}

function writeEntry(code = ENTRY_CODE): void {
  writeFileSync(ENTRY_FILE, code, "utf8");
}

function cleanUp(): void {
  rmSync(CACHE_DIR, { recursive: true, force: true });
  rmSync(ENTRY_FILE, { force: true });
}

describe("Real Vite dev server", () => {
  let server: ViteDevServer | undefined;

  beforeEach(() => {
    cleanUp();
    writeEntry();
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = undefined;
    }
    cleanUp();
  });

  it("ssrLoadModule resolves through plugin pipeline", async () => {
    const hookLog: string[] = [];
    const pb = testFuse({
      bundles: [simplePkg()],
      outDir: CACHE_DIR,
    });
    pb.onBuildStart = (pkg) => {
      hookLog.push(`start:${pkg.name}`);
    };
    pb.onBuildEnd = (pkg) => {
      hookLog.push(`end:${pkg.name}`);
    };

    server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      server: { middlewareMode: true },
    });

    const mod = await server.ssrLoadModule(ENTRY_FILE);
    expect(mod.add(2, 3)).toBe(5);
    expect(mod.greet("vite")).toBe("Hello, vite!");
    expect(mod.VERSION).toBe("1.0.0");

    expect(hookLog).toContain("start:simple-pkg");
    expect(hookLog).toContain("end:simple-pkg");

    // Package built successfully through the dev server pipeline
    expect(pb.packages[0].built).toBe(true);
  }, 30_000);

  it("multiple packages resolve through server", async () => {
    writeEntry(`export { add } from "simple-pkg";\nexport { add as mathAdd } from "simple-math";\n`);

    const pb = testFuse({
      bundles: [
        simplePkg(),
        new FusedPackage({
          name: "simple-math",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts"),
        }),
      ],
      outDir: CACHE_DIR,
    });

    server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      server: { middlewareMode: true },
    });

    const mod = await server.ssrLoadModule(ENTRY_FILE);
    expect(mod.add(1, 2)).toBe(3);
    expect(mod.mathAdd(4, 5)).toBe(9);
  }, 30_000);

  it("subpath imports resolve to the same bundle", async () => {
    writeEntry(
      `import { add } from "simple-pkg";\nimport { capitalize } from "simple-pkg/utils";\nexport { add, capitalize };\n`
    );

    const pb = testFuse({
      bundles: [simplePkg()],
      outDir: CACHE_DIR,
    });

    server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      server: { middlewareMode: true },
    });

    const mod = await server.ssrLoadModule(ENTRY_FILE);
    expect(mod.add(1, 2)).toBe(3);
    expect(mod.capitalize("hello")).toBe("Hello");
  }, 30_000);

  it("dispose cleans up after server close", async () => {
    const pb = testFuse({
      bundles: [simplePkg()],
      outDir: CACHE_DIR,
    });

    server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      server: { middlewareMode: true },
    });

    await server.ssrLoadModule(ENTRY_FILE);

    expect(() => pb.dispose()).not.toThrow();

    await server.close();
    server = undefined;
  }, 30_000);

  it("configureServer receives the real ViteDevServer", async () => {
    const pb = testFuse({
      bundles: [simplePkg()],
      outDir: CACHE_DIR,
    });

    server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      server: { middlewareMode: true },
    });

    expect(server.watcher).toBeDefined();
  }, 30_000);

  it("query suffix (?raw) is preserved through resolveId", async () => {
    writeEntry(`import raw from "simple-pkg?raw";\nexport { raw };\n`);

    const pb = testFuse({
      bundles: [simplePkg({ writeOutFiles: true })],
      outDir: CACHE_DIR,
    });

    server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      server: { middlewareMode: true },
    });

    const mod = await server.ssrLoadModule(ENTRY_FILE);
    expect(typeof mod.raw).toBe("string");
    expect(mod.raw.length).toBeGreaterThan(0);
    expect(mod.raw).toContain("export");
  }, 30_000);

  it("virtualize mode works through real Vite dev server", async () => {
    // Use greet.mjs as entry — it's self-contained with no imports.
    const greetEntry = path.join(SIMPLE_PKG_DIR, "src", "greet.mjs");
    writeEntry(`export { greet } from "greet-virt-server";\n`);

    const pb = testFuse({
      bundles: [
        new FusedPackage({
          name: "greet-virt-server",
          entryPoint: greetEntry,
          subpaths: false,
          mode: "virtualize",
        }),
      ],
      outDir: CACHE_DIR,
    });

    server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      server: { middlewareMode: true },
    });

    const mod = await server.ssrLoadModule(ENTRY_FILE);
    expect(mod.greet("virtual")).toBe("Hello, virtual!");

    const pkg = pb.packages[0];
    expect(pkg.bundled).toBe(false);
  }, 30_000);

  it("virtualize mode resolves subpath imports via dev server", async () => {
    // Import only subpaths — avoid the main entry which transitively imports
    // .cts files that the host Vite can't process without extra config.
    writeEntry(
      `import { add } from "simple-pkg/math";\nimport { capitalize } from "simple-pkg/utils";\nexport { add, capitalize };\n`
    );

    const pb = testFuse({
      bundles: [simplePkg({ mode: "virtualize" })],
      outDir: CACHE_DIR,
    });

    server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      server: { middlewareMode: true },
    });

    const mod = await server.ssrLoadModule(ENTRY_FILE);
    expect(mod.add(3, 4)).toBe(7);
    expect(mod.capitalize("hello")).toBe("Hello");

    const pkg = pb.packages[0];
    expect(pkg.bundled).toBe(false);
    expect(pkg.subpaths.length).toBeGreaterThan(0);
  }, 30_000);
});
