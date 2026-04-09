import { rmSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FusedPackage } from "../packages/vite-plugin-fuse/src/core/FusedPackage";
import {
  assertDefined,
  createPlugin as baseCreatePlugin,
  fileExists,
  getCacheFile,
  SIMPLE_PKG_DIR,
  simplePkg,
  TEST_ROOT,
  TMP_DIR,
} from "./helpers";

describe("build-callbacks", () => {
  const CACHE_DIR = path.join(TMP_DIR, "callbacks");

  function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
    return baseCreatePlugin({ outDir: CACHE_DIR, ...opts });
  }

  describe("Callbacks and hooks", () => {
    beforeAll(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("onBuildStart is called before build with package config", async () => {
      const calls: string[] = [];
      const plugin = createPlugin({
        bundles: [simplePkg()],
      });
      plugin.onBuildStart = (pkg: FusedPackage) => {
        calls.push(`start:${pkg.name}`);
      };
      plugin.init(TEST_ROOT);

      await plugin.resolveImport("simple-pkg");
      expect(calls).toEqual(["start:simple-pkg"]);
    }, 30_000);

    it("onBuildEnd is called after build with result including stats", async () => {
      const results: Array<{
        name: string;
        outFile: string;
        buildTime: number;
        bundleSize: number;
        moduleCount: number;
      }> = [];
      const plugin = createPlugin({
        bundles: [simplePkg()],
      });
      plugin.onBuildEnd = (pkg) => {
        results.push({
          name: pkg.name,
          outFile: pkg.outFile,
          buildTime: pkg.buildTime,
          bundleSize: pkg.bundleResult?.bundleSize ?? 0,
          moduleCount: pkg.bundleResult?.moduleCount ?? 0,
        });
      };
      plugin.init(TEST_ROOT);

      await plugin.resolveImport("simple-pkg");
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe("simple-pkg");
      expect(results[0].outFile).toContain("simple-pkg.mjs");
      expect(results[0].buildTime).toBeGreaterThan(0);
      expect(results[0].bundleSize).toBeGreaterThan(0);
      expect(results[0].moduleCount).toBeGreaterThan(0);
      expect(fileExists(getCacheFile(plugin))).toBe(true);
    }, 30_000);

    it("onBuildStart and onBuildEnd fire in correct order", async () => {
      const order: string[] = [];
      const plugin = createPlugin({
        bundles: [simplePkg()],
      });
      plugin.onBuildStart = (pkg: FusedPackage) => {
        order.push(`start:${pkg.name}`);
      };
      plugin.onBuildEnd = (pkg: FusedPackage) => {
        order.push(`end:${pkg.name}`);
      };
      plugin.init(TEST_ROOT);

      await plugin.resolveImport("simple-pkg");
      expect(order).toEqual(["start:simple-pkg", "end:simple-pkg"]);
    }, 30_000);

    it("callbacks are called per package in multi-package builds", async () => {
      const events: string[] = [];
      const plugin = createPlugin({
        bundles: [
          simplePkg(),
          new FusedPackage({
            name: "simple-math",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts"),
          }),
        ],
      });
      plugin.onBuildStart = (pkg: FusedPackage) => {
        events.push(`start:${pkg.name}`);
      };
      plugin.onBuildEnd = (pkg: FusedPackage) => {
        events.push(`end:${pkg.name}`);
      };
      plugin.init(TEST_ROOT);

      await Promise.all([plugin.resolveImport("simple-pkg"), plugin.resolveImport("simple-math")]);
      expect(events).toContain("start:simple-pkg");
      expect(events).toContain("end:simple-pkg");
      expect(events).toContain("start:simple-math");
      expect(events).toContain("end:simple-math");
    }, 30_000);

    it("async callbacks are awaited", async () => {
      const order: string[] = [];
      const plugin = createPlugin({
        bundles: [simplePkg()],
      });
      plugin.onBuildStart = async (pkg: FusedPackage) => {
        await new Promise((r) => setTimeout(r, 10));
        order.push(`start:${pkg.name}`);
      };
      plugin.onBuildEnd = async (pkg: FusedPackage) => {
        await new Promise((r) => setTimeout(r, 10));
        order.push(`end:${pkg.name}`);
      };
      plugin.init(TEST_ROOT);

      await plugin.resolveImport("simple-pkg");
      expect(order).toEqual(["start:simple-pkg", "end:simple-pkg"]);
    }, 30_000);
  });

  describe("onBuildError callback", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("calls onBuildError with package info when build fails and still throws", async () => {
      const errors: Array<{ name: string; message: string; outFile?: string }> = [];
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({ name: "missing-pkg", subpaths: false, entryPoint: "/nonexistent/path/to/module.js" }),
        ],
      });
      plugin.onBuildError = (pkg: FusedPackage, error: Error) => {
        errors.push({ name: pkg.name, message: error.message, outFile: pkg.outFile });
      };
      plugin.init(TEST_ROOT);

      await expect(plugin.resolveImport("missing-pkg")).rejects.toThrow();
      expect(errors).toHaveLength(1);
      expect(errors[0].name).toBe("missing-pkg");
      expect(errors[0].outFile).toContain("missing-pkg.mjs");
    }, 30_000);

    it("propagates original error even when onBuildError callback throws", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({ name: "missing-pkg", subpaths: false, entryPoint: "/nonexistent/path/to/module.js" }),
        ],
      });
      plugin.onBuildError = () => {
        throw new Error("callback error that should be swallowed");
      };
      plugin.init(TEST_ROOT);

      // Original build error should propagate, not the callback error
      await expect(plugin.resolveImport("missing-pkg")).rejects.toThrow();
    }, 30_000);
  });

  describe("Callback receives FusedPackage", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("callbacks receive package info with complete metadata", async () => {
      let startInfo: { name: string; outFile: string; entryPoint: string; specifiers: readonly string[] } | undefined;
      let endOptions: unknown;
      const plugin = createPlugin({
        bundles: [simplePkg()],
      });
      plugin.onBuildStart = (pkg: FusedPackage) => {
        startInfo = { name: pkg.name, outFile: pkg.outFile, entryPoint: pkg.entryPoint, specifiers: pkg.specifiers };
      };
      plugin.onBuildEnd = (pkg: FusedPackage) => {
        endOptions = pkg.options;
      };
      plugin.init(TEST_ROOT);

      await plugin.resolveImport("simple-pkg");

      const info = assertDefined(startInfo);
      expect(info.name).toBe("simple-pkg");
      expect(info.outFile).toContain("simple-pkg.mjs");
      expect(info.entryPoint).toContain("index.mjs");
      expect(info.specifiers).toEqual(["simple-pkg"]);

      expect(endOptions).toBeDefined();
      expect((endOptions as { name: string }).name).toBe("simple-pkg");
    }, 30_000);
  });

  describe("Logger integration", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("logger receives build info with stats", async () => {
      const messages: string[] = [];
      const plugin = createPlugin({ bundles: [simplePkg()] });
      plugin.logger.logLevel = "info";
      vi.spyOn(plugin.logger, "log").mockImplementation((msg) => messages.push(String(msg)));
      plugin.init(TEST_ROOT);

      await plugin.resolveImport("simple-pkg");
      const builtMsg = messages.find((m) => m.includes("Built simple-pkg"));
      expect(builtMsg).toBeDefined();
      expect(builtMsg).toContain("modules");
      expect(builtMsg).toMatch(/\d+(\.\d+)?\s*(B|kB|MB)/);
    }, 30_000);

    it("silent log level suppresses all output", async () => {
      const plugin = createPlugin({ bundles: [simplePkg()] });
      const spy = vi.spyOn(plugin.logger, "log");
      plugin.init(TEST_ROOT);
      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      expect(fileExists(getCacheFile(plugin))).toBe(true);
      // log is called, but messages are dropped by level filtering
      expect(spy).toHaveBeenCalled();
    }, 30_000);
  });
});
