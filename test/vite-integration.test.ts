/**
 * Integration tests using Vite's real build/server APIs.
 *
 * These tests exercise the plugin through the genuine Vite lifecycle —
 * config hooks, configResolved, resolveId, load, createServer — with no
 * mocking or faking of Vite internals.
 */

import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import type { ViteDevServer } from "vite";
import { build, createServer } from "vite";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ViteFuse } from "../packages/vite-plugin-fuse/src/index";
import { SIMPLE_PKG_DIR, simplePkg, TEST_ROOT, TMP_DIR } from "./helpers";

const CACHE_DIR = path.join(TMP_DIR, "integration");

/**
 * Temp entry file that imports the bundled package.
 * Vite processes this file during build/SSR → triggers our plugin's resolveId → load.
 */
const ENTRY_FILE = path.join(TMP_DIR, "vite-integration-entry.mjs");
const ENTRY_CODE = `export { add, greet, VERSION } from "simple-pkg";\n`;

/** Invalidation globs — watches the simple-pkg fixture source. */
const INVALIDATION_GLOBS = [path.join(SIMPLE_PKG_DIR, "**")];

/** Creates a ViteFuse instance with default cacheInvalidationGlobs for fixtures. */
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

// ── Real Vite build() ────────────────────────────────────────────────────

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

    // configResolved was invoked by Vite — plugin is fully initialised
    expect(pb.root).toBe(TEST_ROOT);
    expect(pb.resolvedConfig).toBeDefined();
    expect(pb.resolvedConfig?.command).toBe("build");
    expect(pb.watchMode).toBe(false);

    // resolveId + load fired during the build — bundle exists
    const cacheFile = path.join(CACHE_DIR, "simple-pkg.mjs.fuse");
    expect(existsSync(cacheFile)).toBe(true);

    const content = pb.packages[0].bundleResult?.loadResult?.code ?? "";
    expect(content).toContain("add");
    expect(content).toContain("greet");

    // Hooks received the correct events
    expect(hookLog).toEqual(["start:simple-pkg", "end:simple-pkg"]);

    // Vite's build output should contain the re-exported symbols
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

    // A user alias that shadows "simple-pkg" should be removed by the plugin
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

    // Build an entry that does NOT import simple-pkg so it succeeds even
    // though the plugin is disabled (resolveId returns null → no interception).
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
});

// ── Real Vite createServer() ─────────────────────────────────────────────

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
      packages: [simplePkg()],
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

    // ssrLoadModule goes through the full resolveId → load pipeline
    const mod = await server.ssrLoadModule(ENTRY_FILE);
    expect(mod.add(2, 3)).toBe(5);
    expect(mod.greet("vite")).toBe("Hello, vite!");
    expect(mod.VERSION).toBe("1.0.0");

    // Lifecycle hooks fired
    expect(hookLog).toContain("start:simple-pkg");
    expect(hookLog).toContain("end:simple-pkg");

    // Plugin is in serve/watch mode
    expect(pb.resolvedConfig?.command).toBe("serve");
    expect(pb.watchMode).toBe(true);
  }, 30_000);

  it("multiple packages resolve through server", async () => {
    writeEntry(`export { add } from "simple-pkg";\nexport { add as mathAdd } from "simple-math";\n`);

    const pb = testFuse({
      packages: [
        simplePkg(),
        { name: "simple-math", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts") },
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
    // Both "simple-pkg" and "simple-pkg/utils" should resolve to the same outfile
    writeEntry(
      `import { add } from "simple-pkg";\nimport { capitalize } from "simple-pkg/utils";\nexport { add, capitalize };\n`
    );

    const pb = testFuse({
      packages: [simplePkg()],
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
      packages: [simplePkg()],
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

    // dispose is safe to call (tears down watchers/packages)
    expect(() => pb.dispose()).not.toThrow();

    // Server close should also succeed
    await server.close();
    server = undefined;
  }, 30_000);

  it("configureServer receives the real ViteDevServer", async () => {
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      server: { middlewareMode: true },
    });

    // The plugin stores the server reference via configureServer hook
    // Verify it has access to the watcher (used for watch mode HMR)
    expect(server.watcher).toBeDefined();
  }, 30_000);

  it("query suffix (?raw) is preserved through resolveId", async () => {
    // Importing "simple-pkg?raw" should resolve to outfile?raw, so Vite's
    // asset plugin returns the file's raw text instead of module exports.
    writeEntry(`import raw from "simple-pkg?raw";\nexport { raw };\n`);

    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
      writeOutFiles: true,
    });

    server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [pb.plugin],
      server: { middlewareMode: true },
    });

    const mod = await server.ssrLoadModule(ENTRY_FILE);
    // ?raw returns the raw source text of the bundled file as a string
    expect(typeof mod.raw).toBe("string");
    expect(mod.raw.length).toBeGreaterThan(0);
    // The raw content should contain the bundle's export statements
    expect(mod.raw).toContain("export");
  }, 30_000);
});

// ── Compatibility with @vitejs/plugin-react ──────────────────────────────

describe("Compatibility with @vitejs/plugin-react", () => {
  const REACT_ENTRY = path.join(TMP_DIR, "react-compat-entry.mjs");

  beforeEach(() => {
    cleanUp();
    writeFileSync(REACT_ENTRY, `export { add, greet } from "simple-pkg";\n`, "utf8");
  });

  afterEach(() => {
    cleanUp();
    rmSync(REACT_ENTRY, { force: true });
  });

  it("builds successfully with @vitejs/plugin-react in the plugin chain", async () => {
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    const result = await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [react(), pb.plugin],
      build: {
        write: false,
        rollupOptions: { input: REACT_ENTRY, preserveEntrySignatures: "exports-only" },
      },
    });

    // Plugin resolved through the pipeline
    expect(pb.packages[0].bundleResult?.loadResult?.code).toContain("add");

    // Vite output was produced
    const output = Array.isArray(result) ? result[0] : result;
    if ("output" in output) {
      const chunk = output.output.find((o: { type: string }) => o.type === "chunk") as { code: string } | undefined;
      expect(chunk).toBeDefined();
      expect(chunk?.code).toContain("add");
    }
  }, 30_000);

  it("react plugin does not interfere with subpath proxy resolution", async () => {
    writeFileSync(
      REACT_ENTRY,
      `import { add } from "simple-pkg";\nimport { capitalize } from "simple-pkg/utils";\nexport { add, capitalize };\n`,
      "utf8"
    );

    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    const result = await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [react(), pb.plugin],
      build: {
        write: false,
        rollupOptions: { input: REACT_ENTRY, preserveEntrySignatures: "exports-only" },
      },
    });

    const output = Array.isArray(result) ? result[0] : result;
    if ("output" in output) {
      const chunk = output.output.find((o: { type: string }) => o.type === "chunk") as { code: string } | undefined;
      expect(chunk?.code).toContain("add");
      expect(chunk?.code).toContain("capitalize");
    }
  }, 30_000);

  it("ssrLoadModule works with both plugins in dev server mode", async () => {
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    const server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [react(), pb.plugin],
      server: { middlewareMode: true },
    });

    try {
      const mod = await server.ssrLoadModule(REACT_ENTRY);
      expect(mod.add(10, 20)).toBe(30);
      expect(mod.greet("react")).toBe("Hello, react!");
    } finally {
      await server.close();
    }
  }, 30_000);
});
