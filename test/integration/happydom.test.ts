/**
 * Integration tests in a happy-dom environment.
 *
 * The ViteFuse plugin intercepts bare `import "simple-pkg"` imports,
 * builds a real bundle, and serves it through vitest's normal module
 * resolution — exactly as a consumer project would.
 *
 * Static imports are used to exercise the full resolveId → load pipeline
 * (virtual \0-prefixed module IDs when writeOutFiles is false, or real
 * outFile paths when writeOutFiles is true).
 *
 * This file is executed by a **child** vitest instance (spawned by the
 * parent test/happydom.test.ts), NOT the root test runner.
 *
 * @vitest-environment happy-dom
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
  getBasename as esmMetaGetBasename,
  getDirname as esmMetaGetDirname,
  getFilename as esmMetaGetFilename,
  getMetaUrl as esmMetaGetMetaUrl,
  getSubDirname as esmMetaGetSubDirname,
  getSubFilename as esmMetaGetSubFilename,
  getSubMetaUrl as esmMetaGetSubMetaUrl,
  resolveFromSub as esmMetaResolveFromSub,
} from "esm-meta-pkg";
import * as simplePkg from "simple-pkg";
import { add as esmAdd, greet as esmGreet, multiply as esmMultiply, renamedSecret } from "simple-pkg";
import { describe, expect, it } from "vitest";

describe("happy-dom: plugin-bundled simple-pkg", () => {
  it("exports work correctly", () => {
    expect(simplePkg.add(2, 3)).toBe(5);
    expect(simplePkg.greet("happy-dom")).toBe("Hello, happy-dom!");
    expect(simplePkg.VERSION).toBe("1.0.0");
    expect(simplePkg.capitalize("test")).toBe("Test");
  });

  it("creates DOM elements with bundle output", () => {
    const heading = document.createElement("h1");
    heading.textContent = simplePkg.greet("happy-dom");
    document.body.appendChild(heading);

    expect(heading).toBeInTheDocument();
    expect(heading).toHaveTextContent("Hello, happy-dom!");

    document.body.removeChild(heading);
  });

  it("builds a table from bundle functions", () => {
    const table = document.createElement("table");
    const rows = [
      { a: 1, b: 2 },
      { a: 10, b: 20 },
      { a: 100, b: 200 },
    ];
    for (let i = 0, len = rows.length; i < len; ++i) {
      const tr = document.createElement("tr");
      const tdA = document.createElement("td");
      tdA.textContent = String(rows[i].a);
      const tdB = document.createElement("td");
      tdB.textContent = String(rows[i].b);
      const tdSum = document.createElement("td");
      tdSum.textContent = String(simplePkg.add(rows[i].a, rows[i].b));
      tr.appendChild(tdA);
      tr.appendChild(tdB);
      tr.appendChild(tdSum);
      table.appendChild(tr);
    }
    document.body.appendChild(table);

    expect(table).toBeInTheDocument();
    const cells = table.querySelectorAll("td");
    expect(cells).toHaveLength(9);
    expect(cells[2]).toHaveTextContent("3");
    expect(cells[5]).toHaveTextContent("30");
    expect(cells[8]).toHaveTextContent("300");

    document.body.removeChild(table);
  });

  it("applies text transforms via bundle utilities", () => {
    const p = document.createElement("p");
    p.textContent = simplePkg.capitalize(simplePkg.lowercase("HELLO"));
    document.body.appendChild(p);

    expect(p).toHaveTextContent("Hello");
    expect(p).toBeVisible();

    document.body.removeChild(p);
  });

  it("sets data attributes from bundle computation", () => {
    const el = document.createElement("div");
    el.setAttribute("data-product", String(simplePkg.multiply(6, 7)));
    el.textContent = `Product: ${simplePkg.multiply(6, 7)}`;
    document.body.appendChild(el);

    expect(el).toHaveAttribute("data-product", "42");
    expect(el).toHaveTextContent("Product: 42");

    document.body.removeChild(el);
  });

  it("named/aliased imports work and match namespace export", () => {
    expect(esmAdd).toBeTypeOf("function");
    expect(esmGreet).toBeTypeOf("function");
    expect(esmMultiply).toBeTypeOf("function");

    expect(esmAdd(2, 3)).toBe(5);
    expect(esmGreet("alias")).toBe("Hello, alias!");
    expect(esmMultiply(6, 7)).toBe(42);

    expect(esmAdd).toBe(simplePkg.add);
    expect(esmGreet).toBe(simplePkg.greet);
    expect(esmMultiply).toBe(simplePkg.multiply);
  });

  it("aliased re-export (renamedSecret) works as a named import", () => {
    expect(renamedSecret).toBe("hidden-value");
    expect(renamedSecret).toBe(simplePkg.renamedSecret);
  });
});

// ── CJS packages with platform: "node" ─────────────────────────────────────

describe("happy-dom: cjs-pkg-a (CJS with platform: node)", () => {
  it("exports work correctly", () => {
    expect(cjsPkgA.add(10, 20)).toBe(30);
    expect(typeof cjsPkgA.getBasename()).toBe("string");
    expect(typeof cjsPkgA.getDirname()).toBe("string");
  });

  it("named imports work and match default export", () => {
    expect(cjsAdd).toBeTypeOf("function");
    expect(cjsGetBasename).toBeTypeOf("function");
    expect(cjsGetDirname).toBeTypeOf("function");

    expect(cjsAdd(10, 20)).toBe(30);
    expect(cjsAdd).toBe(cjsPkgA.add);
    expect(cjsGetBasename).toBe(cjsPkgA.getBasename);
    expect(cjsGetDirname).toBe(cjsPkgA.getDirname);
  });

  it("throwTestError named import works and stack trace is meaningful", () => {
    expect(cjsThrowTestError).toBeTypeOf("function");
    expect(cjsThrowTestError).toBe(cjsPkgA.throwTestError);

    let caught: Error | undefined;
    try {
      cjsThrowTestError("happy-dom stack test");
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("happy-dom stack test");
    expect(caught?.stack).toBeDefined();
    expect(caught?.stack).toContain("happy-dom stack test");
  });

  it("subfolder __dirname/__filename are correct after bundling", () => {
    // __dirname/__filename are replaced with actual source paths at build
    // time, so each module retains its original directory — the plugin is
    // transparent.  The subfolder module should have a *different* __dirname
    // than the root module.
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

describe("happy-dom: cjs-pkg-b (CJS with platform: node)", () => {
  it("exports work correctly", () => {
    expect(cjsPkgB.multiply(3, 7)).toBe(21);
    expect(cjsPkgB.dirnameExists()).toBe(true);
    expect(typeof cjsPkgB.resolveFromDir("x.txt")).toBe("string");
  });

  it("named imports work and match default export", () => {
    expect(cjsMultiply).toBeTypeOf("function");
    expect(cjsDirnameExists).toBeTypeOf("function");
    expect(cjsResolveFromDir).toBeTypeOf("function");

    expect(cjsMultiply(3, 7)).toBe(21);
    expect(cjsDirnameExists()).toBe(true);
    expect(cjsMultiply).toBe(cjsPkgB.multiply);
    expect(cjsDirnameExists).toBe(cjsPkgB.dirnameExists);
    expect(cjsResolveFromDir).toBe(cjsPkgB.resolveFromDir);
  });
});

// ── ESM package with import.meta.url ────────────────────────────────────────

describe("happy-dom: esm-meta-pkg (ESM with import.meta.url in subfolder)", () => {
  it("exports work correctly", () => {
    expect(esmMetaAdd(5, 6)).toBe(11);
  });

  it("root import.meta.url resolves to a file: URL", () => {
    const url = esmMetaGetMetaUrl();
    expect(typeof url).toBe("string");
    expect(url).toMatch(/^file:\/\//);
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
});
