import path from "node:path";
import { describe, expect, it } from "vitest";
import type { FuseEvent } from "../packages/vite-plugin-fuse/src/events";
import { FusedPackage } from "../packages/vite-plugin-fuse/src/core/FusedPackage";
import {
  assertDefined,
  createPlugin as baseCreatePlugin,
  SIMPLE_PKG_DIR,
  TEST_ROOT,
  TMP_DIR,
} from "./helpers";

const CJS_PKG_A_DIR = path.resolve(import.meta.dirname, "fixtures", "cjs-pkg-a");

describe("build-virtualize", () => {
  const CACHE_DIR = path.join(TMP_DIR, "virtualize");

  function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
    return baseCreatePlugin({ outDir: CACHE_DIR, ...opts });
  }

  describe("Virtualize mode — ESM entry", () => {
    it("resolves an ESM package in virtualize mode", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: false,
            mode: "virtualize",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const resolved = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      expect(resolved).toBe("virtual:vite-fuse-bundle:simple-pkg");

      // Load the virtualized code — runs a full build, output is bundled.
      const result = assertDefined(await plugin.loadBundle(resolved));
      expect(result.code).toContain("export");
      expect(result.code).toContain("add");
      expect(result.code).toContain("greet");
    }, 30_000);

    it("virtualized packages have an outFile but no cacheFile", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: false,
            mode: "virtualize",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg.bundled).toBe(false);
      // outFile is computed (needed by the build) but never written to disk.
      expect(pkg.outFile).toBeTruthy();
      expect(pkg.cacheFile).toBeNull();
      // ESM entry -> isCjsBundle is false.
      expect(pkg.isCjsBundle).toBe(false);
    }, 10_000);
  });

  describe("Virtualize mode — CJS entry", () => {
    it("resolves a CJS package in virtualize mode", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "cjs-pkg-a",
            entryPoint: path.join(CJS_PKG_A_DIR, "index.cjs"),
            subpaths: false,
            mode: "virtualize",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg.isCjsBundle).toBe(true);

      const resolved = assertDefined(await plugin.resolveImport("cjs-pkg-a")) as string;
      expect(resolved).toBe("virtual:vite-fuse-bundle:cjs-pkg-a");

      const result = assertDefined(await plugin.loadBundle(resolved));
      expect(result.code).toContain("add");
    }, 30_000);
  });

  describe("Virtualize mode — __dirname and __filename", () => {
    it("replaces __dirname and __filename via the build pipeline", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "cjs-pkg-a",
            entryPoint: path.join(CJS_PKG_A_DIR, "index.cjs"),
            subpaths: false,
            mode: "virtualize",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const resolved = assertDefined(await plugin.resolveImport("cjs-pkg-a")) as string;
      const result = assertDefined(await plugin.loadBundle(resolved));
      // In virtualize mode the package now runs through the full build
      // pipeline just like bundle mode. __dirname and __filename are replaced
      // with the original source directory/filename values (preservePaths
      // defaults to true for virtualized packages).
      const code = result.code;
      expect(code).toContain("getDirname");
      expect(code).toContain("getBasename");
      // The build output should have the dirname replaced with a string literal
      // pointing at the original cjs-pkg-a directory.
      expect(code).toContain(path.dirname(path.join(CJS_PKG_A_DIR, "index.cjs")));
    }, 30_000);
  });

  describe("Virtualize mode — subpath resolution", () => {
    it("virtualize mode resolves subpaths like bundle mode", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: true,
            subpathsPackageExports: true,
            mode: "virtualize",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg.bundled).toBe(false);
      // Subpath info should be resolved in virtualize mode.
      expect(pkg.subpathInfo).not.toBeNull();
      expect(pkg.subpathInfo?.subpathMap.has("simple-pkg/utils")).toBe(true);

      // Main import resolves to the subpath proxy virtual ID.
      const resolved = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      expect(resolved).toBe("virtual:vite-fuse:simple-pkg");
    }, 10_000);

    it("subpath imports in virtualize mode resolve to virtual proxy IDs", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: true,
            subpathsPackageExports: true,
            mode: "virtualize",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      // Main entry resolves to the subpath proxy virtual ID.
      const main = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      expect(main).toBe("virtual:vite-fuse:simple-pkg");

      // Subpath import resolves to its virtual proxy ID (same as bundle mode).
      const utils = assertDefined(await plugin.resolveImport("simple-pkg/utils")) as string;
      expect(utils).toBe("virtual:vite-fuse:simple-pkg/utils");

      // They should NOT be equal.
      expect(main).not.toBe(utils);
    }, 10_000);
  });

  describe("Virtualize mode — mixed with bundle mode", () => {
    it("can have both virtualized and bundled packages", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: false,
            mode: "virtualize",
          }),
          new FusedPackage({
            name: "cjs-pkg-a",
            entryPoint: path.join(CJS_PKG_A_DIR, "index.cjs"),
            subpaths: false,
            mode: "bundle",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const simplePkg = plugin.packages[0];
      const cjsPkg = plugin.packages[1];

      expect(simplePkg.bundled).toBe(false);
      expect(simplePkg.outFile).toBeTruthy();
      expect(simplePkg.cacheFile).toBeNull();
      expect(cjsPkg.bundled).toBe(true);
      expect(cjsPkg.outFile).not.toBe("");

      // Both resolve correctly.
      const simpleResolved = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const cjsResolved = assertDefined(await plugin.resolveImport("cjs-pkg-a")) as string;
      expect(simpleResolved).not.toBe(cjsResolved);

      // The virtualized one serves bundled code (built in-memory).
      const simpleResult = assertDefined(await plugin.loadBundle(simpleResolved));
      expect(simpleResult.code).toContain("export");

      // The bundled one also goes through Vite build.
      const cjsResult = assertDefined(await plugin.loadBundle(cjsResolved));
      expect(cjsResult.code).toContain("add");
    }, 30_000);
  });

  describe("Virtualize mode — format is respected", () => {
    it("explicit format option is honoured in virtualize mode", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: false,
            mode: "virtualize",
            format: "cjs",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      // Explicit format: "cjs" is honoured — isCjsBundle is true.
      expect(pkg.isCjsBundle).toBe(true);
      expect(pkg.bundled).toBe(false);
    }, 10_000);
  });

  describe("Virtualize mode — bundleResult stats", () => {
    it("bundleResult has correct stats for virtualized package", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: false,
            mode: "virtualize",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const resolved = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      await plugin.loadBundle(resolved);

      const pkg = plugin.packages[0];
      const br = assertDefined(pkg.bundleResult);
      // The build processes the full module tree — moduleCount > 1.
      expect(br.moduleCount).toBeGreaterThan(1);
      expect(br.bundleSize).toBeGreaterThan(0);
      expect(br.loadResult).toBeTruthy();
    }, 30_000);
  });

  describe("Virtualize mode — events", () => {
    it("emits BundleLoadedEvent with correct metadata", async () => {
      const events: FuseEvent[] = [];
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: false,
            mode: "virtualize",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      pkg.onEvent = (e) => events.push(e);

      const resolved = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      await plugin.loadBundle(resolved);

      // A BundleLoadedEvent should have been emitted.
      const loaded = events.find((e) => e.key === "bundle-loaded");
      expect(loaded).toBeDefined();
      if (!loaded) {
        throw new Error("unreachable");
      }
      expect(loaded.level).toBe("info");

      // The event carries build metadata.
      const detail = loaded as FuseEvent & {
        fromCache: boolean;
        moduleCount: number;
        bundleSize: number;
        buildTimeMs: number;
      };
      expect(detail.fromCache).toBe(false);
      expect(detail.moduleCount).toBeGreaterThan(1);
      expect(detail.bundleSize).toBeGreaterThan(0);
      expect(detail.buildTimeMs).toBeGreaterThan(0);

      // Virtualized packages must never use cache.
      expect(pkg.cacheFile).toBeNull();
    }, 30_000);

    it("preservePaths defaults to true for virtualized packages", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: false,
            mode: "virtualize",
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg.preservePaths).toBe(true);

      // Bundle mode defaults preservePaths to false.
      const pluginBundle = createPlugin({
        bundles: [
          new FusedPackage({
            name: "simple-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: false,
            mode: "bundle",
          }),
        ],
      });
      pluginBundle.init(TEST_ROOT);
      expect(pluginBundle.packages[0].preservePaths).toBe(false);
    }, 10_000);
  });
});
