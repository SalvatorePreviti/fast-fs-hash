import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PreBundleBuildResult } from "../packages/vite-plugin-pre-bundle/src/types";
import { assertDefined, createPlugin as baseCreatePlugin, resolveViteConfig, simplePkg, TEST_ROOT } from "./helpers";
import { SIMPLE_PKG_DIR } from "./setup-fixtures";

const CACHE_DIR = path.join(TEST_ROOT, "node_modules", ".cache", "vite-pre-bundle-core");

function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
  return baseCreatePlugin({ cacheDir: CACHE_DIR, ...opts });
}

describe("Building packages", () => {
  beforeAll(() => {
    expect(existsSync(path.join(SIMPLE_PKG_DIR, "src", "index.js"))).toBe(true);
  });

  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("produces an output file with expected exports", async () => {
    const hookLog: string[] = [];
    let buildResult: PreBundleBuildResult | undefined;
    const plugin = createPlugin({
      packages: [simplePkg()],
      logger: null,
    });
    plugin.instance.onBuildStart = (pkg) => {
      hookLog.push(`start:${pkg.name}`);
    };
    plugin.instance.onBuildEnd = (pkg, result) => {
      hookLog.push(`end:${pkg.name}`);
      buildResult = result;
    };
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(typeof resolved).toBe("string");
    expect(existsSync(resolved)).toBe(true);

    const content = readFileSync(resolved, "utf8");
    expect(content).toContain("add");
    expect(content).toContain("greet");

    expect(hookLog).toEqual(["start:simple-pkg", "end:simple-pkg"]);
    const r = assertDefined(buildResult);
    expect(r.bundleSize).toBeGreaterThan(0);
    expect(r.moduleCount).toBeGreaterThan(0);
    expect(r.elapsed).toBeGreaterThan(0);
    expect(r.outfile).toBe(resolved);

    // dispose tears down without error
    expect(() => plugin.dispose()).not.toThrow();
  }, 30_000);

  it("produces a sourcemap alongside the bundle", async () => {
    const plugin = createPlugin({ packages: [simplePkg()], logger: null });
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("simple-pkg"));
    const mapFile = `${resolved}.map`;
    expect(existsSync(mapFile)).toBe(true);
    expect(JSON.parse(readFileSync(mapFile, "utf8")).version).toBe(3);
  }, 30_000);

  it("resolves subpath imports to the same bundle", async () => {
    const plugin = createPlugin({ packages: [simplePkg()], logger: null });
    plugin.init(TEST_ROOT);

    const main = await plugin.resolveImport("simple-pkg");
    const sub = await plugin.resolveImport("simple-pkg/utils");
    const deep = await plugin.resolveImport("simple-pkg/sub/deep");
    expect(main).toBe(sub);
    expect(main).toBe(deep);
  }, 30_000);

  it("disabled plugin produces no output", async () => {
    const plugin = createPlugin({ packages: [simplePkg()], disabled: true, logger: null });
    plugin.init(TEST_ROOT);

    expect(await plugin.resolveImport("simple-pkg")).toBeNull();
    expect(existsSync(path.join(CACHE_DIR, "simple-pkg.mjs"))).toBe(false);
  }, 30_000);

  it("concurrent resolveId calls share the same build promise", async () => {
    const plugin = createPlugin({ packages: [simplePkg()], logger: null });
    plugin.init(TEST_ROOT);

    const results = await Promise.all([
      plugin.resolveImport("simple-pkg"),
      plugin.resolveImport("simple-pkg"),
      plugin.resolveImport("simple-pkg/sub"),
    ]);

    expect(results[0]).toBe(results[1]);
    expect(results[0]).toBe(results[2]);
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
      logger: null,
    });
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(readFileSync(resolved, "utf8").length).toBeGreaterThan(0);
  }, 30_000);

  it("per-package viteOptions (no sourcemap)", async () => {
    const plugin = createPlugin({
      packages: [simplePkg({ viteOptions: { build: { sourcemap: false } } })],
      logger: null,
    });
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(existsSync(resolved)).toBe(true);
    expect(existsSync(`${resolved}.map`)).toBe(false);
  }, 30_000);
});

describe("Multiple packages", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("builds multiple packages independently", async () => {
    const hookEvents: string[] = [];
    const plugin = createPlugin({
      packages: [simplePkg(), { name: "simple-math", entryPoint: path.join(SIMPLE_PKG_DIR, "src", "math.js") }],
      logger: null,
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
    expect(existsSync(pkg1)).toBe(true);
    expect(existsSync(pkg2)).toBe(true);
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

  it("custom aliases resolve to the bundle; original name does not", async () => {
    const plugin = createPlugin({
      packages: [simplePkg({ aliases: ["my-alias", "another-alias"] })],
      logger: null,
    });
    plugin.init(TEST_ROOT);

    expect(await plugin.resolveImport("simple-pkg")).toBeNull();
    const alias1 = assertDefined(await plugin.resolveImport("my-alias"));
    const alias2 = assertDefined(await plugin.resolveImport("another-alias"));
    expect(alias1).toBe(alias2);
  }, 30_000);
});

describe("Config inheritance", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("inherits mode and resolve conditions from host config", async () => {
    // Production mode
    const plugin1 = createPlugin({ packages: [simplePkg()], logger: null });
    plugin1.applyResolvedConfig(await resolveViteConfig(TEST_ROOT, "build", { mode: "production" }));
    expect(existsSync(assertDefined(await plugin1.resolveImport("simple-pkg")))).toBe(true);

    // Custom resolve conditions
    rmSync(CACHE_DIR, { recursive: true, force: true });
    const plugin2 = createPlugin({ packages: [simplePkg()], logger: null });
    plugin2.applyResolvedConfig(
      await resolveViteConfig(TEST_ROOT, "build", { resolve: { conditions: ["node", "import"] } })
    );
    expect(existsSync(assertDefined(await plugin2.resolveImport("simple-pkg")))).toBe(true);
  }, 30_000);
});

describe("Custom cacheDir", () => {
  const customCacheDir = path.join(TEST_ROOT, "node_modules", ".cache", "vite-pre-bundle-custom");

  beforeEach(() => {
    rmSync(customCacheDir, { recursive: true, force: true });
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("writes output to custom cache directory", async () => {
    const plugin = createPlugin({
      packages: [simplePkg()],
      logger: null,
      cacheDir: customCacheDir,
    });
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(resolved).toContain("vite-pre-bundle-custom");
    expect(existsSync(resolved)).toBe(true);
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
      logger: null,
    });
    plugin1.instance.onBuildStart = (pkg) => {
      buildStarts.push(`build1:${pkg.name}`);
    };
    plugin1.init(TEST_ROOT);
    const resolved1 = assertDefined(await plugin1.resolveImport("simple-pkg"));
    expect(existsSync(resolved1)).toBe(true);
    expect(buildStarts).toEqual(["build1:simple-pkg"]);

    // Second build with same config — should skip (cache hit)
    const plugin2 = createPlugin({
      packages: [simplePkg()],
      logger: null,
    });
    plugin2.instance.onBuildStart = (pkg) => {
      buildStarts.push(`build2:${pkg.name}`);
    };
    plugin2.init(TEST_ROOT);
    const resolved2 = assertDefined(await plugin2.resolveImport("simple-pkg"));
    expect(resolved2).toBe(resolved1);

    // onBuildStart should NOT have been called for the second build
    expect(buildStarts).toEqual(["build1:simple-pkg"]);
  }, 30_000);

  it("cache is invalidated when config changes", async () => {
    const buildStarts: string[] = [];

    // First build
    const plugin1 = createPlugin({
      packages: [simplePkg()],
      logger: null,
    });
    plugin1.instance.onBuildStart = (pkg) => {
      buildStarts.push(`build1:${pkg.name}`);
    };
    plugin1.init(TEST_ROOT);
    await plugin1.resolveImport("simple-pkg");

    // Second build with different config (added external) — should rebuild
    const plugin2 = createPlugin({
      packages: [{ ...simplePkg(), external: ["nonexistent-external"] }],
      logger: null,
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

describe("Serve mode and server integration", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("builds correctly in serve mode (non-watch package)", async () => {
    const plugin = createPlugin({
      packages: [simplePkg()], // watch not set — builds normally even in serve mode
      logger: null,
    });
    plugin.applyResolvedConfig(await resolveViteConfig(TEST_ROOT, "serve"));

    const resolved = assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(existsSync(resolved)).toBe(true);

    const mod = await import(resolved);
    expect(mod.add(1, 2)).toBe(3);
    expect(() => plugin.dispose()).not.toThrow();
  }, 30_000);

  it("dispose tears down all packages in serve mode", async () => {
    const plugin = createPlugin({
      packages: [simplePkg(), { name: "simple-math", entryPoint: path.join(SIMPLE_PKG_DIR, "src", "math.js") }],
      logger: null,
    });
    plugin.applyResolvedConfig(await resolveViteConfig(TEST_ROOT, "serve"));

    await Promise.all([plugin.resolveImport("simple-pkg"), plugin.resolveImport("simple-math")]);

    // Multiple dispose calls should be safe
    expect(() => plugin.dispose()).not.toThrow();
    expect(() => plugin.dispose()).not.toThrow();
  }, 30_000);
});
