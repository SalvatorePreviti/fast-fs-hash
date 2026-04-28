import { rmSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FusedPackage } from "../../packages/vite-plugin-fuse/src/fused-package/FusedPackage";
import {
  assertDefined,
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

describe("build-esm", () => {
  const CACHE_DIR = path.join(TMP_DIR, "esm");

  function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
    return baseCreatePlugin({ outDir: CACHE_DIR, ...opts });
  }

  describe("ESM import validation", () => {
    beforeAll(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("built bundle is valid ESM with named exports and re-exports", async () => {
      const plugin = createPlugin({ bundles: [simplePkg({ writeOutFiles: true })] });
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

  describe("Internal option", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("respects internal option without failing the build", async () => {
      const plugin = createPlugin({
        bundles: [simplePkg({ internal: ["nonexistent-dep"], writeOutFiles: true })],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      expect(fileExists(getCacheFile(plugin))).toBe(true);
    }, 30_000);
  });

  describe("Internal packages in bundle output", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("bare specifiers are externalized by default", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "default-ext",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-external.mjs"),
            writeOutFiles: true,
          }),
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

    it("string internal bundles a dependency", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "string-embed",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-mixed-external.mjs"),
            internal: ["date-fns"],
            writeOutFiles: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("string-embed")) as string;
      const content = getCode(plugin, "string-embed");
      // some-external stays external (default)
      expect(content).toContain("some-external");
      // date-fns is bundled because of internal
      expect(content).not.toContain('from"date-fns"');
      expect(content).not.toContain("from 'date-fns'");
      expect(content).toContain("useAddDays");
    }, 30_000);

    it("Record<string, boolean> controls internal per dependency", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "record-embed",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-mixed-external.mjs"),
            internal: { "date-fns": true },
            writeOutFiles: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("record-embed")) as string;
      const content = getCode(plugin, "record-embed");
      // some-external stays external (default)
      expect(content).toContain("some-external");
      // date-fns is bundled (internal: true)
      expect(content).not.toContain('from"date-fns"');
      expect(content).not.toContain("from 'date-fns'");
      expect(content).toContain("useAddDays");
    }, 30_000);

    it("RegExp internal bundles matching dependencies", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "regex-embed",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "with-mixed-external.mjs"),
            internal: [/date-fns/],
            writeOutFiles: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("regex-embed")) as string;
      const content = getCode(plugin, "regex-embed");
      // some-external stays external (not matched by regex)
      expect(content).toContain("some-external");
      // date-fns is bundled (matched by regex)
      expect(content).not.toContain('from"date-fns"');
      expect(content).not.toContain("from 'date-fns'");
      expect(content).toContain("useAddDays");
    }, 30_000);
  });

  describe("JSON imports", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("bundles a JSON entry point correctly", async () => {
      const jsonEntry = path.join(SIMPLE_PKG_DIR, "src", "data.json");
      const plugin = createPlugin({
        bundles: [new FusedPackage({ name: "json-data", subpaths: false, entryPoint: jsonEntry, writeOutFiles: true })],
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
        bundles: [
          new FusedPackage({ name: "dynamic-mod", subpaths: false, entryPoint: dynEntry, writeOutFiles: true }),
        ],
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
        bundles: [
          new FusedPackage({
            name: "@scope/my-lib",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: true,
            writeOutFiles: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const resolved = assertDefined(await plugin.resolveImport("@scope/my-lib")) as string;
      // ESM packages now resolve to virtual proxy
      expect(resolved).toBe("virtual:vite-fuse:@scope/my-lib");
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
      const plugin = createPlugin({ bundles: [simplePkg({ writeOutFiles: true })] });
      plugin.init(TEST_ROOT);

      const main = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      // Main (no query) resolves to virtual proxy
      expect(main).toBe("virtual:vite-fuse:simple-pkg");
      // With query, falls through to outfile path for Vite's asset pipeline
      const outfile = getOutFile(plugin);
      expect(await plugin.resolveImport("simple-pkg?raw")).toBe(`${outfile}?raw`);
      expect(await plugin.resolveImport("simple-pkg?inline&direct")).toBe(`${outfile}?inline&direct`);
    }, 30_000);

    it("preserves #hash suffix on the resolved outFile path", async () => {
      const plugin = createPlugin({ bundles: [simplePkg({ writeOutFiles: true })] });
      plugin.init(TEST_ROOT);

      const main = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      expect(main).toBe("virtual:vite-fuse:simple-pkg");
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
        bundles: [
          new FusedPackage({
            name: "circular",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "circular-a.mts"),
            writeOutFiles: true,
          }),
        ],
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
        bundles: [
          new FusedPackage({
            name: "barrel-pkg",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "barrel-entry.mjs"),
            writeOutFiles: true,
          }),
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
});
