import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { assertDefined, createPlugin as baseCreatePlugin, resolveViteConfig, simplePkg, TEST_ROOT } from "./helpers";
import { SIMPLE_PKG_DIR } from "./setup-fixtures";

const CACHE_DIR = path.join(TEST_ROOT, "node_modules", ".cache", "vite-fuse-core");

function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
  return baseCreatePlugin({ cacheDir: CACHE_DIR, ...opts });
}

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
    // Resolved is now a virtual proxy ID
    expect(resolved).toBe("\0vite-fuse:simple-pkg");

    // The outfile is the actual file on disk
    const outfile = plugin.getOutFile();
    expect(existsSync(outfile)).toBe(true);

    const content = readFileSync(outfile, "utf8");
    expect(content).toContain("add");
    expect(content).toContain("greet");

    expect(hookLog).toEqual(["start:simple-pkg", "end:simple-pkg"]);
    const r = assertDefined(buildPkg);
    expect(r.bundleSize).toBeGreaterThan(0);
    expect(r.moduleCount).toBeGreaterThan(0);
    expect(r.buildTime).toBeGreaterThan(0);
    expect(r.outFile).toBe(outfile);

    // dispose tears down without error
    expect(() => plugin.dispose()).not.toThrow();
  }, 30_000);

  it("produces a sourcemap alongside the bundle", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    const mapFile = `${outfile}.map`;
    expect(existsSync(mapFile)).toBe(true);
    expect(JSON.parse(readFileSync(mapFile, "utf8")).version).toBe(3);
  }, 30_000);

  it("resolves subpath imports to virtual proxy or main proxy for unknown subpaths", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    const main = await plugin.resolveImport("simple-pkg");
    // Main now returns a virtual proxy ID
    expect(main).toBe("\0vite-fuse:simple-pkg");

    // Unknown subpath (not in package.json exports) falls back to main virtual proxy
    const deep = await plugin.resolveImport("simple-pkg/sub/deep");
    expect(main).toBe(deep);

    // Known subpath (in package.json exports) gets virtual proxy ID
    const utils = await plugin.resolveImport("simple-pkg/utils");
    expect(utils).toBe("\0vite-fuse:simple-pkg/utils");
    expect(utils).not.toBe(main);
  }, 30_000);

  it("disabled plugin produces no output", async () => {
    const plugin = createPlugin({ packages: [simplePkg()], disabled: true });
    plugin.init(TEST_ROOT);

    expect(await plugin.resolveImport("simple-pkg")).toBeNull();
    expect(existsSync(path.join(CACHE_DIR, "simple-pkg.mjs"))).toBe(false);
  }, 30_000);

  it("concurrent resolveId calls share the same build promise", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    const results = await Promise.all([
      plugin.resolveImport("simple-pkg"),
      plugin.resolveImport("simple-pkg"),
      plugin.resolveImport("simple-pkg/sub"),
    ]);

    // All resolve to the same virtual proxy (main entry)
    expect(results[0]).toBe(results[1]);
    expect(results[0]).toBe(results[2]);
    expect(results[0]).toBe("\0vite-fuse:simple-pkg");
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
    expect(readFileSync(plugin.getOutFile(), "utf8").length).toBeGreaterThan(0);
  }, 30_000);

  it("per-package viteOptions (no sourcemap)", async () => {
    const plugin = createPlugin({
      packages: [simplePkg({ viteOptions: { build: { sourcemap: false } } })],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    expect(existsSync(outfile)).toBe(true);
    expect(existsSync(`${outfile}.map`)).toBe(false);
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
    // Both resolve to virtual proxy IDs
    expect(pkg1).toBe("\0vite-fuse:simple-pkg");
    expect(pkg2).toBe("\0vite-fuse:simple-math");
    expect(pkg1).not.toBe(pkg2);

    // Outfiles exist on disk
    expect(existsSync(plugin.getOutFile("simple-pkg"))).toBe(true);
    expect(existsSync(plugin.getOutFile("simple-math"))).toBe(true);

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

describe("Config inheritance", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("inherits mode and resolve conditions from host config", async () => {
    // Production mode
    const plugin1 = createPlugin({ packages: [simplePkg()] });
    plugin1.init(await resolveViteConfig(TEST_ROOT, "build", { mode: "production" }));
    assertDefined(await plugin1.resolveImport("simple-pkg"));
    expect(existsSync(plugin1.getOutFile())).toBe(true);

    // Custom resolve conditions
    rmSync(CACHE_DIR, { recursive: true, force: true });
    const plugin2 = createPlugin({ packages: [simplePkg()] });
    plugin2.init(await resolveViteConfig(TEST_ROOT, "build", { resolve: { conditions: ["node", "import"] } }));
    assertDefined(await plugin2.resolveImport("simple-pkg"));
    expect(existsSync(plugin2.getOutFile())).toBe(true);
  }, 30_000);
});

describe("cacheDir: false (in-memory builds)", () => {
  const inMemoryCacheDir = path.join(TEST_ROOT, "node_modules", ".cache", "vite-fuse-inmemory");

  beforeEach(() => {
    rmSync(inMemoryCacheDir, { recursive: true, force: true });
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("produces valid bundle code without writing any files to disk", async () => {
    const plugin = baseCreatePlugin({
      packages: [simplePkg()],
      cacheDir: false,
    });
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(typeof resolved).toBe("string");

    // Outfile path is still computed (used as module ID) but no file should exist on disk
    const outfile = plugin.getOutFile();
    expect(existsSync(outfile)).toBe(false);
    expect(existsSync(`${outfile}.map`)).toBe(false);
    expect(existsSync(`${outfile}.meta.json`)).toBe(false);

    // The default cache dir should not have been created either
    expect(existsSync(CACHE_DIR)).toBe(false);

    // Bundle result should be available in memory
    const pkg = plugin.instance.packages[0];
    expect(pkg.bundleResult).not.toBeNull();
    expect(pkg.bundleResult?.code).toContain("add");
    expect(pkg.bundleResult?.code).toContain("greet");
    expect(pkg.bundleResult?.bundleSize).toBeGreaterThan(0);
    expect(pkg.bundleResult?.moduleCount).toBeGreaterThan(0);
    expect(pkg.buildTime).toBeGreaterThan(0);

    // loadBundle should return the in-memory code
    const loadResult = await plugin.loadBundle(outfile);
    expect(loadResult).not.toBeNull();
    expect(loadResult?.code).toContain("add");
  }, 30_000);

  it("cache is disabled so every build rebuilds", async () => {
    const buildStarts: string[] = [];
    const plugin = baseCreatePlugin({
      packages: [simplePkg()],
      cacheDir: false,
    });
    plugin.instance.onBuildStart = (pkg) => buildStarts.push(pkg.name);
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(buildStarts).toEqual(["simple-pkg"]);

    // Second instance with same config — should also build (no cache)
    const plugin2 = baseCreatePlugin({
      packages: [simplePkg()],
      cacheDir: false,
    });
    const buildStarts2: string[] = [];
    plugin2.instance.onBuildStart = (pkg) => buildStarts2.push(pkg.name);
    plugin2.init(TEST_ROOT);

    assertDefined(await plugin2.resolveImport("simple-pkg"));
    expect(buildStarts2).toEqual(["simple-pkg"]);

    // No files written by either
    expect(existsSync(plugin.getOutFile())).toBe(false);
    expect(existsSync(plugin2.getOutFile())).toBe(false);
  }, 30_000);
});

describe("Custom cacheDir", () => {
  const customCacheDir = path.join(TEST_ROOT, "node_modules", ".cache", "vite-fuse-custom");

  beforeEach(() => {
    rmSync(customCacheDir, { recursive: true, force: true });
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("writes output to custom cache directory", async () => {
    const plugin = createPlugin({
      packages: [simplePkg()],
      cacheDir: customCacheDir,
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    expect(outfile).toContain("vite-fuse-custom");
    expect(existsSync(outfile)).toBe(true);
    // Default cache should not exist
    expect(existsSync(path.join(CACHE_DIR, "simple-pkg.mjs"))).toBe(false);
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
    expect(existsSync(outfile1)).toBe(true);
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

    // Second build with different config (added external) — should rebuild
    const plugin2 = createPlugin({
      packages: [{ ...simplePkg(), external: ["nonexistent-external"] }],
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

describe("Multi-instance build lock", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("two instances with the same config share the build via lock", async () => {
    const builds: string[] = [];

    const plugin1 = createPlugin({ packages: [simplePkg()] });
    plugin1.instance.onBuildStart = (pkg) => {
      builds.push(`build1:${pkg.name}`);
    };
    plugin1.init(TEST_ROOT);

    const plugin2 = createPlugin({ packages: [simplePkg()] });
    plugin2.instance.onBuildStart = (pkg) => {
      builds.push(`build2:${pkg.name}`);
    };
    plugin2.init(TEST_ROOT);

    // Both instances point to the same outfile
    expect(plugin1.getOutFile()).toBe(plugin2.getOutFile());

    // Resolve concurrently — only one should actually build
    const [res1, res2] = await Promise.all([plugin1.resolveImport("simple-pkg"), plugin2.resolveImport("simple-pkg")]);

    expect(res1).toBe("\0vite-fuse:simple-pkg");
    expect(res2).toBe("\0vite-fuse:simple-pkg");

    // Only one build should have started — the second instance gets a cache hit
    expect(builds).toHaveLength(1);
    expect(existsSync(plugin1.getOutFile())).toBe(true);

    plugin1.dispose();
    plugin2.dispose();
  }, 30_000);

  it("two instances with different configs both build sequentially", async () => {
    const builds: string[] = [];

    const plugin1 = createPlugin({
      packages: [simplePkg()],
    });
    plugin1.instance.onBuildStart = (pkg) => {
      builds.push(`build1:${pkg.name}`);
    };
    plugin1.init(TEST_ROOT);

    const plugin2 = createPlugin({
      packages: [simplePkg({ external: ["nonexistent-external"] })],
    });
    plugin2.instance.onBuildStart = (pkg) => {
      builds.push(`build2:${pkg.name}`);
    };
    plugin2.init(TEST_ROOT);

    // Same outfile but different configs
    expect(plugin1.getOutFile()).toBe(plugin2.getOutFile());

    // Resolve concurrently — both should build (config hash differs)
    const [res1, res2] = await Promise.all([plugin1.resolveImport("simple-pkg"), plugin2.resolveImport("simple-pkg")]);

    expect(res1).toBe("\0vite-fuse:simple-pkg");
    expect(res2).toBe("\0vite-fuse:simple-pkg");

    // Both builds should have run since configs differ
    expect(builds).toHaveLength(2);
    expect(builds).toContain("build1:simple-pkg");
    expect(builds).toContain("build2:simple-pkg");

    plugin1.dispose();
    plugin2.dispose();
  }, 30_000);

  it("second instance loads from cache after first completes", async () => {
    const plugin1 = createPlugin({ packages: [simplePkg()] });
    plugin1.init(TEST_ROOT);
    assertDefined(await plugin1.resolveImport("simple-pkg"));
    plugin1.dispose();

    // Second instance, same config — should get a cache hit immediately
    const builds: string[] = [];
    const plugin2 = createPlugin({ packages: [simplePkg()] });
    plugin2.instance.onBuildStart = (pkg) => {
      builds.push(pkg.name);
    };
    plugin2.init(TEST_ROOT);
    assertDefined(await plugin2.resolveImport("simple-pkg"));

    // No build should have started — cache is valid
    expect(builds).toHaveLength(0);
    plugin2.dispose();
  }, 30_000);
});

describe("platform option", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it('builds successfully with platform: "node"', async () => {
    const plugin = createPlugin({
      packages: [simplePkg({ platform: "node" })],
    });
    plugin.init(TEST_ROOT);
    assertDefined(await plugin.resolveImport("simple-pkg"));

    const outfile = plugin.getOutFile();
    const content = readFileSync(outfile, "utf8");

    // Node builtins should NOT be browser-externalized stubs
    expect(content).not.toContain("has been externalized for browser compatibility");
  }, 30_000);

  it("builds successfully without platform (defaults to browser)", async () => {
    const plugin = createPlugin({
      packages: [simplePkg()],
    });
    plugin.init(TEST_ROOT);
    assertDefined(await plugin.resolveImport("simple-pkg"));

    const content = readFileSync(plugin.getOutFile(), "utf8");
    // Should still produce valid output
    expect(content.length).toBeGreaterThan(0);
  }, 30_000);
});

describe("Serve mode and server integration", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("builds correctly in serve mode (non-watch package)", async () => {
    const plugin = createPlugin({
      packages: [simplePkg()], // watch not set — builds normally even in serve mode
    });
    plugin.init(await resolveViteConfig(TEST_ROOT, "serve"));

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const outfile = plugin.getOutFile();
    expect(existsSync(outfile)).toBe(true);

    const mod = await import(outfile);
    expect(mod.add(1, 2)).toBe(3);
    expect(() => plugin.dispose()).not.toThrow();
  }, 30_000);

  it("dispose tears down all packages in serve mode", async () => {
    const plugin = createPlugin({
      packages: [
        simplePkg(),
        { name: "simple-math", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "math.js") },
      ],
    });
    plugin.init(await resolveViteConfig(TEST_ROOT, "serve"));

    await Promise.all([plugin.resolveImport("simple-pkg"), plugin.resolveImport("simple-math")]);

    // Multiple dispose calls should be safe
    expect(() => plugin.dispose()).not.toThrow();
    expect(() => plugin.dispose()).not.toThrow();
  }, 30_000);
});
