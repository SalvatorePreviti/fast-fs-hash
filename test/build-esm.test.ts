import { rmSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  assertDefined,
  BUNDLERS,
  createPlugin as baseCreatePlugin,
  fileExists,
  getCacheFile,
  getCode,
  getOutFile,
  SIMPLE_PKG_DIR,
  simplePkg,
  TEST_ROOT,
  TMP_DIR,
} from "./helpers";

describe.each(BUNDLERS)("build-esm [bundler=%s]", (bundler) => {

const CACHE_DIR = path.join(TMP_DIR, "esm", bundler);

function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
  return baseCreatePlugin({ outDir: CACHE_DIR, writeOutFiles: true, bundler, ...opts });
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

    assertDefined(await plugin.resolveImport("simple-pkg")) as string;
    const mod = await import(getOutFile(plugin));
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

    assertDefined(await plugin.resolveImport("simple-pkg")) as string;
    expect(fileExists(getCacheFile(plugin))).toBe(true);
  }, 30_000);
});

describe("External packages in bundle output", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("bare specifiers are externalized by default", async () => {
    const plugin = createPlugin({
      packages: [
        {
          name: "default-ext",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-external.mjs"),
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("default-ext")) as string;
    const content = getCode(plugin, "default-ext");
    // some-external is externalized by default (bare specifier)
    expect(content).toContain("some-external");
    // local code is still bundled
    expect(content).toContain("useSomething");
  }, 30_000);

  it('negated string embeds a dependency ("!date-fns")', async () => {
    const plugin = createPlugin({
      packages: [
        {
          name: "negated-ext",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-mixed-external.mjs"),
          external: ["!date-fns"],
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("negated-ext")) as string;
    const content = getCode(plugin, "negated-ext");
    // some-external stays external (default)
    expect(content).toContain("some-external");
    // date-fns is bundled because of negation
    expect(content).not.toContain('from"date-fns"');
    expect(content).not.toContain("from 'date-fns'");
    expect(content).toContain("useAddDays");
  }, 30_000);

  it("Record<string, boolean> controls external per dependency", async () => {
    const plugin = createPlugin({
      packages: [
        {
          name: "record-ext",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-mixed-external.mjs"),
          external: { "date-fns": false, "some-external": true },
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("record-ext")) as string;
    const content = getCode(plugin, "record-ext");
    // some-external stays external (explicit true)
    expect(content).toContain("some-external");
    // date-fns is bundled (explicit false)
    expect(content).not.toContain('from"date-fns"');
    expect(content).not.toContain("from 'date-fns'");
    expect(content).toContain("useAddDays");
  }, 30_000);

  it("callback returning false embeds a dependency", async () => {
    const plugin = createPlugin({
      packages: [
        {
          name: "callback-embed",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-mixed-external.mjs"),
          external: (source) => {
            if (source === "date-fns" || source.startsWith("date-fns/")) {
              return false;
            }
            return undefined;
          },
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("callback-embed")) as string;
    const content = getCode(plugin, "callback-embed");
    expect(content).toContain("some-external");
    expect(content).not.toContain('from"date-fns"');
    expect(content).not.toContain("from 'date-fns'");
    expect(content).toContain("useAddDays");
  }, 30_000);

  it("per-package external merges with global (package wins)", async () => {
    const plugin = createPlugin({
      // Global: embed date-fns
      external: { "date-fns": false },
      packages: [
        {
          name: "merge-ext",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-mixed-external.mjs"),
          // Per-package: no opinion on date-fns → global's "false" applies
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("merge-ext")) as string;
    const content = getCode(plugin, "merge-ext");
    // some-external stays external (default)
    expect(content).toContain("some-external");
    // date-fns is bundled (global says false, package has no override)
    expect(content).not.toContain('from"date-fns"');
    expect(content).toContain("useAddDays");
  }, 30_000);

  it("external RegExp is supported", async () => {
    const plugin = createPlugin({
      packages: [
        {
          name: "regex-ext",
          subpaths: false,
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-external.mjs"),
          external: [/some-external/],
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("regex-ext")) as string;
    const content = getCode(plugin, "regex-ext");
    expect(content).toContain("some-external");
    expect(content).toContain("useSomething");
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

    assertDefined(await plugin.resolveImport("json-data")) as string;
    expect(fileExists(getCacheFile(plugin))).toBe(true);

    const content = getCode(plugin, "json-data");
    expect(content).toContain("test-data");
  }, 30_000);
});

describe("Dynamic imports", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("bundles a module with dynamic import syntax", async () => {
    const dynEntry = path.join(SIMPLE_PKG_DIR, "src", "dynamic-entry.mjs");
    const plugin = createPlugin({
      packages: [{ name: "dynamic-mod", subpaths: false, entryPoint: dynEntry }],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("dynamic-mod")) as string;
    expect(fileExists(getCacheFile(plugin))).toBe(true);

    const mod = await import(getOutFile(plugin, "dynamic-mod"));
    expect(mod.DYNAMIC_FLAG).toBe(true);
  }, 30_000);
});

describe("Scoped package names", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("handles scoped package name and subpath resolution", async () => {
    const plugin = createPlugin({
      packages: [{ name: "@scope/my-lib", entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"), subpaths: true }],
    });
    plugin.init(TEST_ROOT);

    const resolved = assertDefined(await plugin.resolveImport("@scope/my-lib")) as string;
    // ESM packages now resolve to virtual proxy
    expect(resolved).toBe("\0vite-fuse:@scope/my-lib");
    const outfile = getOutFile(plugin, "@scope/my-lib");
    expect(outfile).toContain("scope_my-lib.mjs");
    expect(fileExists(getCacheFile(plugin))).toBe(true);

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

    const main = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
    // Main (no query) resolves to virtual proxy
    expect(main).toBe("\0vite-fuse:simple-pkg");
    // With query, falls through to outfile path for Vite's asset pipeline
    const outfile = getOutFile(plugin);
    expect(await plugin.resolveImport("simple-pkg?raw")).toBe(`${outfile}?raw`);
    expect(await plugin.resolveImport("simple-pkg?inline&direct")).toBe(`${outfile}?inline&direct`);
  }, 30_000);

  it("preserves #hash suffix on the resolved outFile path", async () => {
    const plugin = createPlugin({ packages: [simplePkg()] });
    plugin.init(TEST_ROOT);

    const main = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
    expect(main).toBe("\0vite-fuse:simple-pkg");
    const outfile = getOutFile(plugin);
    expect(await plugin.resolveImport("simple-pkg#worker")).toBe(`${outfile}#worker`);
  }, 30_000);
});

describe("Circular dependencies", () => {
  beforeEach(() => {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  });

  it("bundles modules with circular imports correctly", async () => {
    const plugin = createPlugin({
      packages: [{ name: "circular", subpaths: false, entryPoint: path.join(SIMPLE_PKG_DIR, "src", "circular-a.mts") }],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("circular")) as string;
    const mod = await import(getOutFile(plugin, "circular"));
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
          entryPoint: path.join(SIMPLE_PKG_DIR, "src", "barrel-entry.mjs"),
        },
      ],
    });
    plugin.init(TEST_ROOT);

    assertDefined(await plugin.resolveImport("barrel-pkg")) as string;
    const mod = await import(getOutFile(plugin, "barrel-pkg"));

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

}); // describe.each(BUNDLERS)
