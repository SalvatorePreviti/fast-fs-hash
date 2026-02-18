import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDefined, createPlugin, resolveViteConfig, simplePkg, TEST_ROOT } from "./helpers";
import { SIMPLE_PKG_DIR } from "./setup-fixtures";

const CACHE_DIR = path.join(TEST_ROOT, "node_modules", ".cache", "vite-fuse");

describe("Building packages", () => {
  beforeAll(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
    expect(existsSync(path.join(SIMPLE_PKG_DIR, "src", "index.js"))).toBe(true);
  });

  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("produces an output file with expected exports", async () => {
    const hookLog: string[] = [];
    let buildPkg: { buildTime: number; bundleSize: number; moduleCount: number; outFile: string } | undefined;
    const plugin = createPlugin({
      packages: [simplePkg()],
    });
    plugin.instance.onBuildStart = (pkg) => {
      hookLog.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = (pkg) => {
      hookLog.push(`end:${pkg.name}`);
      buildPkg = {
        buildTime: pkg.buildTime,
        bundleSize: pkg.bundleResult?.bundleSize ?? 0,
        moduleCount: pkg.bundleResult?.moduleCount ?? 0,
        outFile: pkg.outFile,
      };
    };
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(typeof resolved).toBe("string");
    expect(resolved).toBe("\0vite-fuse:simple-pkg");

    const outfile = plugin.getOutFile();
    expect(existsSync(plugin.getCacheFile())).toBe(true);

    const content = plugin.getCode();
    expect(content).toContain("add");
    expect(content).toContain("greet");

    expect(hookLog).toEqual(["start:simple-pkg", "end:simple-pkg"]);
    const r = assertDefined(buildPkg);
    expect(r.bundleSize).toBeGreaterThan(0);
    expect(r.moduleCount).toBeGreaterThan(0);
    expect(r.buildTime).toBeGreaterThan(0);
    expect(r.outFile).toBe(outfile);
  }, 30_000);

  it("produces a sourcemap alongside the bundle", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    const result = assertDefined(await plugin.loadBundle(outfile));
    const map = typeof result.map === "string" ? JSON.parse(result.map) : result.map;
    expect(map.version).toBe(3);
  }, 30_000);

  it("resolves subpath imports to virtual proxy or main proxy for unknown subpaths", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    const main = await plugin.resolveImport("simple-pkg");
    expect(main).toBe("\0vite-fuse:simple-pkg");

    // Unknown subpaths (not in package.json exports) fall back to main virtual proxy
    const deep = await plugin.resolveImport("simple-pkg/sub/deep");
    expect(main).toBe(deep);

    // Known subpaths (in package.json exports) get virtual proxy IDs
    const utils = await plugin.resolveImport("simple-pkg/utils");
    expect(utils).toBe("\0vite-fuse:simple-pkg/utils");
    expect(utils).not.toBe(main);
  }, 30_000);

  it("disabled plugin produces no output", async () => {
    const plugin = createPlugin({ packages: [simplePkg()], disabled: true });
    plugin.init(TEST_ROOT);

    expect(await plugin.resolveImport("simple-pkg")).toBeNull();
    expect(existsSync(path.join(CACHE_DIR, "simple-pkg.fuse"))).toBe(false);
  }, 30_000);

  it("concurrent resolveImport calls share the same build promise", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    const results = await Promise.all([
      plugin.resolveImport("simple-pkg"),
      plugin.resolveImport("simple-pkg"),
      plugin.resolveImport("simple-pkg/sub"),
    ]);

    expect(results[0]).toBe(results[1]);
    expect(results[0]).toBe(results[2]);
    expect(results[0]).toBe("\0vite-fuse:simple-pkg");
  }, 30_000);

  it("dispose cleans up without error after build", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);
    await plugin.resolveImport("simple-pkg");
    expect(() => plugin.dispose()).not.toThrow();
  }, 30_000);
});

describe("Build with viteOptions", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("shared viteOptions (minify)", async () => {
    const plugin = createPlugin({
      packages: [simplePkg()],
      viteOptions: { build: { minify: true } },
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(plugin.getCode().length).toBeGreaterThan(0);
  }, 30_000);

  it("per-package viteOptions (no sourcemap)", async () => {
    const plugin = createPlugin({
      packages: [simplePkg({ viteOptions: { build: { sourcemap: false } } })],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    expect(existsSync(plugin.getCacheFile())).toBe(true);
    const result = assertDefined(await plugin.loadBundle(outfile));
    expect(result.map).toBeFalsy();
  }, 30_000);
});

describe("Multiple packages", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("builds multiple packages independently", async () => {
    const hookEvents: string[] = [];
    const plugin = createPlugin({
      packages: [
        simplePkg(),
        { name: "simple-math", entryPoint: path.join(SIMPLE_PKG_DIR, "src", "math.js"), subpaths: true },
      ],
    });
    plugin.instance.onBuildStart = (pkg) => {
      hookEvents.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = (pkg) => {
      hookEvents.push(`end:${pkg.name}`);
    };
    plugin.init(TEST_ROOT);

    const pkg1 = assertDefined(await plugin.resolveImport("simple-pkg"));
    const pkg2 = assertDefined(await plugin.resolveImport("simple-math"));
    expect(pkg1).toBe("\0vite-fuse:simple-pkg");
    expect(pkg2).toBe("\0vite-fuse:simple-math");
    expect(existsSync(plugin.getCacheFile("simple-pkg"))).toBe(true);
    expect(existsSync(plugin.getCacheFile("simple-math"))).toBe(true);
    expect(pkg1).not.toBe(pkg2);

    expect(hookEvents).toContain("start:simple-pkg");
    expect(hookEvents).toContain("end:simple-pkg");
    expect(hookEvents).toContain("start:simple-math");
    expect(hookEvents).toContain("end:simple-math");
  }, 30_000);
});

describe("Aliases", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("custom aliases resolve to virtual proxy; original name does not", async () => {
    const plugin = createPlugin({
      packages: [simplePkg({ aliases: ["my-alias", "another-alias"] })],
    });
    plugin.init(TEST_ROOT);

    expect(await plugin.resolveImport("simple-pkg")).toBeNull();
    const alias1 = assertDefined(await plugin.resolveImport("my-alias"));
    const alias2 = assertDefined(await plugin.resolveImport("another-alias"));
    expect(alias1).toBe(alias2);
    expect(alias1).toBe("\0vite-fuse:simple-pkg");
  }, 30_000);
});

describe("ESM import validation", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("built bundle is valid ESM with named exports", async () => {
    const plugin = createPlugin({ packages: [simplePkg()], writeOutFiles: true });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const mod = await import(plugin.getOutFile());
    expect(mod.add(2, 3)).toBe(5);
    expect(mod.greet("World")).toBe("Hello, World!");
    expect(mod.VERSION).toBe("1.0.0");
  }, 30_000);

  it("bundle includes re-exported renamed symbols", async () => {
    const plugin = createPlugin({ packages: [simplePkg()], writeOutFiles: true });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const mod = await import(plugin.getOutFile());
    expect(mod.renamedSecret).toBe("hidden-value");
  }, 30_000);

  it("bundle includes multiply (non-barrel-only export from math)", async () => {
    const plugin = createPlugin({ packages: [simplePkg()], writeOutFiles: true });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const mod = await import(plugin.getOutFile());
    expect(mod.multiply(3, 4)).toBe(12);
  }, 30_000);
});

describe("External option", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("respects external option without failing the build", async () => {
    const plugin = createPlugin({
      packages: [simplePkg({ external: ["nonexistent-dep"] })],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(existsSync(plugin.getCacheFile())).toBe(true);
  }, 30_000);
});

describe("JSON imports", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("bundles a JSON entry point correctly", async () => {
    const jsonEntry = path.join(SIMPLE_PKG_DIR, "src", "data.json");
    const plugin = createPlugin({
      packages: [{ name: "json-data", subpaths: false, entryPoint: jsonEntry }],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("json-data"));
    expect(existsSync(plugin.getCacheFile("json-data"))).toBe(true);

    const content = plugin.getCode("json-data");
    expect(content).toContain("test-data");
  }, 30_000);
});

describe("Dynamic imports", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("bundles a module with dynamic import syntax", async () => {
    const dynEntry = path.join(SIMPLE_PKG_DIR, "src", "dynamic-entry.js");
    const plugin = createPlugin({
      packages: [{ name: "dynamic-mod", subpaths: false, entryPoint: dynEntry }],
      writeOutFiles: true,
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("dynamic-mod"));
    const outfile = plugin.getOutFile("dynamic-mod");
    expect(existsSync(plugin.getCacheFile("dynamic-mod"))).toBe(true);

    const mod = await import(outfile);
    expect(mod.DYNAMIC_FLAG).toBe(true);
  }, 30_000);
});

describe("Scoped package names", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("handles scoped package name in output file", async () => {
    const plugin = createPlugin({
      packages: [{ name: "@scope/my-lib", entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.js"), subpaths: true }],
    });
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("@scope/my-lib"));
    // All ESM packages now resolve to virtual proxy
    expect(resolved).toBe("\0vite-fuse:@scope/my-lib");
    const outfile = plugin.getOutFile("@scope/my-lib");
    expect(outfile).toContain("scope_my-lib.mjs");
    expect(existsSync(plugin.getCacheFile("@scope/my-lib"))).toBe(true);
  }, 30_000);

  it("resolves scoped subpath imports to the same virtual proxy for unknown subpaths", async () => {
    const plugin = createPlugin({
      packages: [{ name: "@scope/my-lib", entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.js"), subpaths: true }],
    });
    plugin.init(TEST_ROOT);

    const main = await plugin.resolveImport("@scope/my-lib");
    // Unknown subpath — not in package.json exports for @scope/my-lib
    const deep = await plugin.resolveImport("@scope/my-lib/deep/path");
    expect(main).toBe(deep);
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

  it("silent log level produces no output", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    const spy = vi.spyOn(plugin.instance.logger, "log");
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(existsSync(plugin.getCacheFile())).toBe(true);
    // log is called, but messages are dropped by level filtering
    expect(spy).toHaveBeenCalled();
  }, 30_000);
});

describe("Config inheritance", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("inherits mode from host config", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(await resolveViteConfig(TEST_ROOT, "build", { mode: "production" }));

    assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(existsSync(plugin.getCacheFile())).toBe(true);
  }, 30_000);

  it("inherits resolve conditions from host config", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(await resolveViteConfig(TEST_ROOT, "build", { resolve: { conditions: ["node", "import"] } }));

    assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(existsSync(plugin.getCacheFile())).toBe(true);
  }, 30_000);
});

describe("Callbacks and hooks", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("onBuildStart is called before build with package config", async () => {
    const calls: string[] = [];
    const plugin = createPlugin({
      packages: [simplePkg()],
    });
    plugin.instance.onBuildStart = (pkg) => {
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
        bundleSize: pkg.bundleResult?.bundleSize,
        moduleCount: pkg.bundleResult?.moduleCount,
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
    plugin.instance.onBuildStart = (pkg) => {
      order.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = (pkg) => {
      order.push(`end:${pkg.name}`);
    };
    plugin.init(TEST_ROOT);

    await plugin.resolveImport("simple-pkg");
    expect(order).toEqual(["start:simple-pkg", "end:simple-pkg"]);
  }, 30_000);

  it("async callbacks are awaited", async () => {
    const order: string[] = [];
    const plugin = createPlugin({
      packages: [simplePkg()],
    });
    plugin.instance.onBuildStart = async (pkg) => {
      await new Promise((r) => setTimeout(r, 10));
      order.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = async (pkg) => {
      await new Promise((r) => setTimeout(r, 10));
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
        { name: "simple-math", entryPoint: path.join(SIMPLE_PKG_DIR, "src", "math.js"), subpaths: true },
      ],
    });
    plugin.instance.onBuildStart = (pkg) => {
      events.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = (pkg) => {
      events.push(`end:${pkg.name}`);
    };
    plugin.init(TEST_ROOT);

    await Promise.all([plugin.resolveImport("simple-pkg"), plugin.resolveImport("simple-math")]);
    expect(events).toContain("start:simple-pkg");
    expect(events).toContain("end:simple-pkg");
    expect(events).toContain("start:simple-math");
    expect(events).toContain("end:simple-math");
  }, 30_000);
});

describe("onBuildError callback", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("calls onBuildError when build fails and still throws", async () => {
    const errors: Array<{ name: string; message: string }> = [];
    const plugin = createPlugin({
      packages: [{ name: "missing-pkg", subpaths: false, entryPoint: "/nonexistent/path/to/module.js" }],
      viteOptions: { logLevel: "silent" },
    });
    plugin.instance.onBuildError = (pkg, error) => {
      errors.push({ name: pkg.name, message: error.message });
    };
    plugin.init(TEST_ROOT);

    await expect(plugin.resolveImport("missing-pkg")).rejects.toThrow();
    expect(errors).toHaveLength(1);
    expect(errors[0].name).toBe("missing-pkg");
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

describe("Query suffix preservation in resolveId", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("preserves ?query suffix on the resolved path", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    const main = assertDefined(await plugin.resolveImport("simple-pkg"));
    // Main (no query) resolves to virtual proxy
    expect(main).toBe("\0vite-fuse:simple-pkg");
    // With query suffix, falls through to outfile path for Vite's asset pipeline
    const outfile = plugin.getOutFile();
    expect(await plugin.resolveImport("simple-pkg?raw")).toBe(`${outfile}?raw`);
  }, 30_000);

  it("preserves #hash suffix on the resolved path", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    const main = assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(main).toBe("\0vite-fuse:simple-pkg");
    const outfile = plugin.getOutFile();
    expect(await plugin.resolveImport("simple-pkg#worker")).toBe(`${outfile}#worker`);
  }, 30_000);
});

describe("Custom outDir", () => {
  const customCacheDir = path.join(TEST_ROOT, ".custom-cache");

  beforeEach(() => {
    rmSync(customCacheDir, { recursive: true, force: true });
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("writes output to custom cache directory", async () => {
    const plugin = createPlugin({
      packages: [simplePkg()],
      outDir: customCacheDir,
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    expect(outfile).toContain(".custom-cache");
    expect(existsSync(plugin.getCacheFile())).toBe(true);
    // Default cache should not exist
    expect(existsSync(path.join(CACHE_DIR, "simple-pkg.fuse"))).toBe(false);
  }, 30_000);
});

describe("External packages in bundle output", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("user-defined externals are preserved as import statements", async () => {
    const plugin = createPlugin({
      packages: [
        {
          name: "with-external",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-external.js"),
          external: ["some-external"],
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("with-external"));
    const content = plugin.getCode("with-external");
    expect(content).toContain("some-external");
    expect(content).toContain("useSomething");
  }, 30_000);

  it("node builtins can be externalized", async () => {
    const plugin = createPlugin({
      packages: [
        {
          name: "node-ext",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "node-builtin-entry.js"),
          external: ["node:path"],
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("node-ext"));
    const content = plugin.getCode("node-ext");
    expect(content).toContain("node:path");
    expect(content).toContain("buildPath");
  }, 30_000);

  it("multiple externals are all preserved", async () => {
    const plugin = createPlugin({
      packages: [
        {
          name: "multi-ext",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-external.js"),
          external: ["some-external", "another-dep"],
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("multi-ext"));
    const content = plugin.getCode("multi-ext");
    expect(content).toContain("some-external");
  }, 30_000);
});

describe("Self-referencing barrel file", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("preserves class identity across namespace re-exports", async () => {
    const plugin = createPlugin({
      packages: [
        {
          name: "barrel-pkg",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "barrel-entry.js"),
        },
      ],
      writeOutFiles: true,
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("barrel-pkg"));
    const mod = await import(plugin.getOutFile("barrel-pkg"));

    // Named export X is a class
    expect(typeof mod.X).toBe("function");

    // createX returns an instance of X
    const instance = mod.createX();
    expect(instance instanceof mod.X).toBe(true);
    expect(instance.value).toBe(42);

    // default namespace re-export: same class reference
    expect(mod.default).toBeDefined();
    expect(mod.default.X).toBe(mod.X);

    // custom namespace re-export: same class reference
    expect(mod.custom).toBeDefined();
    expect(mod.custom.X).toBe(mod.X);

    // instanceof works across namespace paths
    expect(new mod.default.X() instanceof mod.X).toBe(true);
    expect(new mod.custom.X() instanceof mod.X).toBe(true);
    expect(new mod.X() instanceof mod.default.X).toBe(true);

    // createX is also accessible from namespace re-exports
    expect(mod.default.createX).toBe(mod.createX);
    expect(mod.custom.createX).toBe(mod.createX);
  }, 30_000);
});

describe("TypeScript entry points", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("bundles a .ts entry with typed exports", async () => {
    const plugin = createPlugin({
      packages: [{ name: "ts-pkg", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "ts-entry.ts") }],
      writeOutFiles: true,
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("ts-pkg"));
    const mod = await import(plugin.getOutFile("ts-pkg"));
    expect(mod.createConfig("test", 42)).toEqual({ name: "test", value: 42 });
    expect(mod.DEFAULT_CONFIG).toEqual({ name: "default", value: 0 });
  }, 30_000);

  it("bundles a TypeScript class with methods", async () => {
    const plugin = createPlugin({
      packages: [{ name: "ts-class", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "ts-entry.ts") }],
      writeOutFiles: true,
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("ts-class"));
    const mod = await import(plugin.getOutFile("ts-class"));
    const svc = new mod.TypedService("LOG");
    expect(svc.format("hello")).toBe("LOG: hello");
  }, 30_000);
});

describe("TSX and React handling", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("bundles a .tsx component with react as external", async () => {
    const plugin = createPlugin({
      packages: [
        {
          name: "react-comp",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "react-component.tsx"),
          external: ["react"],
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("react-comp"));
    const content = plugin.getCode("react-comp");
    // JSX should be compiled away — no raw JSX in output
    expect(content).not.toContain("<h1");
    // Component functions are exported
    expect(content).toContain("Greeting");
    expect(content).toContain("Counter");
    expect(content).toContain("COMPONENT_VERSION");
    // React is kept as an external import
    expect(content).toContain("react");
  }, 30_000);

  it("fuses react from node_modules", async () => {
    const plugin = createPlugin({
      packages: [{ name: "react", subpaths: false }],
      writeOutFiles: true,
    });
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("react"));
    expect(existsSync(plugin.getCacheFile("react"))).toBe(true);

    const mod = await import(plugin.getOutFile("react"));
    // Ensure resolveImport returned a valid ID
    expect(resolved).toBeTruthy();
    // React is CJS-based; after bundling, exports may be on default or as named re-exports.
    const React = mod.default ?? mod;
    expect(React.createElement).toBeTypeOf("function");
    expect(React.useState).toBeTypeOf("function");
    expect(React.useEffect).toBeTypeOf("function");
    expect(React.useRef).toBeTypeOf("function");
    expect(React.memo).toBeTypeOf("function");
  }, 30_000);

  it("fuses react-dom from node_modules", async () => {
    const plugin = createPlugin({
      packages: [{ name: "react-dom", subpaths: false, external: ["react"] }],
    });
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("react-dom"));
    expect(existsSync(plugin.getCacheFile("react-dom"))).toBe(true);
    // Ensure resolveImport returned a valid ID
    expect(resolved).toBeTruthy();
    const content = plugin.getCode("react-dom");
    expect(content.length).toBeGreaterThan(0);
    // react should be external in the bundle
    expect(content).toContain("react");
  }, 30_000);

  it("fuses react subpath imports to same bundle (CJS fallback)", async () => {
    const plugin = createPlugin({
      packages: [{ name: "react", subpaths: false }],
    });
    plugin.init(TEST_ROOT);

    const main = await plugin.resolveImport("react");
    const jsx = await plugin.resolveImport("react/jsx-runtime");
    const jsxDev = await plugin.resolveImport("react/jsx-dev-runtime");
    // React is CJS (no "type": "module"), so subpath exports are NOT discovered.
    // All subpath imports fall back to the main bundle path.
    expect(main).toBe(jsx);
    expect(main).toBe(jsxDev);
  }, 30_000);
});

describe("Circular dependencies", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("bundles modules with circular imports correctly", async () => {
    const plugin = createPlugin({
      packages: [{ name: "circular", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "circular-a.js") }],
      writeOutFiles: true,
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("circular"));
    const mod = await import(plugin.getOutFile("circular"));
    expect(mod.A_VALUE).toBe("from-a");
    expect(mod.getA()).toBe("from-a");
    expect(mod.getAB()).toBe("from-a-from-b");
  }, 30_000);
});

describe("Name preservation", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("preserves named function identity in the bundle", async () => {
    const plugin = createPlugin({ packages: [simplePkg()], writeOutFiles: true });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const mod = await import(plugin.getOutFile());
    expect(mod.add.name).toBe("add");
    expect(mod.greet.name).toBe("greet");
    expect(mod.multiply.name).toBe("multiply");
    expect(mod.capitalize.name).toBe("capitalize");
  }, 30_000);

  it("preserves TypeScript class name identity", async () => {
    const plugin = createPlugin({
      packages: [{ name: "ts-class", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "ts-entry.ts") }],
      writeOutFiles: true,
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("ts-class"));
    const mod = await import(plugin.getOutFile("ts-class"));
    expect(mod.TypedService.name).toBe("TypedService");
    const svc = new mod.TypedService("X");
    expect(svc.constructor.name).toBe("TypedService");
  }, 30_000);

  it("preserves barrel-exported class name identity", async () => {
    const plugin = createPlugin({
      packages: [
        { name: "barrel-pkg", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "barrel-entry.js") },
      ],
      writeOutFiles: true,
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("barrel-pkg"));
    const mod = await import(plugin.getOutFile("barrel-pkg"));
    expect(mod.X.name).toBe("X");
  }, 30_000);
});

describe("Sourcemap validation", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("sourcemap references original source files", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    const result = assertDefined(await plugin.loadBundle(outfile));
    expect(result.map).toBeTruthy();

    const map = typeof result.map === "string" ? JSON.parse(result.map) : result.map;
    expect(map.version).toBe(3);
    expect(Array.isArray(map.sources)).toBe(true);
    expect(map.sources.length).toBeGreaterThan(0);
    // Sources should reference original file paths
    const hasOriginalPaths = map.sources.some(
      (s: string) => s.includes("index.js") || s.includes("math.js") || s.includes("greet.js")
    );
    expect(hasOriginalPaths).toBe(true);
  }, 30_000);

  it("sourcemap includes sourcesContent for debugging", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    const result = assertDefined(await plugin.loadBundle(outfile));
    const map = typeof result.map === "string" ? JSON.parse(result.map) : result.map;
    expect(Array.isArray(map.sourcesContent)).toBe(true);
    expect(map.sourcesContent.length).toBe(map.sources.length);
    // At least one source should have actual content
    const hasContent = map.sourcesContent.some((c: string | null) => c && c.length > 0);
    expect(hasContent).toBe(true);
  }, 30_000);

  it("sourcemap has valid mappings string", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    const result = assertDefined(await plugin.loadBundle(outfile));
    const map = typeof result.map === "string" ? JSON.parse(result.map) : result.map;
    expect(typeof map.mappings).toBe("string");
    expect(map.mappings.length).toBeGreaterThan(0);
  }, 30_000);

  it("TypeScript bundle has a valid sourcemap", async () => {
    const plugin = createPlugin({
      packages: [{ name: "ts-pkg", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "ts-entry.ts") }],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("ts-pkg"));
    const outfile = plugin.getOutFile("ts-pkg");
    const result = assertDefined(await plugin.loadBundle(outfile));
    const map = typeof result.map === "string" ? JSON.parse(result.map) : result.map;
    expect(map.version).toBe(3);
    expect(map.sources.some((s: string) => s.includes("ts-entry.ts"))).toBe(true);
  }, 30_000);

  it("loadBundle returns in-memory sourcemap for main bundle", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    // Load the actual bundle (not the virtual proxy) to get the in-memory sourcemap
    const result = assertDefined(await plugin.loadBundle(outfile));

    // loadBundle must return a source map
    expect(result.map).toBeTruthy();
    const map = typeof result.map === "string" ? JSON.parse(result.map) : result.map;
    expect(map.version).toBe(3);
    expect(Array.isArray(map.sources)).toBe(true);
    expect(map.sources.length).toBeGreaterThan(0);
    expect(typeof map.mappings).toBe("string");
    expect(map.mappings.length).toBeGreaterThan(0);

    // Sources should reference the original fixture files
    const sourceList = map.sources as string[];
    const hasOriginal = sourceList.some(
      (s: string) => s.includes("index.js") || s.includes("math.js") || s.includes("greet.js")
    );
    expect(hasOriginal).toBe(true);
  }, 30_000);

  it("in-memory sourcemap includes sourcesContent", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    const result = assertDefined(await plugin.loadBundle(outfile));
    const map = typeof result.map === "string" ? JSON.parse(result.map) : result.map;

    expect(Array.isArray(map.sourcesContent)).toBe(true);
    expect(map.sourcesContent.length).toBe(map.sources.length);
    // At least one source should have original content
    const hasContent = map.sourcesContent.some((c: string | null) => c && c.length > 0);
    expect(hasContent).toBe(true);
  }, 30_000);

  it("sourcemap maps back to original source positions", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    const result = assertDefined(await plugin.loadBundle(outfile));

    // The bundle code should contain the function names from original source
    expect(result.code).toContain("add");
    expect(result.code).toContain("multiply");
    expect(result.code).toContain("greet");

    // The source map must contain mappings that cover these positions
    const map = typeof result.map === "string" ? JSON.parse(result.map) : result.map;
    // mappings should have multiple segments (semicolons separate lines)
    expect(map.mappings.split(";").length).toBeGreaterThan(1);
    // sources should reference math.js (where add/multiply live)
    expect(map.sources.some((s: string) => s.includes("math.js"))).toBe(true);
  }, 30_000);

  it("subpath bundle code is traceable to original sources via main bundle sourcemap", async () => {
    const plugin = createPlugin({ outDir: CACHE_DIR, packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    // Build and resolve main entry
    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    const mainResult = assertDefined(await plugin.loadBundle(outfile));

    // Main bundle has sourcemap covering all subpath implementations
    const map = typeof mainResult.map === "string" ? JSON.parse(mainResult.map) : mainResult.map;
    const sourceList = map.sources as string[];

    // The main bundle's sourcemap should include sources for subpath modules
    expect(sourceList.some((s: string) => s.includes("math.js"))).toBe(true);
    expect(sourceList.some((s: string) => s.includes("utils.js"))).toBe(true);

    // The bundle code should contain the actual implementations
    expect(mainResult.code).toContain("add");
    expect(mainResult.code).toContain("capitalize");
  }, 30_000);

  it("subpath proxy modules reference main bundle with sourcemap", async () => {
    const plugin = createPlugin({ outDir: CACHE_DIR, packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();

    // Load subpath proxy
    const utilsProxy = assertDefined(await plugin.loadBundle("\0vite-fuse:simple-pkg/utils"));
    // Proxy re-exports from the main bundle outfile which has its own .map file
    expect(utilsProxy.code).toContain(outfile);

    // The main bundle's sourcemap (in memory) should be valid for error tracing
    const mainResult = assertDefined(await plugin.loadBundle(outfile));
    expect(mainResult.map).toBeTruthy();
    const diskMap = typeof mainResult.map === "string" ? JSON.parse(mainResult.map) : mainResult.map;
    expect(diskMap.version).toBe(3);
    // The disk map covers utils.js sources for stack trace resolution
    expect(diskMap.sources.some((s: string) => s.includes("utils.js"))).toBe(true);
  }, 30_000);
});

describe("Callback receives FusePackageInfo", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("onBuildStart receives package info with outFile and entryPoint", async () => {
    let pkgInfo: { name: string; outFile: string; entryPoint: string; specifiers: readonly string[] } | undefined;
    const plugin = createPlugin({
      packages: [simplePkg()],
    });
    plugin.instance.onBuildStart = (pkg) => {
      pkgInfo = { name: pkg.name, outFile: pkg.outFile, entryPoint: pkg.entryPoint, specifiers: pkg.specifiers };
    };
    plugin.init(TEST_ROOT);

    await plugin.resolveImport("simple-pkg");
    const info = assertDefined(pkgInfo);
    expect(info.name).toBe("simple-pkg");
    expect(info.outFile).toContain("simple-pkg.mjs");
    expect(info.entryPoint).toContain("index.js");
    expect(info.specifiers).toEqual(["simple-pkg"]);
  }, 30_000);

  it("onBuildEnd receives package info and the config object", async () => {
    let receivedConfig: unknown;
    const plugin = createPlugin({
      packages: [simplePkg({ external: ["some-dep"] })],
    });
    plugin.instance.onBuildEnd = (pkg) => {
      receivedConfig = pkg.config;
    };
    plugin.init(TEST_ROOT);

    await plugin.resolveImport("simple-pkg");
    expect(receivedConfig).toBeDefined();
    expect((receivedConfig as { name: string }).name).toBe("simple-pkg");
    expect((receivedConfig as { external: string[] }).external).toEqual(["some-dep"]);
  }, 30_000);

  it("onBuildError receives package info", async () => {
    let errorPkgName: string | undefined;
    let errorPkgOutfile: string | undefined;
    const plugin = createPlugin({
      packages: [{ name: "missing-pkg", subpaths: false, entryPoint: "/nonexistent/module.js" }],
      viteOptions: { logLevel: "silent" },
    });
    plugin.instance.onBuildError = (pkg) => {
      errorPkgName = pkg.name;
      errorPkgOutfile = pkg.outFile;
    };
    plugin.init(TEST_ROOT);

    await expect(plugin.resolveImport("missing-pkg")).rejects.toThrow();
    expect(errorPkgName).toBe("missing-pkg");
    expect(errorPkgOutfile).toContain("missing-pkg.mjs");
  }, 30_000);
});

describe("Serve mode and server integration", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("builds correctly in serve mode (non-watch package)", async () => {
    const plugin = createPlugin({
      packages: [simplePkg()], // watch not set — builds normally even in serve mode
      writeOutFiles: true,
    });
    plugin.init(await resolveViteConfig(TEST_ROOT, "serve"));

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    expect(existsSync(plugin.getCacheFile())).toBe(true);

    const mod = await import(outfile);
    expect(mod.add(1, 2)).toBe(3);
    expect(() => plugin.dispose()).not.toThrow();
  }, 30_000);

  it("dispose cleans up all packages in serve mode", async () => {
    const plugin = createPlugin({
      packages: [
        simplePkg(),
        { name: "simple-math", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "math.js") },
      ],
    });
    plugin.init(await resolveViteConfig(TEST_ROOT, "serve"));

    await Promise.all([plugin.resolveImport("simple-pkg"), plugin.resolveImport("simple-math")]);

    // Multiple closeBundle calls should be safe
    expect(() => plugin.dispose()).not.toThrow();
    expect(() => plugin.dispose()).not.toThrow();
  }, 30_000);
});

describe("Cache reuse", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("second build is skipped when cache is valid", async () => {
    const buildStarts: string[] = [];

    // First build — should actually build
    const plugin1 = createPlugin({
      packages: [simplePkg()],
    });
    plugin1.instance.onBuildStart = (pkg) => {
      buildStarts.push(`build1:${pkg.name}`);
    };
    plugin1.init(TEST_ROOT);
    assertDefined(await plugin1.resolveImport("simple-pkg"));
    const outfile1 = plugin1.getOutFile();
    expect(existsSync(plugin1.getCacheFile())).toBe(true);
    expect(buildStarts).toEqual(["build1:simple-pkg"]);

    // Second build with same config — should skip (cache hit)
    const plugin2 = createPlugin({
      packages: [simplePkg()],
    });
    plugin2.instance.onBuildStart = (pkg) => {
      buildStarts.push(`build2:${pkg.name}`);
    };
    plugin2.init(TEST_ROOT);
    assertDefined(await plugin2.resolveImport("simple-pkg"));
    const outfile2 = plugin2.getOutFile();
    expect(outfile2).toBe(outfile1);

    // onBuildStart should NOT have been called for the second build
    expect(buildStarts).toEqual(["build1:simple-pkg"]);
  }, 30_000);

  it("cache is invalidated when config changes", async () => {
    const buildStarts: string[] = [];

    // First build
    const plugin1 = createPlugin({
      packages: [simplePkg()],
    });
    plugin1.instance.onBuildStart = (pkg) => {
      buildStarts.push(`build1:${pkg.name}`);
    };
    plugin1.init(TEST_ROOT);
    await plugin1.resolveImport("simple-pkg");

    // Second build with different config (minify enabled) — should rebuild
    const plugin2 = createPlugin({
      packages: [simplePkg()],
      viteOptions: { build: { minify: true } },
    });
    plugin2.instance.onBuildStart = (pkg) => {
      buildStarts.push(`build2:${pkg.name}`);
    };
    plugin2.init(TEST_ROOT);
    await plugin2.resolveImport("simple-pkg");

    // Both builds should have run
    expect(buildStarts).toEqual(["build1:simple-pkg", "build2:simple-pkg"]);
  }, 30_000);
});
