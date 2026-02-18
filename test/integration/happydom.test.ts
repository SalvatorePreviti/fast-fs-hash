/**
 * Integration tests in a happy-dom environment.
 *
 * The ViteFuse plugin intercepts bare `import("simple-pkg")` calls,
 * builds a real bundle, and serves it through vitest's normal module
 * resolution — exactly as a consumer project would.
 *
 * This file is executed by a **child** vitest instance (spawned by the
 * parent test/happydom.test.ts), NOT the root test runner.
 *
 * @vitest-environment happy-dom
 */

import "@testing-library/jest-dom/vitest";

import { describe, expect, it } from "vitest";

describe("happy-dom: plugin-bundled simple-pkg", () => {
  it("exports work correctly", async () => {
    const mod = await import("simple-pkg");
    expect(mod.add(2, 3)).toBe(5);
    expect(mod.greet("happy-dom")).toBe("Hello, happy-dom!");
    expect(mod.VERSION).toBe("1.0.0");
    expect(mod.capitalize("test")).toBe("Test");
  });

  it("creates DOM elements with bundle output", async () => {
    const mod = await import("simple-pkg");

    const heading = document.createElement("h1");
    heading.textContent = mod.greet("happy-dom");
    document.body.appendChild(heading);

    expect(heading).toBeInTheDocument();
    expect(heading).toHaveTextContent("Hello, happy-dom!");

    document.body.removeChild(heading);
  });

  it("builds a table from bundle functions", async () => {
    const mod = await import("simple-pkg");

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
      tdSum.textContent = String(mod.add(rows[i].a, rows[i].b));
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

  it("applies text transforms via bundle utilities", async () => {
    const mod = await import("simple-pkg");

    const p = document.createElement("p");
    p.textContent = mod.capitalize(mod.lowercase("HELLO"));
    document.body.appendChild(p);

    expect(p).toHaveTextContent("Hello");
    expect(p).toBeVisible();

    document.body.removeChild(p);
  });

  it("sets data attributes from bundle computation", async () => {
    const mod = await import("simple-pkg");

    const el = document.createElement("div");
    el.setAttribute("data-product", String(mod.multiply(6, 7)));
    el.textContent = `Product: ${mod.multiply(6, 7)}`;
    document.body.appendChild(el);

    expect(el).toHaveAttribute("data-product", "42");
    expect(el).toHaveTextContent("Product: 42");

    document.body.removeChild(el);
  });
});

// ── CJS packages with platform: "node" ─────────────────────────────────────

describe("happy-dom: cjs-pkg-a (CJS with platform: node)", () => {
  it("exports work correctly", async () => {
    const mod = (await import("cjs-pkg-a")).default;
    expect(mod.add(10, 20)).toBe(30);
    expect(typeof mod.getBasename()).toBe("string");
    expect(typeof mod.getDirname()).toBe("string");
  });
});

describe("happy-dom: cjs-pkg-b (CJS with platform: node)", () => {
  it("exports work correctly", async () => {
    const mod = (await import("cjs-pkg-b")).default;
    expect(mod.multiply(3, 7)).toBe(21);
    expect(mod.dirnameExists()).toBe(true);
    expect(typeof mod.resolveFromDir("x.txt")).toBe("string");
  });
});
