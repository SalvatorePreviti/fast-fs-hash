import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FusedPackage } from "../packages/vite-plugin-fuse/src/core/FusedPackage";
import {
  assertDefined,
  createPlugin as baseCreatePlugin,
  CJS_SUBPATH_DIR,
  cjsSubpathPkg,
  fileExists,
  getCacheFile,
  getCode,
  getModuleId,
  getOutFile,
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

  describe("Subpath export resolution", () => {
    beforeAll(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
      expect(existsSync(path.join(SIMPLE_PKG_DIR, "src", "index.mjs"))).toBe(true);
      expect(existsSync(path.join(SIMPLE_PKG_DIR, "src", "utils.mjs"))).toBe(true);
    });

    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("discovers subpath exports from package.json exports field", () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg).toBeDefined();
      expect(pkg.subpathInfo?.subpaths.length).toBeGreaterThan(0);

      // simple-pkg exports: ./utils, ./data, ./math, ./dynamic
      const specifiers = pkg.subpathInfo?.subpaths.map((s) => s.specifier);
      expect(specifiers).toContain("simple-pkg/utils");
      expect(specifiers).toContain("simple-pkg/math");
      expect(specifiers).toContain("simple-pkg/dynamic");
    });

    it("resolves all imports (including main) to virtual proxy IDs", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      const main = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const utils = assertDefined(await plugin.resolveImport("simple-pkg/utils")) as string;
      const math = assertDefined(await plugin.resolveImport("simple-pkg/math")) as string;

      // Main import now also resolves to virtual proxy ID
      expect(main).toBe("virtual:vite-fuse:simple-pkg");

      // Known subpaths resolve to virtual proxy IDs
      expect(utils).toBe("virtual:vite-fuse:simple-pkg/utils");
      expect(math).toBe("virtual:vite-fuse:simple-pkg/math");

      // The cache file still exists on disk
      expect(fileExists(getCacheFile(plugin))).toBe(true);
    }, 30_000);

    it("resolves unknown subpath imports to the main virtual proxy (fallback)", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      const main = await plugin.resolveImport("simple-pkg");
      const unknown = await plugin.resolveImport("simple-pkg/nonexistent/deep");

      // Unknown subpaths fall back to the main virtual proxy
      expect(unknown).toBe(main);
      expect(main).toBe("virtual:vite-fuse:simple-pkg");
    }, 30_000);

    it("concurrent subpath resolves share the same build promise", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      const results = await Promise.all([
        plugin.resolveImport("simple-pkg"),
        plugin.resolveImport("simple-pkg/utils"),
        plugin.resolveImport("simple-pkg/math"),
        plugin.resolveImport("simple-pkg/nonexistent"),
      ]);

      // Main and unknown subpath resolve to same virtual proxy
      expect(results[0]).toBe(results[3]);
      expect(results[0]).toBe("virtual:vite-fuse:simple-pkg");

      // Known subpaths resolve to virtual IDs
      expect(results[1]).toBe("virtual:vite-fuse:simple-pkg/utils");
      expect(results[2]).toBe("virtual:vite-fuse:simple-pkg/math");
    }, 30_000);
  });

  describe("Subpath proxy code generation", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("loadBundle returns proxy code for virtual subpath IDs", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      // Trigger build
      assertDefined(await plugin.resolveImport("simple-pkg")) as string;

      // Load proxy for utils subpath
      const utilsResult = assertDefined(await plugin.loadBundle("virtual:vite-fuse:simple-pkg/utils"));
      expect(utilsResult.code).toContain("__vf$");
      expect(utilsResult.code).toContain("vite-fuse-bundle:simple-pkg"); // references virtual bundle moduleId

      // Proxy should re-export known names from utils.mjs
      expect(utilsResult.code).toContain("capitalize");
      expect(utilsResult.code).toContain("lowercase");
      expect(utilsResult.code).toContain("UTILS_SINGLETON");
    }, 30_000);

    it("main entry proxy uses explicit exports and does not leak __vf$ symbols", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const mainResult = assertDefined(await plugin.loadBundle("virtual:vite-fuse:simple-pkg"));

      // Main proxy should NOT use export * (which would leak __vf$ symbols)
      expect(mainResult.code).not.toContain("export *");

      // Main proxy should explicitly re-export the original public names
      expect(mainResult.code).toContain("add");
      expect(mainResult.code).toContain("multiply");
      expect(mainResult.code).toContain("greet");
      expect(mainResult.code).toContain("capitalize");
      expect(mainResult.code).toContain("VERSION");

      // Main proxy must NOT expose internal __vf$ re-export symbols
      expect(mainResult.code).not.toContain("__vf$");

      // Should still re-export default
      expect(mainResult.code).toContain("default");
    }, 30_000);

    it("loadBundle returns proxy code for math subpath", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      await plugin.resolveImport("simple-pkg");

      const mathResult = assertDefined(await plugin.loadBundle("virtual:vite-fuse:simple-pkg/math"));
      expect(mathResult.code).toContain("add");
      expect(mathResult.code).toContain("multiply");
    }, 30_000);

    it("loadBundle returns null for unknown virtual IDs", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      await plugin.resolveImport("simple-pkg");

      expect(await plugin.loadBundle("virtual:vite-fuse:nonexistent/module")).toBeNull();
    }, 30_000);

    it("proxy code is syntactically valid ESM", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [simplePkg({ writeOutFiles: true })],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const utilsResult = assertDefined(await plugin.loadBundle("virtual:vite-fuse:simple-pkg/utils"));

      // Write proxy to a temp file and verify it can be parsed
      const tmpDir = path.join(TEST_ROOT, ".tmp-subpath-proxy-test");
      mkdirSync(tmpDir, { recursive: true });
      const proxyFile = path.join(tmpDir, "utils-proxy.mjs");

      try {
        writeFileSync(proxyFile, utilsResult.code);
        // Dynamically import to verify it's valid ESM
        const proxyMod = await import(proxyFile);

        // Verify named exports from utils.mjs are available
        expect(typeof proxyMod.capitalize).toBe("function");
        expect(typeof proxyMod.lowercase).toBe("function");
        expect(proxyMod.UTILS_SINGLETON).toBeDefined();
        expect(proxyMod.UTILS_SINGLETON.id).toBe("utils-singleton");

        // Verify the proxy functions actually work
        expect(proxyMod.capitalize("hello")).toBe("Hello");
        expect(proxyMod.lowercase("HELLO")).toBe("hello");
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 30_000);
  });

  describe("Subpath instance equality", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("shared bindings have identical references across main and subpath", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [simplePkg({ writeOutFiles: true })],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const outfile = getOutFile(plugin);
      const utilsProxy = assertDefined(await plugin.loadBundle("virtual:vite-fuse:simple-pkg/utils"));

      // The proxy MUST use live binding re-exports (individual prefixed names),
      // not namespace destructuring.
      expect(utilsProxy.code).toContain("__vf$0$capitalize as capitalize");
      expect(utilsProxy.code).toContain("__vf$0$lowercase as lowercase");
      expect(utilsProxy.code).toContain("__vf$0$UTILS_SINGLETON as UTILS_SINGLETON");
      expect(utilsProxy.code).not.toContain("const {");

      // In the bundle, prefixed and direct exports MUST be the same binding.
      // This guarantees module identity in Vite's dev server (which has
      // consistent module caching, unlike vitest's test-time dynamic import).
      const mainMod = await import(outfile);
      expect(mainMod.__vf$0$capitalize).toBe(mainMod.capitalize);
      expect(mainMod.__vf$0$lowercase).toBe(mainMod.lowercase);
      expect(mainMod.__vf$0$UTILS_SINGLETON).toBe(mainMod.UTILS_SINGLETON);

      // Verify functions work correctly
      expect(mainMod.capitalize("hello")).toBe("Hello");
      expect(mainMod.lowercase("HELLO")).toBe("hello");
    }, 30_000);

    it("math subpath shares function identity with main entry", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [simplePkg({ writeOutFiles: true })],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const outfile = getOutFile(plugin);
      const mathProxy = assertDefined(await plugin.loadBundle("virtual:vite-fuse:simple-pkg/math"));

      // The proxy MUST use live binding re-exports
      expect(mathProxy.code).toContain("__vf$2$add as add");
      expect(mathProxy.code).toContain("__vf$2$multiply as multiply");
      expect(mathProxy.code).not.toContain("const {");

      // In the bundle, prefixed and direct exports MUST be the same binding.
      const mainMod = await import(outfile);
      expect(mainMod.__vf$2$add).toBe(mainMod.add);
      expect(mainMod.__vf$2$multiply).toBe(mainMod.multiply);

      // Verify they produce correct results
      expect(mainMod.add(2, 3)).toBe(5);
      expect(mainMod.multiply(3, 4)).toBe(12);
    }, 30_000);

    it("subpath resolved before main entry still shares identity (build ordering)", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [simplePkg({ writeOutFiles: true })],
      });
      plugin.init(TEST_ROOT);

      // Resolve subpath FIRST — this must trigger the full build and wait for it.
      const utilsVirtualId = assertDefined(await plugin.resolveImport("simple-pkg/utils")) as string;
      expect(utilsVirtualId).toContain("simple-pkg/utils");

      // Then resolve the main entry — should reuse the same completed build.
      const mainVirtualId = assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      expect(mainVirtualId).toContain("simple-pkg");

      // Both should load successfully and share binding identity.
      const outfile = getOutFile(plugin);
      const mainMod = await import(outfile);

      // Verify the main entry has the expected exports
      expect(mainMod.UTILS_SINGLETON).toBeDefined();
      expect(mainMod.UTILS_SINGLETON.id).toBe("utils-singleton");
      expect(typeof mainMod.capitalize).toBe("function");
      expect(typeof mainMod.add).toBe("function");

      // Verify prefixed bindings from the utils subpath match the main entry
      expect(mainMod.__vf$0$UTILS_SINGLETON).toBe(mainMod.UTILS_SINGLETON);
      expect(mainMod.__vf$0$capitalize).toBe(mainMod.capitalize);
    }, 30_000);
  });

  // Separate cache dir for live-binding tests to avoid Node.js module cache
  // collisions: prior tests import the bundle from the same disk path, and
  // Node caches that module. A fresh path guarantees the live-binding bundle
  // (with individual prefixed exports) is loaded instead of the stale module.
  const LIVE_CACHE_DIR = path.join(TMP_DIR, "subpath-live");

  describe("Subpath live bindings", () => {
    beforeEach(() => {
      rmSync(LIVE_CACHE_DIR, { recursive: true, force: true });
    });

    it("mutable let binding reflects updates through the proxy", async () => {
      const plugin = createPlugin({
        outDir: LIVE_CACHE_DIR,
        bundles: [simplePkg({ writeOutFiles: true })],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const mutableProxy = assertDefined(await plugin.loadBundle("virtual:vite-fuse:simple-pkg/mutable"));

      const tmpDir = path.join(TEST_ROOT, ".tmp-subpath-mutable-test");
      mkdirSync(tmpDir, { recursive: true });
      const proxyFile = path.join(tmpDir, "mutable-proxy.mjs");

      try {
        writeFileSync(proxyFile, mutableProxy.code);

        // Use a unique import URL to avoid module cache from prior runs
        const ts = `?t=${Date.now()}`;
        const proxyMod = await import(proxyFile + ts);

        // Initial value
        expect(proxyMod.counter).toBe(0);

        // Mutate via exported function
        proxyMod.increment();
        proxyMod.increment();

        // Live binding: `counter` must reflect the updated value
        expect(proxyMod.counter).toBe(2);
        expect(proxyMod.getCounter()).toBe(2);

        // Reset and verify again
        proxyMod.resetCounter();
        expect(proxyMod.counter).toBe(0);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 30_000);

    it("proxy uses individual prefixed re-exports for live binding support", async () => {
      const plugin = createPlugin({ outDir: LIVE_CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const mutableProxy = assertDefined(await plugin.loadBundle("virtual:vite-fuse:simple-pkg/mutable"));

      // Proxy should contain individual prefixed re-exports (live binding pattern),
      // not namespace destructuring (dead binding pattern).
      expect(mutableProxy.code).toContain("__vf$");
      expect(mutableProxy.code).toMatch(/export\s*\{[^}]*as\s+counter[^}]*\}/);
      expect(mutableProxy.code).toMatch(/export\s*\{[^}]*as\s+increment[^}]*\}/);

      // Should NOT use the dead binding pattern for discovered exports
      expect(mutableProxy.code).not.toContain("__ns");
      expect(mutableProxy.code).not.toContain("export const {");
    }, 30_000);

    it("subpaths disabled: imports fall through to outfile, no virtual proxies", async () => {
      // Explicitly disable subpaths — should not register any subpath exports
      const plugin = createPlugin({
        outDir: LIVE_CACHE_DIR,
        bundles: [simplePkg({ subpaths: false })],
      });
      plugin.init(TEST_ROOT);

      // Main import resolves to the moduleId directly (not a virtual proxy)
      const main = await plugin.resolveImport("simple-pkg");
      expect(main).toBe(getModuleId(plugin));

      // Subpath imports also resolve to moduleId (no subpath map)
      const utils = await plugin.resolveImport("simple-pkg/utils");
      expect(utils).toBe(getModuleId(plugin));

      // No subpaths or subpathMap entries on the package
      const pkg = plugin.packages[0];
      expect(pkg.subpathInfo).toBeNull();
    }, 30_000);
  });

  describe("Subpath bundle content", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("bundle file includes namespace exports for subpaths", async () => {
      const plugin = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const content = getCode(plugin);

      // Bundle should contain namespace exports for subpaths
      expect(content).toContain("__vf$");

      // Main entry exports should still be present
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

      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const outfile = getOutFile(plugin);
      const mod = await import(outfile);

      // Default export should be the object { add, greet, VERSION }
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
      // First run: builds and caches
      const plugin1 = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin1.init(TEST_ROOT);

      await plugin1.resolveImport("simple-pkg");
      const pkg1 = plugin1.packages[0];
      const utilsSub1 = assertDefined(pkg1.subpathInfo?.subpathMap.get("simple-pkg/utils"));
      expect(utilsSub1.exportNames.length).toBeGreaterThan(0);

      // Snapshot export metadata before dispose (dispose clears exportNames via resetBuildState)
      const firstExportNames = [...utilsSub1.exportNames];
      const firstHasDefault = utilsSub1.hasDefaultExport;
      plugin1.dispose();

      // Second run: should hit cache and restore subpath metadata
      const plugin2 = createPlugin({ outDir: CACHE_DIR, bundles: [simplePkg()] });
      plugin2.init(TEST_ROOT);

      await plugin2.resolveImport("simple-pkg");
      const pkg2 = plugin2.packages[0];
      const utilsSub2 = assertDefined(pkg2.subpathInfo?.subpathMap.get("simple-pkg/utils"));

      expect(utilsSub2.exportNames).toEqual(firstExportNames);
      expect(utilsSub2.hasDefaultExport).toBe(firstHasDefault);

      // Proxy should still work
      const proxyResult = assertDefined(await plugin2.loadBundle("virtual:vite-fuse:simple-pkg/utils"));
      expect(proxyResult.code).toContain("capitalize");
      plugin2.dispose();
    }, 60_000);
  });

  describe("Subpath with aliases", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("subpath exports use the alias name, not the original package name", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [simplePkg({ aliases: ["my-alias"] })],
      });
      plugin.init(TEST_ROOT);

      // Main alias resolves to virtual proxy
      const main = assertDefined(await plugin.resolveImport("my-alias")) as string;
      expect(main).toBe("virtual:vite-fuse:simple-pkg");

      // Subpath with alias name works
      const utils = await plugin.resolveImport("my-alias/utils");
      expect(utils).toBe("virtual:vite-fuse:simple-pkg/utils");

      // Original name no longer resolves
      expect(await plugin.resolveImport("simple-pkg")).toBeNull();
      expect(await plugin.resolveImport("simple-pkg/utils")).toBeNull();
    }, 30_000);
  });

  describe("Subpath with scoped packages", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("scoped packages support subpath exports", async () => {
      const plugin = createPlugin({
        outDir: CACHE_DIR,
        bundles: [
          new FusedPackage({
            name: "@scope/my-lib",
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "index.mjs"),
            subpaths: true,
            subpathsPackageExports: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      const main = assertDefined(await plugin.resolveImport("@scope/my-lib")) as string;
      // Main also resolves to virtual proxy now
      expect(main).toBe("virtual:vite-fuse:@scope/my-lib");

      // Subpath exports use the scoped name
      const utils = await plugin.resolveImport("@scope/my-lib/utils");
      expect(utils).toBe("virtual:vite-fuse:@scope/my-lib/utils");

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
      // Use a direct entry point — the package.json exists (from simple-pkg) but the name doesn't match
      // Since it's ESM, the main entry proxy is still created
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

      // Main import resolves to virtual proxy
      const main = await plugin.resolveImport("no-exports-pkg");
      expect(main).toBe("virtual:vite-fuse:no-exports-pkg");

      // Unknown subpaths fall back to main virtual proxy
      const sub = await plugin.resolveImport("no-exports-pkg/something");
      expect(main).toBe(sub);
    }, 30_000);
  });

  const CJS_CACHE_DIR = path.join(TMP_DIR, "cjs-subpath");

  describe("CJS subpath exports", () => {
    beforeAll(() => {
      rmSync(CJS_CACHE_DIR, { recursive: true, force: true });
      expect(existsSync(path.join(CJS_SUBPATH_DIR, "index.cts"))).toBe(true);
      expect(existsSync(path.join(CJS_SUBPATH_DIR, "math.cts"))).toBe(true);
      expect(existsSync(path.join(CJS_SUBPATH_DIR, "strings.cts"))).toBe(true);
    });

    beforeEach(() => {
      rmSync(CJS_CACHE_DIR, { recursive: true, force: true });
    });

    it("discovers subpath exports from CJS package with exports field", () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      expect(pkg).toBeDefined();
      expect(pkg.subpathInfo?.subpaths.length).toBeGreaterThan(1);

      const specifiers = pkg.subpathInfo?.subpaths.map((s) => s.specifier);
      expect(specifiers).toContain("cjs-subpath-pkg/math");
      expect(specifiers).toContain("cjs-subpath-pkg/strings");
    });

    it("resolves CJS subpath imports to virtual proxy IDs", async () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      const main = assertDefined(await plugin.resolveImport("cjs-subpath-pkg")) as string;
      const math = assertDefined(await plugin.resolveImport("cjs-subpath-pkg/math")) as string;
      const strings = assertDefined(await plugin.resolveImport("cjs-subpath-pkg/strings")) as string;

      expect(main).toBe("virtual:vite-fuse:cjs-subpath-pkg");
      expect(math).toBe("virtual:vite-fuse:cjs-subpath-pkg/math");
      expect(strings).toBe("virtual:vite-fuse:cjs-subpath-pkg/strings");
    }, 30_000);

    it("builds CJS package and produces valid bundle code", async () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("cjs-subpath-pkg")) as string;
      const code = getCode(plugin);

      // Bundle should contain the actual function implementations
      expect(code).toContain("add");
      expect(code).toContain("multiply");
      expect(code).toContain("capitalize");
      expect(code).toContain("lowercase");
    }, 30_000);

    it("loadBundle returns proxy code for CJS subpath IDs", async () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("cjs-subpath-pkg")) as string;

      // CJS subpath proxies re-export via module.exports = require(...)
      const mathResult = assertDefined(await plugin.loadBundle("virtual:vite-fuse:cjs-subpath-pkg/math"));
      expect(mathResult.code).toContain("vite-fuse-bundle:cjs-subpath-pkg");
      expect(mathResult.code).toMatch(/module\.exports\s*=\s*require\(/);

      const strResult = assertDefined(await plugin.loadBundle("virtual:vite-fuse:cjs-subpath-pkg/strings"));
      expect(strResult.code).toContain("vite-fuse-bundle:cjs-subpath-pkg");
      expect(strResult.code).toMatch(/module\.exports\s*=\s*require\(/);
    }, 30_000);

    it("CJS subpath proxy produces valid ESM re-export code", async () => {
      const plugin = createPlugin({
        outDir: CJS_CACHE_DIR,
        bundles: [cjsSubpathPkg({ writeOutFiles: true })],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("cjs-subpath-pkg")) as string;
      const mathProxy = assertDefined(await plugin.loadBundle("virtual:vite-fuse:cjs-subpath-pkg/math"));

      // CJS subpath proxy re-exports via module.exports = require(...)
      expect(mathProxy.code).toMatch(/^module\.exports\s*=\s*require\(/);
      expect(mathProxy.code).toContain("cjs-subpath-pkg");

      // The main bundle itself should contain the CJS function implementations
      const bundleCode = getCode(plugin);
      expect(bundleCode).toContain("add");
      expect(bundleCode).toContain("multiply");
    }, 30_000);

    it("CJS main entry bundle contains expected code", async () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("cjs-subpath-pkg")) as string;

      // The bundle itself should contain the CJS implementations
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

    it("CJS subpath metadata is restored from cache on second run", async () => {
      // First run: build and cache
      const plugin1 = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin1.init(TEST_ROOT);

      await plugin1.resolveImport("cjs-subpath-pkg");
      const pkg1 = plugin1.packages[0];
      const mathSub1 = assertDefined(pkg1.subpathInfo?.subpathMap.get("cjs-subpath-pkg/math"));
      expect(mathSub1.exportNames.length).toBeGreaterThan(0);

      const firstExports = [...mathSub1.exportNames];
      const firstDefault = mathSub1.hasDefaultExport;
      plugin1.dispose();

      // Second run: should hit cache and restore subpath metadata
      const plugin2 = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin2.init(TEST_ROOT);

      await plugin2.resolveImport("cjs-subpath-pkg");
      const pkg2 = plugin2.packages[0];
      const mathSub2 = assertDefined(pkg2.subpathInfo?.subpathMap.get("cjs-subpath-pkg/math"));

      expect(mathSub2.exportNames).toEqual(firstExports);
      expect(mathSub2.hasDefaultExport).toBe(firstDefault);

      const proxyResult = assertDefined(await plugin2.loadBundle("virtual:vite-fuse:cjs-subpath-pkg/math"));
      expect(proxyResult.code).toContain("vite-fuse-bundle:cjs-subpath-pkg");
      plugin2.dispose();
    }, 60_000);

    it("CJS package with conditional require/default exports uses require target", () => {
      const plugin = createPlugin({ outDir: CJS_CACHE_DIR, bundles: [cjsSubpathPkg()] });
      plugin.init(TEST_ROOT);

      const pkg = plugin.packages[0];
      // The exports field uses { require: "./math.cts", default: "./math.cts" }
      // resolveExportTarget should pick up the require or default target
      const mathSub = pkg.subpathInfo?.subpathMap.get("cjs-subpath-pkg/math");
      expect(mathSub).toBeDefined();
      expect(mathSub?.entryPoint).toContain("math.cts");
    });
  });
});
