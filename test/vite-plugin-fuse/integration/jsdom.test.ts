/**
 * Integration tests in a jsdom environment.
 *
 * The ViteFuse plugin intercepts bare `import "simple-pkg"` and
 * `import "react"` imports, builds real bundles, and serves them through
 * vitest's normal module resolution — exactly as a consumer project would.
 *
 * Static imports are used to exercise the full resolveId -> load pipeline
 * (virtual \0-prefixed module IDs when writeOutFiles is false, or real
 * outFile paths when writeOutFiles is true).
 *
 * This file is executed by a **child** vitest instance (spawned by the
 * parent test/jsdom.test.ts), NOT the root test runner.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";

import path from "node:path";
import cjsPkgA, {
  add as cjsAdd,
  getBasename as cjsGetBasename,
  getDirname as cjsGetDirname,
  getSubBasename as cjsGetSubBasename,
  getSubDirname as cjsGetSubDirname,
  resolveFromSub as cjsResolveFromSub,
  throwTestError as cjsThrowTestError,
} from "cjs-pkg-a";
import cjsPkgB, {
  dirnameExists as cjsDirnameExists,
  multiply as cjsMultiply,
  resolveFromDir as cjsResolveFromDir,
} from "cjs-pkg-b";
import {
  add as esmMetaAdd,
  dynamicRequireCaptured as esmMetaDynamicRequireCaptured,
  dynamicRequireDirect as esmMetaDynamicRequireDirect,
  dynamicRequireResolve as esmMetaDynamicRequireResolve,
  getBasename as esmMetaGetBasename,
  getDirname as esmMetaGetDirname,
  getFilename as esmMetaGetFilename,
  getImportMetaDirname as esmMetaGetImportMetaDirname,
  getImportMetaFilename as esmMetaGetImportMetaFilename,
  getImportMetaObject as esmMetaGetImportMetaObject,
  getImportMetaResolve as esmMetaGetImportMetaResolve,
  getMetaUrl as esmMetaGetMetaUrl,
  getSubDirname as esmMetaGetSubDirname,
  getSubFilename as esmMetaGetSubFilename,
  getSubImportMetaDirname as esmMetaGetSubImportMetaDirname,
  getSubImportMetaFilename as esmMetaGetSubImportMetaFilename,
  getSubMetaUrl as esmMetaGetSubMetaUrl,
  resolveFromSub as esmMetaResolveFromSub,
  throwSubTestError as esmMetaThrowSubTestError,
  throwTestError as esmMetaThrowTestError,
} from "esm-meta-pkg";
import React, { createElement, memo, useEffect, useRef, useState } from "react";
import * as simplePkg from "simple-pkg";
import { add as esmAdd, greet as esmGreet, multiply as esmMultiply, renamedSecret } from "simple-pkg";
import type { DistanceResult, Point } from "ts-pkg";
import {
  getTsDirname,
  getTsFilename,
  throwTsError,
  createPoint as tsCreatePoint,
  distance as tsDistance,
  throwSubGeometryError as tsThrowSubGeometryError,
} from "ts-pkg";
import { describe, expect, it } from "vitest";

//  - simple-pkg

describe("jsdom: plugin-bundled simple-pkg", () => {
  it("exports work correctly", () => {
    expect(simplePkg.add(10, 20)).toBe(30);
    expect(simplePkg.greet("jsdom")).toBe("Hello, jsdom!");
    expect(simplePkg.VERSION).toBe("1.0.0");
    expect(simplePkg.multiply(5, 6)).toBe(30);
    expect(simplePkg.renamedSecret).toBe("hidden-value");
  });

  it("uses bundle output to build DOM content", () => {
    const el = document.createElement("div");
    el.textContent = simplePkg.greet("World");
    document.body.appendChild(el);

    expect(el).toBeInTheDocument();
    expect(el).toHaveTextContent("Hello, World!");

    document.body.removeChild(el);
  });

  it("renders a list from bundle utility functions", () => {
    const ul = document.createElement("ul");
    const items = ["alice", "bob", "carol"];
    for (let i = 0, len = items.length; i < len; ++i) {
      const li = document.createElement("li");
      li.textContent = simplePkg.capitalize(items[i]);
      ul.appendChild(li);
    }
    document.body.appendChild(ul);

    expect(ul).toBeInTheDocument();
    const listItems = ul.querySelectorAll("li");
    expect(listItems).toHaveLength(3);
    expect(listItems[0]).toHaveTextContent("Alice");
    expect(listItems[1]).toHaveTextContent("Bob");
    expect(listItems[2]).toHaveTextContent("Carol");

    document.body.removeChild(ul);
  });

  it("builds interactive content with bundle functions", () => {
    const container = document.createElement("div");
    container.id = "calc-result";
    container.setAttribute("data-result", String(simplePkg.add(7, 8)));
    container.textContent = `Result: ${simplePkg.add(7, 8)}`;
    document.body.appendChild(container);

    expect(container).toBeInTheDocument();
    expect(container).toHaveAttribute("data-result", "15");
    expect(container).toHaveTextContent("Result: 15");

    document.body.removeChild(container);
  });

  it("applies lowercase utility to DOM content", () => {
    const span = document.createElement("span");
    span.textContent = simplePkg.lowercase("HELLO WORLD");
    document.body.appendChild(span);

    expect(span).toHaveTextContent("hello world");
    expect(span).toBeVisible();

    document.body.removeChild(span);
  });

  it("default export contains expected shape", () => {
    expect(simplePkg.default).toBeDefined();
    expect(simplePkg.default.add).toBeTypeOf("function");
    expect(simplePkg.default.greet).toBeTypeOf("function");
    expect(simplePkg.default.VERSION).toBe("1.0.0");
  });

  it("named/aliased imports work and match namespace export", () => {
    expect(esmAdd).toBeTypeOf("function");
    expect(esmGreet).toBeTypeOf("function");
    expect(esmMultiply).toBeTypeOf("function");

    expect(esmAdd(10, 20)).toBe(30);
    expect(esmGreet("alias")).toBe("Hello, alias!");
    expect(esmMultiply(5, 6)).toBe(30);

    expect(esmAdd).toBe(simplePkg.add);
    expect(esmGreet).toBe(simplePkg.greet);
    expect(esmMultiply).toBe(simplePkg.multiply);
  });

  it("aliased re-export (renamedSecret) works as a named import", () => {
    expect(renamedSecret).toBe("hidden-value");
    expect(renamedSecret).toBe(simplePkg.renamedSecret);
  });
});

//  - CJS packages with platform: "node"

describe("jsdom: cjs-pkg-a (CJS with __filename/__dirname/require)", () => {
  it("exports work and __filename shim returns a string", () => {
    expect(cjsPkgA.add(3, 4)).toBe(7);
    // __filename shim produces a non-empty basename
    expect(typeof cjsPkgA.getBasename()).toBe("string");
    expect(cjsPkgA.getBasename().length).toBeGreaterThan(0);
  });

  it("__dirname shim returns a non-empty string", () => {
    expect(typeof cjsPkgA.getDirname()).toBe("string");
    expect(cjsPkgA.getDirname().length).toBeGreaterThan(0);
  });

  it("named imports work and match default export", () => {
    expect(cjsAdd).toBeTypeOf("function");
    expect(cjsGetBasename).toBeTypeOf("function");
    expect(cjsGetDirname).toBeTypeOf("function");

    expect(cjsAdd(3, 4)).toBe(7);
    expect(cjsAdd).toBe(cjsPkgA.add);
    expect(cjsGetBasename).toBe(cjsPkgA.getBasename);
    expect(cjsGetDirname).toBe(cjsPkgA.getDirname);
  });

  it("throwTestError named import works and stack trace is meaningful", () => {
    expect(cjsThrowTestError).toBeTypeOf("function");
    expect(cjsThrowTestError).toBe(cjsPkgA.throwTestError);

    let caught: Error | undefined;
    try {
      cjsThrowTestError("jsdom stack test");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("jsdom stack test");
    expect(caught?.stack).toBeDefined();
    expect(caught?.stack).toContain("jsdom stack test");
    // Source-map: stack trace should reference the original CJS source file
    // with the correct line number, not a bundled output path.
    expect(caught?.stack).toMatch(/cjs-pkg-a[\\/]index\.cjs:14/);
  });

  it("subfolder __dirname/__filename are correct after bundling", () => {
    // __dirname/__filename are replaced with actual source paths at build
    // time, so each module retains its original directory. The subfolder
    // module should have a *different* __dirname than the root module.
    const rootDir = cjsPkgA.getDirname();
    const subDir = cjsPkgA.getSubDirname();

    expect(rootDir).toMatch(/cjs-pkg-a$/);
    expect(subDir).toBe(path.join(rootDir, "lib"));
    expect(subDir).not.toBe(rootDir);

    expect(cjsPkgA.getBasename()).toBe("index.cjs");
    expect(cjsPkgA.getSubBasename()).toBe("sub-helper.cjs");

    expect(cjsPkgA.resolveFromSub("test.txt")).toBe(path.join(subDir, "test.txt"));
  });

  it("subfolder named imports match default export", () => {
    expect(cjsGetSubDirname).toBeTypeOf("function");
    expect(cjsGetSubBasename).toBeTypeOf("function");
    expect(cjsResolveFromSub).toBeTypeOf("function");

    expect(cjsGetSubDirname).toBe(cjsPkgA.getSubDirname);
    expect(cjsGetSubBasename).toBe(cjsPkgA.getSubBasename);
    expect(cjsResolveFromSub).toBe(cjsPkgA.resolveFromSub);
  });
});

describe("jsdom: cjs-pkg-b (CJS with __dirname/require)", () => {
  it("exports work and __dirname is available", () => {
    expect(cjsPkgB.multiply(5, 6)).toBe(30);
    expect(cjsPkgB.dirnameExists()).toBe(true);
  });

  it("resolveFromDir produces a path", () => {
    const resolved = cjsPkgB.resolveFromDir("test.txt");
    expect(typeof resolved).toBe("string");
    expect(resolved.length).toBeGreaterThan(0);
  });

  it("named imports work and match default export", () => {
    expect(cjsMultiply).toBeTypeOf("function");
    expect(cjsDirnameExists).toBeTypeOf("function");
    expect(cjsResolveFromDir).toBeTypeOf("function");

    expect(cjsMultiply(5, 6)).toBe(30);
    expect(cjsDirnameExists()).toBe(true);
    expect(cjsMultiply).toBe(cjsPkgB.multiply);
    expect(cjsDirnameExists).toBe(cjsPkgB.dirnameExists);
    expect(cjsResolveFromDir).toBe(cjsPkgB.resolveFromDir);
  });
});

//  - React

//  - ESM package with import.meta.url

describe("jsdom: esm-meta-pkg (ESM with import.meta.url in subfolder)", () => {
  it("exports work correctly", () => {
    expect(esmMetaAdd(5, 6)).toBe(11);
  });

  it("root import.meta.url resolves to a file: URL", () => {
    const url = esmMetaGetMetaUrl();
    expect(typeof url).toBe("string");
    expect(url).toMatch(/^file:\/\//);
    // Should point to the original source, not the bundled output
    expect(url).toContain("esm-meta-pkg");
  });

  it("root getDirname points to the esm-meta-pkg directory", () => {
    const dir = esmMetaGetDirname();
    expect(dir).toMatch(/esm-meta-pkg$/);
  });

  it("root getBasename returns index.mjs", () => {
    expect(esmMetaGetBasename()).toBe("index.mjs");
  });

  it("root getFilename ends with esm-meta-pkg/index.mjs", () => {
    expect(esmMetaGetFilename()).toMatch(/esm-meta-pkg[/\\]index\.mjs$/);
  });

  it("subfolder import.meta.url resolves to the lib/ subdirectory", () => {
    const subUrl = esmMetaGetSubMetaUrl();
    expect(typeof subUrl).toBe("string");
    expect(subUrl).toMatch(/^file:\/\//);
    expect(subUrl).toContain("esm-meta-pkg/lib/");
  });

  it("subfolder dirname differs from root dirname", () => {
    const rootDir = esmMetaGetDirname();
    const subDir = esmMetaGetSubDirname();
    expect(subDir).toBe(path.join(rootDir, "lib"));
    expect(subDir).not.toBe(rootDir);
  });

  it("subfolder filename points to sub-helper.mjs", () => {
    const subFile = esmMetaGetSubFilename();
    expect(subFile).toMatch(/sub-helper\.mjs$/);
  });

  it("resolveFromSub resolves relative to the subfolder", () => {
    const subDir = esmMetaGetSubDirname();
    expect(esmMetaResolveFromSub("test.txt")).toBe(path.join(subDir, "test.txt"));
  });

  //  - import.meta.dirname / import.meta.filename

  it("root import.meta.dirname matches getDirname()", () => {
    const dir = esmMetaGetImportMetaDirname();
    expect(dir).toMatch(/esm-meta-pkg$/);
    expect(dir).toBe(esmMetaGetDirname());
  });

  it("root import.meta.filename matches getFilename()", () => {
    const file = esmMetaGetImportMetaFilename();
    expect(file).toMatch(/esm-meta-pkg[/\\]index\.mjs$/);
    expect(file).toBe(esmMetaGetFilename());
  });

  it("subfolder import.meta.dirname matches getSubDirname()", () => {
    const subDir = esmMetaGetSubImportMetaDirname();
    expect(subDir).toBe(esmMetaGetSubDirname());
    expect(subDir).toContain("esm-meta-pkg/lib");
  });

  it("subfolder import.meta.filename matches getSubFilename()", () => {
    const subFile = esmMetaGetSubImportMetaFilename();
    expect(subFile).toBe(esmMetaGetSubFilename());
    expect(subFile).toMatch(/sub-helper\.mjs$/);
  });

  //  - import.meta.resolve

  it("import.meta.resolve returns a file: URL relative to the module", () => {
    const resolved = esmMetaGetImportMetaResolve("./foo.txt");
    expect(resolved).toMatch(/^file:\/\//);
    expect(resolved).toContain("esm-meta-pkg/foo.txt");
  });

  //  - standalone import.meta object

  it("import.meta object has url, dirname, filename properties", () => {
    const meta = esmMetaGetImportMetaObject();
    expect(meta).toBeDefined();
    expect(typeof meta).toBe("object");
    expect(meta.url).toBe(esmMetaGetMetaUrl());
    expect(meta.dirname).toBe(esmMetaGetImportMetaDirname());
    expect(meta.filename).toBe(esmMetaGetImportMetaFilename());
  });

  it("import.meta object is the same reference on repeat calls (cached)", () => {
    const meta1 = esmMetaGetImportMetaObject();
    const meta2 = esmMetaGetImportMetaObject();
    expect(meta1).toBe(meta2);
  });

  //  - dynamic `require` from ESM source
  //
  // The fused package's index.mjs is ESM source, but it calls `require`
  // in three different shapes (direct, `.resolve`, captured into a local
  // variable). The plugin's per-file banner shadows `require` with a
  // module-local `var require=__vf_meta.require;` declaration so all
  // three shapes route through the lazy NodeRequire bound to the
  // original source path.

  it("ESM source can call require(...) directly", () => {
    const pathMod = esmMetaDynamicRequireDirect("node:path");
    expect(pathMod).toBeDefined();
    expect(typeof pathMod.join).toBe("function");
    // Sanity check it's the real node:path module
    expect(pathMod.join("a", "b")).toBe(path.join("a", "b"));
  });

  it("ESM source can call require.resolve(...)", () => {
    const resolved = esmMetaDynamicRequireResolve("node:fs");
    expect(typeof resolved).toBe("string");
    // node: builtins resolve to themselves
    expect(resolved).toBe("node:fs");
  });

  it("ESM source can capture require into a local variable then call it", () => {
    const osMod = esmMetaDynamicRequireCaptured("node:os");
    expect(osMod).toBeDefined();
    expect(typeof osMod.platform).toBe("function");
    // Sanity check it's the real node:os module
    expect(typeof osMod.platform()).toBe("string");
  });

  //  - source-map / stack-trace verification

  it("root throwTestError stack trace maps to original index.mjs source", () => {
    let caught: Error | undefined;
    try {
      esmMetaThrowTestError("jsdom esm stack test");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("jsdom esm stack test");
    expect(caught?.stack).toBeDefined();
    // Source-map must point back to the original ESM source file with correct line.
    expect(caught?.stack).toMatch(/esm-meta-pkg[\\/]index\.mjs:40/);
  });

  it("subfolder throwSubTestError stack trace maps to original sub-helper.mjs source", () => {
    let caught: Error | undefined;
    try {
      esmMetaThrowSubTestError("jsdom sub stack test");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("jsdom sub stack test");
    expect(caught?.stack).toBeDefined();
    // Source-map must point back to the original subfolder source file with correct line.
    expect(caught?.stack).toMatch(/esm-meta-pkg[\\/]lib[\\/]sub-helper\.mjs:31/);
  });
});

//  - TypeScript package with interfaces and generics

describe("jsdom: ts-pkg (TypeScript with interfaces, generics, import.meta)", () => {
  it("createPoint returns a Point", () => {
    const p: Point = tsCreatePoint(3, 4);
    expect(p.x).toBe(3);
    expect(p.y).toBe(4);
  });

  it("distance returns a DistanceResult with correct value", () => {
    const a = tsCreatePoint(0, 0);
    const b = tsCreatePoint(3, 4);
    const result: DistanceResult = tsDistance(a, b);
    expect(result.from).toBe(a);
    expect(result.to).toBe(b);
    expect(result.distance).toBeCloseTo(5, 10);
  });

  it("import.meta.dirname points to ts-pkg/src", () => {
    const dir = getTsDirname();
    expect(dir).toMatch(/ts-pkg[/\\]src$/);
  });

  it("import.meta.filename points to ts-pkg/src/index.ts", () => {
    const file = getTsFilename();
    expect(file).toMatch(/ts-pkg[/\\]src[/\\]index\.ts$/);
  });

  it("throwTsError stack trace maps to original index.ts:20", () => {
    let caught: Error | undefined;
    try {
      throwTsError("jsdom ts stack test");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("jsdom ts stack test");
    expect(caught?.stack).toBeDefined();
    // Source-map must point back to the original TypeScript source with correct line.
    expect(caught?.stack).toMatch(/ts-pkg[\\/]src[\\/]index\.ts:21/);
  });

  it("throwSubGeometryError stack trace maps to original geometry.ts:17", () => {
    let caught: Error | undefined;
    try {
      tsThrowSubGeometryError("jsdom geometry stack test");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("jsdom geometry stack test");
    expect(caught?.stack).toBeDefined();
    // Source-map must point back to the original TypeScript subfolder source with correct line.
    expect(caught?.stack).toMatch(/ts-pkg[\\/]src[\\/]lib[\\/]geometry\.ts:24/);
  });
});

describe("jsdom: plugin-bundled React", () => {
  it("React exports essential API", () => {
    expect(React.createElement).toBeTypeOf("function");
    expect(React.useState).toBeTypeOf("function");
    expect(React.useEffect).toBeTypeOf("function");
    expect(React.useRef).toBeTypeOf("function");
    expect(React.memo).toBeTypeOf("function");
  });

  it("createElement produces valid virtual elements", () => {
    const el = React.createElement("h1", { className: "test" }, "Hello from React");
    expect(el.type).toBe("h1");
    expect(el.props.className).toBe("test");
    expect((el.props as Record<string, unknown>).children).toBe("Hello from React");
  });

  it("named imports work and match React default export", () => {
    expect(useState).toBeTypeOf("function");
    expect(useEffect).toBeTypeOf("function");
    expect(useRef).toBeTypeOf("function");
    expect(createElement).toBeTypeOf("function");
    expect(memo).toBeTypeOf("function");

    expect(useState).toBe(React.useState);
    expect(useEffect).toBe(React.useEffect);
    expect(useRef).toBe(React.useRef);
    expect(createElement).toBe(React.createElement);
    expect(memo).toBe(React.memo);
  });

  it("createElement via named import produces valid elements", () => {
    const el = createElement("div", { id: "named-import-test" }, "Named import works");
    expect(el.type).toBe("div");
    expect(el.props.id).toBe("named-import-test");
    expect((el.props as Record<string, unknown>).children).toBe("Named import works");
  });
});
