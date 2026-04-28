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

describe("build-typescript", () => {
  const CACHE_DIR = path.join(TMP_DIR, "typescript");

  function createPlugin(opts: Parameters<typeof baseCreatePlugin>[0]) {
    return baseCreatePlugin({ outDir: CACHE_DIR, ...opts });
  }

  describe("TypeScript entry points", () => {
    beforeAll(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("bundles TypeScript entries with typed exports, classes, and sourcemap", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "ts-pkg",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "ts-entry.ts"),
            writeOutFiles: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("ts-pkg")) as string;
      const outfile = getOutFile(plugin, "ts-pkg");
      const mod = await import(outfile);

      // Typed function exports
      expect(mod.createConfig("test", 42)).toEqual({ name: "test", value: 42 });
      expect(mod.DEFAULT_CONFIG).toEqual({ name: "default", value: 0 });

      // TypeScript class with methods
      const svc = new mod.TypedService("LOG");
      expect(svc.format("hello")).toBe("LOG: hello");

      // Valid sourcemap for TypeScript source (access bundleResult directly
      // since writeOutFiles: true makes loadBundle return null)
      const pkg = assertDefined(plugin.packages.find((p) => p.name === "ts-pkg"));
      const result = assertDefined(pkg.bundleResult?.loadResult);
      const map = typeof result.map === "string" ? JSON.parse(result.map) : result.map;
      expect(map.version).toBe(3);
      expect(map.sources.some((s: string) => s.includes("ts-entry.ts"))).toBe(true);
    }, 30_000);
  });

  describe("TSX and React handling", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("bundles a .tsx component with react as external", async () => {
      const plugin = createPlugin({
        bundles: [
          new FusedPackage({
            name: "react-comp",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "react-component.tsx"),
            writeOutFiles: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("react-comp")) as string;
      const content = getCode(plugin, "react-comp");
      // JSX should be compiled away — no raw JSX in output
      expect(content).not.toContain("<h1");
      // Component functions are exported
      expect(content).toContain("Greeting");
      expect(content).toContain("Counter");
      expect(content).toContain("COMPONENT_VERSION");
      // React is kept as an external import
      expect(content).toContain("react");
    }, 30_000);

    it("fuses react with subpath imports to same bundle", async () => {
      const plugin = createPlugin({
        bundles: [new FusedPackage({ name: "react", subpaths: false, writeOutFiles: true })],
      });
      plugin.init(TEST_ROOT);

      const resolved = assertDefined(await plugin.resolveImport("react")) as string;
      expect(fileExists(getCacheFile(plugin))).toBe(true);

      const mod = await import(resolved);
      // React is CJS-based; after bundling, exports may be on default or as named re-exports.
      const React = mod.default ?? mod;
      expect(React.createElement).toBeTypeOf("function");
      expect(React.useState).toBeTypeOf("function");
      expect(React.useEffect).toBeTypeOf("function");
      expect(React.useRef).toBeTypeOf("function");
      expect(React.memo).toBeTypeOf("function");

      // Subpath imports resolve to same bundle
      const jsx = await plugin.resolveImport("react/jsx-runtime");
      const jsxDev = await plugin.resolveImport("react/jsx-dev-runtime");
      expect(resolved).toBe(jsx);
      expect(resolved).toBe(jsxDev);
    }, 30_000);

    it("fuses react-dom from node_modules", async () => {
      const plugin = createPlugin({
        bundles: [new FusedPackage({ name: "react-dom", subpaths: false, writeOutFiles: true })],
      });
      plugin.init(TEST_ROOT);

      const resolved = assertDefined(await plugin.resolveImport("react-dom")) as string;
      expect(resolved).toBeTruthy();
      expect(fileExists(getCacheFile(plugin))).toBe(true);
      const content = getCode(plugin, "react-dom");
      expect(content.length).toBeGreaterThan(0);
      // react should be external in the bundle
      expect(content).toContain("react");
    }, 30_000);
  });

  describe("Name preservation", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("preserves function and class names across package types", async () => {
      const plugin = createPlugin({
        bundles: [
          simplePkg({ writeOutFiles: true }),
          new FusedPackage({
            name: "ts-class",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "ts-entry.ts"),
            writeOutFiles: true,
          }),
          new FusedPackage({
            name: "barrel-pkg",
            subpaths: false,
            entryPoint: path.join(SIMPLE_PKG_DIR, "src", "barrel-entry.mjs"),
            writeOutFiles: true,
          }),
        ],
      });
      plugin.init(TEST_ROOT);

      // JS function names
      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      const simpleMod = await import(getOutFile(plugin, "simple-pkg"));
      expect(simpleMod.add.name).toBe("add");
      expect(simpleMod.greet.name).toBe("greet");
      expect(simpleMod.multiply.name).toBe("multiply");
      expect(simpleMod.capitalize.name).toBe("capitalize");

      // TS class names
      assertDefined(await plugin.resolveImport("ts-class")) as string;
      const tsMod = await import(getOutFile(plugin, "ts-class"));
      expect(tsMod.TypedService.name).toBe("TypedService");
      expect(new tsMod.TypedService("X").constructor.name).toBe("TypedService");

      // Barrel-exported class names
      assertDefined(await plugin.resolveImport("barrel-pkg")) as string;
      const barrelMod = await import(getOutFile(plugin, "barrel-pkg"));
      expect(barrelMod.X.name).toBe("X");
    }, 30_000);
  });

  describe("Sourcemap validation", () => {
    beforeEach(() => {
      rmSync(CACHE_DIR, { recursive: true, force: true });
    });

    it("produces valid sourcemaps with sources, content, and mappings", async () => {
      const plugin = createPlugin({ bundles: [simplePkg({ writeOutFiles: true })] });
      plugin.init(TEST_ROOT);

      assertDefined(await plugin.resolveImport("simple-pkg")) as string;
      // Access bundleResult directly since writeOutFiles: true makes loadBundle return null
      const pkg = plugin.packages[0];
      const result = assertDefined(pkg.bundleResult?.loadResult);
      expect(result.map).toBeTruthy();

      const map = typeof result.map === "string" ? JSON.parse(result.map) : result.map;
      expect(map.version).toBe(3);

      // Sources reference original file paths
      expect(Array.isArray(map.sources)).toBe(true);
      expect(map.sources.length).toBeGreaterThan(0);
      const hasOriginalPaths = map.sources.some(
        (s: string) => s.includes("index.mjs") || s.includes("math.mts") || s.includes("greet.mjs")
      );
      expect(hasOriginalPaths).toBe(true);

      // sourcesContent for debugging
      expect(Array.isArray(map.sourcesContent)).toBe(true);
      expect(map.sourcesContent.length).toBe(map.sources.length);
      expect(map.sourcesContent.some((c: string | null) => c && c.length > 0)).toBe(true);

      // Valid mappings string
      expect(typeof map.mappings).toBe("string");
      expect(map.mappings.length).toBeGreaterThan(0);
    }, 30_000);
  });
});
