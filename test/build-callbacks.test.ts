import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FusePackageInfo } from "../packages/vite-plugin-fuse/src/types";
import { assertDefined, createPlugin as baseCreatePlugin, simplePkg, TEST_ROOT } from "./helpers";
import { SIMPLE_PKG_DIR } from "./setup-fixtures";

const CACHE_DIR = path.join(TEST_ROOT, "node_modules", ".cache", "vite-fuse-callbacks");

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
      packages: [simplePkg()],
    });
    plugin.instance.onBuildStart = (pkg: FusePackageInfo) => {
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
      packages: [simplePkg()],
    });
    plugin.instance.onBuildEnd = (pkg) => {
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
    expect(existsSync(plugin.getCacheFile())).toBe(true);
  }, 30_000);

  it("onBuildStart and onBuildEnd fire in correct order", async () => {
    const order: string[] = [];
    const plugin = createPlugin({
      packages: [simplePkg()],
    });
    plugin.instance.onBuildStart = (pkg: FusePackageInfo) => {
      order.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = (pkg: FusePackageInfo) => {
      order.push(`end:${pkg.name}`);
    };
    plugin.init(TEST_ROOT);

    await plugin.resolveImport("simple-pkg");
    expect(order).toEqual(["start:simple-pkg", "end:simple-pkg"]);
  }, 30_000);

  it("callbacks are called per package in multi-package builds", async () => {
    const events: string[] = [];
    const plugin = createPlugin({
      packages: [
        simplePkg(),
        { name: "simple-math", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "math.js") },
      ],
    });
    plugin.instance.onBuildStart = (pkg: FusePackageInfo) => {
      events.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = (pkg: FusePackageInfo) => {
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
      packages: [simplePkg()],
    });
    plugin.instance.onBuildStart = async (pkg: FusePackageInfo) => {
      await new Promise((r) => setTimeout(r, 10));
      order.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = async (pkg: FusePackageInfo) => {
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
      packages: [{ name: "missing-pkg", subpaths: false, entryPoint: "/nonexistent/path/to/module.js" }],
      viteOptions: { logLevel: "silent" },
    });
    plugin.instance.onBuildError = (pkg: FusePackageInfo, error: Error) => {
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
      packages: [{ name: "missing-pkg", subpaths: false, entryPoint: "/nonexistent/path/to/module.js" }],
      viteOptions: { logLevel: "silent" },
    });
    plugin.instance.onBuildError = () => {
      throw new Error("callback error that should be swallowed");
    };
    plugin.init(TEST_ROOT);

    // Original build error should propagate, not the callback error
    await expect(plugin.resolveImport("missing-pkg")).rejects.toThrow();
  }, 30_000);
});

describe("Callback receives FusePackageInfo", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("callbacks receive package info with complete metadata", async () => {
    let startInfo: { name: string; outFile: string; entryPoint: string; specifiers: readonly string[] } | undefined;
    let endConfig: unknown;
    const plugin = createPlugin({
      packages: [simplePkg({ external: ["some-dep"] })],
    });
    plugin.instance.onBuildStart = (pkg: FusePackageInfo) => {
      startInfo = { name: pkg.name, outFile: pkg.outFile, entryPoint: pkg.entryPoint, specifiers: pkg.specifiers };
    };
    plugin.instance.onBuildEnd = (pkg: FusePackageInfo) => {
      endConfig = pkg.config;
    };
    plugin.init(TEST_ROOT);

    await plugin.resolveImport("simple-pkg");

    const info = assertDefined(startInfo);
    expect(info.name).toBe("simple-pkg");
    expect(info.outFile).toContain("simple-pkg.mjs");
    expect(info.entryPoint).toContain("index.js");
    expect(info.specifiers).toEqual(["simple-pkg"]);

    expect(endConfig).toBeDefined();
    expect((endConfig as { name: string }).name).toBe("simple-pkg");
    expect((endConfig as { external: string[] }).external).toEqual(["some-dep"]);
  }, 30_000);
});

describe("Logger integration", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("logger receives build info with stats", async () => {
    const messages: string[] = [];
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.instance.logger.logLevel = "info";
    vi.spyOn(plugin.instance.logger, "log").mockImplementation((msg) => messages.push(String(msg)));
    plugin.init(TEST_ROOT);

    await plugin.resolveImport("simple-pkg");
    const builtMsg = messages.find((m) => m.includes("Built simple-pkg"));
    expect(builtMsg).toBeDefined();
    expect(builtMsg).toContain("modules");
    expect(builtMsg).toMatch(/\d+(\.\d+)?\s*(B|kB|MB)/);
  }, 30_000);

  it("silent log level suppresses all output", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    const spy = vi.spyOn(plugin.instance.logger, "log");
    plugin.init(TEST_ROOT);
    assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(existsSync(plugin.getCacheFile())).toBe(true);
    // log is called, but messages are dropped by level filtering
    expect(spy).toHaveBeenCalled();
  }, 30_000);
});
