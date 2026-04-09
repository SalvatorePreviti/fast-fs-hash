import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { eventTypes, FuseEvent } from "../packages/vite-plugin-fuse/src/index";
import { FusedPackage } from "../packages/vite-plugin-fuse/src/core/FusedPackage";
import {
  assertDefined,
  createPlugin as baseCreatePlugin,
  fileExists,
  getCacheFile,
  getCode,
  SIMPLE_PKG_DIR,
  simplePkg,
  TEST_ROOT,
  TMP_DIR,
} from "./helpers";

describe("build-multi-entry", () => {
  const CACHE_DIR = path.join(TMP_DIR, "multi-entry");

  function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
    return baseCreatePlugin({ outDir: CACHE_DIR, ...opts });
  }

  describe("Multiple entry points", () => {
    beforeAll(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
      expect(existsSync(path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts"))).toBe(true);
      expect(existsSync(path.join(SIMPLE_PKG_DIR, "src", "utils.mjs"))).toBe(true);
      expect(existsSync(path.join(SIMPLE_PKG_DIR, "src", "text.mjs"))).toBe(true);
    });

    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("merges exports from multiple entry points into a single bundle", async () => {
      const mathEntry = path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts");
      const utilsEntry = path.join(SIMPLE_PKG_DIR, "src", "utils.mjs");
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          new FusedPackage({
            name: "multi-entry",
            subpaths: false,
            entryPoint: [mathEntry, utilsEntry],
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const resolved = assertDefined(await plugin.resolveImport("multi-entry")) as string;
      expect(typeof resolved).toBe("string");

      expect(fileExists(getCacheFile(plugin))).toBe(true);

      const content = getCode(plugin);
      // Exports from math.mts
      expect(content).toContain("add");
      expect(content).toContain("multiply");
      // Exports from utils.mjs
      expect(content).toContain("capitalize");
      expect(content).toContain("lowercase");
    }, 30_000);

    it("single-element array behaves like a string entryPoint", async () => {
      const mathEntry = path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts");
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          new FusedPackage({
            name: "single-array",
            subpaths: false,
            entryPoint: [mathEntry],
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const resolved = assertDefined(await plugin.resolveImport("single-array")) as string;
      expect(typeof resolved).toBe("string");

      expect(fileExists(getCacheFile(plugin))).toBe(true);

      const content = getCode(plugin);
      expect(content).toContain("add");
      expect(content).toContain("multiply");
    }, 30_000);

    it("stores the first entry as the primary entryPoint", () => {
      const mathEntry = path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts");
      const utilsEntry = path.join(SIMPLE_PKG_DIR, "src", "utils.mjs");
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          new FusedPackage({
            name: "ep-order",
            subpaths: false,
            entryPoint: [mathEntry, utilsEntry],
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg).toBeDefined();
      expect(pkg.entryPoint).toBe(mathEntry);
      expect(pkg.entryPoints).toEqual([mathEntry, utilsEntry]);
    });

    it("three entry points are merged into one bundle", async () => {
      const mathEntry = path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts");
      const utilsEntry = path.join(SIMPLE_PKG_DIR, "src", "utils.mjs");
      const textEntry = path.join(SIMPLE_PKG_DIR, "src", "text.mjs");
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          new FusedPackage({
            name: "triple-entry",
            subpaths: false,
            entryPoint: [mathEntry, utilsEntry, textEntry],
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("triple-entry")) as string;

      const content = getCode(plugin);
      // From math.mts
      expect(content).toContain("add");
      // From utils.mjs
      expect(content).toContain("capitalize");
      // From text.mjs
      expect(content).toContain("GREETING_TEXT");
    }, 30_000);

    it("logs an error for conflicting exports across entries", async () => {
      // Create a scenario with conflicting exports:
      // math.mts exports { add, multiply }
      // index.mjs also exports "add" (re-exported from math.mts)
      const mathEntry = path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts");
      const indexEntry = path.join(SIMPLE_PKG_DIR, "src", "index.mjs");

      type ConflictingExportEvent = InstanceType<typeof eventTypes.ConflictingExportEvent>;
      const conflictMessages: ConflictingExportEvent[] = [];
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          new FusedPackage({
            name: "conflict-pkg",
            subpaths: false,
            entryPoint: [mathEntry, indexEntry],
          }),
        ],
      });

      // Override logger.log to capture and suppress conflict messages
      const origLog = plugin.logger.log.bind(plugin.logger);
      plugin.logger.logLevel = "error";
      plugin.logger.log = (msg: FuseEvent) => {
        if (msg.key === "conflicting-export") {
          conflictMessages.push(msg as unknown as ConflictingExportEvent);
          return; // suppress stderr output
        }
        origLog(msg);
      };
      plugin.init(TEST_ROOT);

      await plugin.resolveImport("conflict-pkg");

      // Should have logged errors about conflicting "add" and "multiply"
      expect(conflictMessages.some((m) => m.exportName === "add")).toBe(true);
      expect(conflictMessages.some((m) => m.exportName === "multiply")).toBe(true);
      // Verify structured event fields
      const addConflict = conflictMessages.find((m) => m.exportName === "add");
      expect(addConflict).toBeDefined();
      expect(addConflict?.packageName).toBe("conflict-pkg");
      expect(addConflict?.level).toBe("error");
      expect(addConflict?.source1).toContain("math.mts");
      expect(addConflict?.source2).toContain("index.mjs");
    }, 30_000);

    it("works with subpaths: true on multi-entry packages", async () => {
      const mathEntry = path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts");
      const utilsEntry = path.join(SIMPLE_PKG_DIR, "src", "utils.mjs");
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          new FusedPackage({
            name: "multi-sub",
            subpaths: true,
            entryPoint: [mathEntry, utilsEntry],
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const main = assertDefined(await plugin.resolveImport("multi-sub")) as string;
      expect(main).toBe("virtual:vite-fuse:multi-sub");

      // Unknown subpaths fall back to main virtual proxy
      const sub = await plugin.resolveImport("multi-sub/something");
      expect(sub).toBe(main);

      const content = getCode(plugin);
      expect(content).toContain("add");
      expect(content).toContain("capitalize");
    }, 30_000);
  });

  describe("subpathsPackageExports option", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("subpaths: true without subpathsPackageExports creates only main entry proxy", () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [simplePkg({ subpathsPackageExports: false })],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg).toBeDefined();
      expect(pkg.subpathInfo).not.toBeNull();
      // Only the main entry subpath
      expect(pkg.subpathInfo?.subpaths.length).toBe(1);
      expect(pkg.subpathInfo?.subpaths[0].specifier).toBe("simple-pkg");
    });

    it("subpaths: true without subpathsPackageExports resolves unknown subpaths to main", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [simplePkg({ subpathsPackageExports: false })],
      });
      plugin.init(TEST_ROOT);

      const main = await plugin.resolveImport("simple-pkg");
      expect(main).toBe("virtual:vite-fuse:simple-pkg");

      // ./utils is in package.json exports, but subpathsPackageExports is false
      // so it falls back to the main virtual proxy
      const utils = await plugin.resolveImport("simple-pkg/utils");
      expect(utils).toBe(main);
    }, 30_000);

    it("subpaths: true with subpathsPackageExports: true discovers subpath exports", () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [simplePkg({ subpathsPackageExports: true })],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg).toBeDefined();
      expect(pkg.subpathInfo).not.toBeNull();
      // Should have discovered multiple subpaths from package.json exports
      expect(pkg.subpathInfo?.subpaths.length).toBeGreaterThan(1);
      const specifiers = pkg.subpathInfo?.subpaths.map((s) => s.specifier);
      expect(specifiers).toContain("simple-pkg");
      expect(specifiers).toContain("simple-pkg/utils");
      expect(specifiers).toContain("simple-pkg/math");
    });

    it("subpaths: string[] always reads exports field regardless of subpathsPackageExports", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          simplePkg({
            subpaths: ["utils", "math"],
            subpathsPackageExports: false, // should be ignored for string[]
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg).toBeDefined();
      expect(pkg.subpathInfo).not.toBeNull();

      // Should have discovered the filtered subpaths from the exports field
      const specifiers = pkg.subpathInfo?.subpaths.map((s) => s.specifier);
      expect(specifiers).toContain("simple-pkg");
      expect(specifiers).toContain("simple-pkg/utils");
      expect(specifiers).toContain("simple-pkg/math");

      // Resolves specific subpaths
      const utils = await plugin.resolveImport("simple-pkg/utils");
      expect(utils).toBe("virtual:vite-fuse:simple-pkg/utils");
    }, 30_000);

    it("subpaths: false ignores subpathsPackageExports entirely", () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          simplePkg({
            subpaths: false,
            subpathsPackageExports: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg).toBeDefined();
      // No subpath info when subpaths is false
      expect(pkg.subpathInfo).toBeNull();
    });

    it("subpathsPackageExports defaults to false when omitted", () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: true,
            // subpathsPackageExports not specified → defaults to false
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg).toBeDefined();
      expect(pkg.subpathInfo).not.toBeNull();
      // Only main entry proxy — exports field not read
      expect(pkg.subpathInfo?.subpaths.length).toBe(1);
    });
  });
});
