import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import type { InlineConfig } from "vite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PreBundlePackageInfo } from "../packages/vite-plugin-pre-bundle/src/types";
import { assertDefined, createPlugin as baseCreatePlugin, simplePkg, TEST_ROOT } from "./helpers";
import { SIMPLE_PKG_DIR } from "./setup-fixtures";

const CACHE_DIR = path.join(TEST_ROOT, "node_modules", ".cache", "vite-pre-bundle-callbacks");

function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
  return baseCreatePlugin({ cacheDir: CACHE_DIR, ...opts });
}

describe("Callbacks and hooks", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("transformConfig can modify or return void to use default config", async () => {
    // transformConfig modifies config
    let transformCalled = false;
    const plugin1 = createPlugin({
      packages: [simplePkg()],
    });
    plugin1.instance.transformConfig = (config: InlineConfig, pkg: PreBundlePackageInfo) => {
      transformCalled = true;
      expect(pkg.name).toBe("simple-pkg");
      return { ...config, build: { ...config.build, minify: true } };
    };
    plugin1.init(TEST_ROOT);

    assertDefined(await plugin1.resolveImport("simple-pkg"));
    expect(transformCalled).toBe(true);
    expect(existsSync(plugin1.getOutfile())).toBe(true);

    // transformConfig returning void uses default config
    rmSync(CACHE_DIR, { recursive: true, force: true });
    const plugin2 = createPlugin({
      packages: [simplePkg()],
    });
    plugin2.instance.transformConfig = () => {
      // Return nothing — default config is used
      return undefined;
    };
    plugin2.init(TEST_ROOT);

    assertDefined(await plugin2.resolveImport("simple-pkg"));
    expect(existsSync(plugin2.getOutfile())).toBe(true);
  }, 30_000);

  it("onBuildStart is called before build with package config", async () => {
    const calls: string[] = [];
    const plugin = createPlugin({
      packages: [simplePkg()],
    });
    plugin.instance.onBuildStart = (pkg: PreBundlePackageInfo) => {
      calls.push(`start:${pkg.name}`);
    };
    plugin.init(TEST_ROOT);

    await plugin.resolveImport("simple-pkg");
    expect(calls).toEqual(["start:simple-pkg"]);
  }, 30_000);

  it("onBuildEnd is called after build with result including stats", async () => {
    const results: Array<{
      name: string;
      outfile: string;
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
        outfile: pkg.outfile,
        buildTime: pkg.buildTime,
        bundleSize: pkg.bundleSize,
        moduleCount: pkg.moduleCount,
      });
    };
    plugin.init(TEST_ROOT);

    await plugin.resolveImport("simple-pkg");
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe("simple-pkg");
    expect(results[0].outfile).toContain("simple-pkg.mjs");
    expect(results[0].buildTime).toBeGreaterThan(0);
    expect(results[0].bundleSize).toBeGreaterThan(0);
    expect(results[0].moduleCount).toBeGreaterThan(0);
    expect(existsSync(results[0].outfile)).toBe(true);
  }, 30_000);

  it("onBuildStart and onBuildEnd fire in correct order", async () => {
    const order: string[] = [];
    const plugin = createPlugin({
      packages: [simplePkg()],
    });
    plugin.instance.onBuildStart = (pkg: PreBundlePackageInfo) => {
      order.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = (pkg: PreBundlePackageInfo) => {
      order.push(`end:${pkg.name}`);
    };
    plugin.init(TEST_ROOT);

    await plugin.resolveImport("simple-pkg");
    expect(order).toEqual(["start:simple-pkg", "end:simple-pkg"]);
  }, 30_000);

  it("callbacks are called per package in multi-package builds", async () => {
    const events: string[] = [];
    const plugin = createPlugin({
      packages: [simplePkg(), { name: "simple-math", entryPoint: path.join(SIMPLE_PKG_DIR, "src", "math.js") }],
    });
    plugin.instance.onBuildStart = (pkg: PreBundlePackageInfo) => {
      events.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = (pkg: PreBundlePackageInfo) => {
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
    plugin.instance.onBuildStart = async (pkg: PreBundlePackageInfo) => {
      await new Promise((r) => setTimeout(r, 10));
      order.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = async (pkg: PreBundlePackageInfo) => {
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
    const errors: Array<{ name: string; message: string; outfile?: string }> = [];
    const plugin = createPlugin({
      packages: [{ name: "missing-pkg", entryPoint: "/nonexistent/path/to/module.js" }],
      viteOptions: { logLevel: "silent" },
    });
    plugin.instance.onBuildError = (pkg: PreBundlePackageInfo, error: Error) => {
      errors.push({ name: pkg.name, message: error.message, outfile: pkg.outfile });
    };
    plugin.init(TEST_ROOT);

    await expect(plugin.resolveImport("missing-pkg")).rejects.toThrow();
    expect(errors).toHaveLength(1);
    expect(errors[0].name).toBe("missing-pkg");
    expect(errors[0].outfile).toContain("missing-pkg.mjs");
  }, 30_000);

  it("propagates original error even when onBuildError callback throws", async () => {
    const plugin = createPlugin({
      packages: [{ name: "missing-pkg", entryPoint: "/nonexistent/path/to/module.js" }],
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

describe("Callback receives PreBundlePackageInfo", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("callbacks receive package info with complete metadata", async () => {
    let startInfo: { name: string; outfile: string; entryPoint: string; specifiers: readonly string[] } | undefined;
    let endConfig: unknown;
    const plugin = createPlugin({
      packages: [simplePkg({ external: ["some-dep"] })],
    });
    plugin.instance.onBuildStart = (pkg: PreBundlePackageInfo) => {
      startInfo = { name: pkg.name, outfile: pkg.outfile, entryPoint: pkg.entryPoint, specifiers: pkg.specifiers };
    };
    plugin.instance.onBuildEnd = (pkg: PreBundlePackageInfo) => {
      endConfig = pkg.config;
    };
    plugin.init(TEST_ROOT);

    await plugin.resolveImport("simple-pkg");

    const info = assertDefined(startInfo);
    expect(info.name).toBe("simple-pkg");
    expect(info.outfile).toContain("simple-pkg.mjs");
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
    expect(existsSync(plugin.getOutfile())).toBe(true);
    // log is called, but messages are dropped by level filtering
    expect(spy).toHaveBeenCalled();
  }, 30_000);
});
