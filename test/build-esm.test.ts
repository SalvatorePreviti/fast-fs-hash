import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { assertDefined, createPlugin as baseCreatePlugin, simplePkg, TEST_ROOT } from "./helpers";
import { SIMPLE_PKG_DIR } from "./setup-fixtures";

const CACHE_DIR = path.join(TEST_ROOT, "node_modules", ".cache", "vite-fuse-esm");

function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
  return baseCreatePlugin({ cacheDir: CACHE_DIR, ...opts });
}

describe("ESM import validation", () => {
  beforeAll(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("built bundle is valid ESM with named exports and re-exports", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("simple-pkg"));
    const mod = await import(plugin.getOutFile());
    expect(mod.add(2, 3)).toBe(5);
    expect(mod.greet("World")).toBe("Hello, World!");
    expect(mod.VERSION).toBe("1.0.0");
    expect(mod.renamedSecret).toBe("hidden-value");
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
    expect(existsSync(plugin.getOutFile())).toBe(true);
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
          external: ["some-external", "another-dep"],
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("with-external"));
    const content = readFileSync(plugin.getOutFile("with-external"), "utf8");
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
    const content = readFileSync(plugin.getOutFile("node-ext"), "utf8");
    expect(content).toContain("node:path");
    expect(content).toContain("buildPath");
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
    const outfile = plugin.getOutFile("json-data");
    expect(existsSync(outfile)).toBe(true);

    const content = readFileSync(outfile, "utf8");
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
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("dynamic-mod"));
    const outfile = plugin.getOutFile("dynamic-mod");
    expect(existsSync(outfile)).toBe(true);

    const mod = await import(outfile);
    expect(mod.DYNAMIC_FLAG).toBe(true);
  }, 30_000);
});

describe("Scoped package names", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("handles scoped package name and subpath resolution", async () => {
    const plugin = createPlugin({
      packages: [{ name: "@scope/my-lib", entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.js"), subpaths: true }],
    });
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("@scope/my-lib"));
    // ESM packages now resolve to virtual proxy
    expect(resolved).toBe("\0vite-fuse:@scope/my-lib");
    const outfile = plugin.getOutFile("@scope/my-lib");
    expect(outfile).toContain("scope_my-lib.mjs");
    expect(existsSync(outfile)).toBe(true);

    // Unknown subpath falls back to same virtual proxy
    const sub = await plugin.resolveImport("@scope/my-lib/deep/path");
    expect(resolved).toBe(sub);
  }, 30_000);
});

describe("Query suffix preservation in resolveId", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("preserves ?query suffix on the resolved outFile path", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    const main = assertDefined(await plugin.resolveImport("simple-pkg"));
    // Main (no query) resolves to virtual proxy
    expect(main).toBe("\0vite-fuse:simple-pkg");
    // With query, falls through to outfile path for Vite's asset pipeline
    const outfile = plugin.getOutFile();
    expect(await plugin.resolveImport("simple-pkg?raw")).toBe(`${outfile}?raw`);
    expect(await plugin.resolveImport("simple-pkg?inline&direct")).toBe(`${outfile}?inline&direct`);
  }, 30_000);

  it("preserves #hash suffix on the resolved outFile path", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    const main = assertDefined(await plugin.resolveImport("simple-pkg"));
    expect(main).toBe("\0vite-fuse:simple-pkg");
    const outfile = plugin.getOutFile();
    expect(await plugin.resolveImport("simple-pkg#worker")).toBe(`${outfile}#worker`);
  }, 30_000);
});

describe("Circular dependencies", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("bundles modules with circular imports correctly", async () => {
    const plugin = createPlugin({
      packages: [{ name: "circular", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "circular-a.js") }],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("circular"));
    const mod = await import(plugin.getOutFile("circular"));
    expect(mod.A_VALUE).toBe("from-a");
    expect(mod.getA()).toBe("from-a");
    expect(mod.getAB()).toBe("from-a-from-b");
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
