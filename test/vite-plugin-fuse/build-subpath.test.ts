import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FusedPackage } from "../../packages/vite-plugin-fuse/src/fused-package/FusedPackage";
import {
  assertDefined,
  createPlugin as baseCreatePlugin,
  CJS_SUBPATH_DIR,
  cjsSubpathPkg,
  fileExists,
  getCacheFile,
  getCode,
  getModuleId,
  SIMPLE_PKG_DIR,
  simplePkg,
  TEST_ROOT,
  TMP_DIR,
} from "./helpers";

describe("build-subpath", () => {
  const CACHE_DIR = path.join(TMP_DIR, "subpath");

  function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
    return baseCreatePlugin({ outDir: CACHE_DIR, ...opts });
  }

  describe("Subpath proxy resolution", () => {
    beforeAll(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
      expect(existsSync(path.join(SIMPLE_PKG_DIR, "src", "index.mjs"))).toBe(true);
    });

    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("creates main entry proxy with subpaths: true", () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg).toBeDefined();
      expect(pkg.subpaths.length).toBe(1);
      expect(pkg.subpaths[0].specifier).toBe("simple-pkg");
    });

    it("main import resolves to virtual proxy ID", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      const main = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      expect(main).toBe("virtual:vite-fuse:simple-pkg");
      expect(fileExists(getCacheFile(plugin))).toBe(true);
    }, 30_000);

    it("unknown subpath imports fall back to the main virtual proxy", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      const main = await plugin.resolveImport("simple-pkg");
      const unknown = await plugin.resolveImport("simple-pkg/nonexistent/deep");
      const utils = await plugin.resolveImport("simple-pkg/utils");

      expect(unknown).toBe(main);
      expect(utils).toBe(main);
      expect(main).toBe("virtual:vite-fuse:simple-pkg");
    }, 30_000);

    it("concurrent resolves share the same build promise", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      const results = await Promise.all([
        plugin.resolveImport("simple-pkg"),
        plugin.resolveImport("simple-pkg/utils"),
        plugin.resolveImport("simple-pkg/nonexistent"),
      ]);

      // All resolve to main proxy
      const mainId = "virtual:vite-fuse:simple-pkg";
      for (const r of results) {
        expect(r).toBe(mainId);
      }

      // Only one build occurred
      expect(plugin.packages[0].built).toBe(true);
    }, 30_000);
  });

  describe("Subpath proxy code generation", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("loadBundle returns proxy code for main entry virtual ID", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg"));
      const result = assertDefined(await plugin.loadBundle("virtual:vite-fuse:simple-pkg"));

      expect(result.code).toBeTruthy();
      expect(result.code).toContain("vite-fuse-bundle:simple-pkg");
    }, 30_000);

    it("main entry proxy uses explicit exports and does not leak __vf$ symbols", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg"));
      const result = assertDefined(await plugin.loadBundle("virtual:vite-fuse:simple-pkg"));

      // Should use explicit named exports, not export *
      expect(result.code).toMatch(/export\s*\{/);
      expect(result.code).not.toContain("__vf$");
    }, 30_000);

    it("loadBundle returns null for unknown virtual IDs", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg"));
      expect(await plugin.loadBundle("virtual:vite-fuse:unknown-pkg")).toBeNull();
    }, 30_000);

    it("subpaths disabled: imports fall through to outfile, no virtual proxies", async () => {
      const plugin = createPlugin({
        bundles: [simplePkg({ subpaths: false })],
      });
      plugin.init(TEST_ROOT);

      const main = await plugin.resolveImport("simple-pkg");
      expect(main).toBe(getModuleId(plugin));

      const utils = await plugin.resolveImport("simple-pkg/utils");
      expect(utils).toBe(getModuleId(plugin));

      const pkg = plugin.packages[0];
      expect(pkg.subpaths.length).toBe(0);
    }, 30_000);
  });

  describe("Subpath bundle content", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("bundle contains expected exports", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg"));
      const content = getCode(plugin);

      expect(content).toContain("add");
      expect(content).toContain("greet");
      expect(content).toContain("VERSION");
    }, 30_000);

    it("main entry default export is preserved", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [simplePkg({ writeOutFiles: true })],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg"));
      const outfile = plugin.packages[0].outFile;
      const mod = await import(outfile);

      expect(mod.default).toBeDefined();
      expect(mod.default.VERSION).toBe("1.0.0");
      expect(typeof mod.default.add).toBe("function");
      expect(typeof mod.default.greet).toBe("function");
    }, 30_000);
  });

  describe("Subpath with cache", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("subpath metadata is restored from cache on second run", async () => {
      const plugin1 = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin1.init(TEST_ROOT);

      await plugin1.resolveImport("simple-pkg");
      const pkg1 = plugin1.packages[0];
      const mainSub1 = assertDefined(pkg1.subpathMap.get("simple-pkg"));
      expect(mainSub1.exportNames.length).toBeGreaterThan(0);

      const firstExportNames = [...mainSub1.exportNames];
      const firstHasDefault = mainSub1.hasDefaultExport;
      plugin1.dispose();

      const plugin2 = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin2.init(TEST_ROOT);

      await plugin2.resolveImport("simple-pkg");
      const pkg2 = plugin2.packages[0];
      const mainSub2 = assertDefined(pkg2.subpathMap.get("simple-pkg"));

      expect(mainSub2.exportNames).toEqual(firstExportNames);
      expect(mainSub2.hasDefaultExport).toBe(firstHasDefault);

      const proxyResult = assertDefined(await plugin2.loadBundle("virtual:vite-fuse:simple-pkg"));
      expect(proxyResult.code).toContain("vite-fuse-bundle:simple-pkg");
      plugin2.dispose();
    }, 60_000);
  });

  describe("Subpath with aliases", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("alias resolves to virtual proxy; original name does not", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [simplePkg({ aliases: ["my-alias"] })],
      });
      plugin.init(TEST_ROOT);

      const main = assertDefined(await plugin.resolveImport("my-alias")) as string;
      expect(main).toBe("virtual:vite-fuse:simple-pkg");

      // Subpath with alias falls back to main
      const utils = await plugin.resolveImport("my-alias/utils");
      expect(utils).toBe(main);

      // Original name no longer resolves
      expect(await plugin.resolveImport("simple-pkg")).toBeNull();
    }, 30_000);
  });

  describe("Subpath with scoped packages", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("scoped packages support subpath proxying", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          new FusedPackage({
            name: "@scope/my-lib",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const main = assertDefined(await plugin.resolveImport("@scope/my-lib")) as string;
      expect(main).toBe("virtual:vite-fuse:@scope/my-lib");

      // Unknown scoped subpath falls back to main virtual proxy
      const deep = await plugin.resolveImport("@scope/my-lib/nonexistent/deep");
      expect(deep).toBe(main);
    }, 30_000);
  });

  describe("Packages without exports field", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("packages without matching exports still get a main entry proxy", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          new FusedPackage({
            name: "no-exports-pkg",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "folder", "math.mts"),
            subpaths: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const main = await plugin.resolveImport("no-exports-pkg");
      expect(main).toBe("virtual:vite-fuse:no-exports-pkg");

      const sub = await plugin.resolveImport("no-exports-pkg/something");
      expect(main).toBe(sub);
    }, 30_000);
  });

  const CJS_CACHE_DIR = path.join(TMP_DIR, "cjs-subpath");

  describe("CJS subpath exports", () => {
    beforeAll(() => {
      rmSync(CJS_CACHE_DIR, { recursive: true, force: true });
      expect(existsSync(path.join(CJS_SUBPATH_DIR, "index.cts"))).toBe(true);
    });

    beforeEach(() => {
      rmSync(CJS_CACHE_DIR, { recursive: true, force: true });
    });

    it("CJS package gets main entry proxy", () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg).toBeDefined();
      expect(pkg.subpaths.length).toBe(1);
      expect(pkg.subpaths[0].specifier).toBe("cjs-subpath-pkg");
    });

    it("builds CJS package and produces valid bundle code", async () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("cjs-subpath-pkg"));
      const code = getCode(plugin);

      expect(code).toContain("add");
      expect(code).toContain("multiply");
      expect(code).toContain("capitalize");
      expect(code).toContain("lowercase");
    }, 30_000);

    it("CJS main entry proxy uses module.exports = require(...)", async () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("cjs-subpath-pkg"));
      const result = assertDefined(await plugin.loadBundle("virtual:vite-fuse:cjs-subpath-pkg"));

      expect(result.code).toContain("vite-fuse-bundle:cjs-subpath-pkg");
      expect(result.code).toMatch(/module\.exports\s*=\s*require\(/);
    }, 30_000);

    it("CJS main entry bundle contains expected code", async () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("cjs-subpath-pkg"));
      const code = getCode(plugin);

      expect(code).toContain("add");
      expect(code).toContain("multiply");
      expect(code).toContain("capitalize");
      expect(code).toContain("lowercase");
      expect(code).toContain("VERSION");
    }, 30_000);

    it("unknown CJS subpath falls back to main virtual proxy", async () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      const main = assertDefined(await plugin.resolveImport("cjs-subpath-pkg")) as string;
      const unknown = await plugin.resolveImport("cjs-subpath-pkg/nonexistent");

      expect(unknown).toBe(main);
      expect(main).toBe("virtual:vite-fuse:cjs-subpath-pkg");
    }, 30_000);
  });
});
