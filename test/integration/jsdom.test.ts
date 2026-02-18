/**
 * Integration tests in a jsdom environment.
 *
 * The ViteFuse plugin intercepts bare `import("simple-pkg")` and
 * `import("react")` calls, builds real bundles, and serves them through
 * vitest's normal module resolution — exactly as a consumer project would.
 *
 * This file is executed by a **child** vitest instance (spawned by the
 * parent test/jsdom.test.ts), NOT the root test runner.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";

import { describe, expect, it } from "vitest";

// ── simple-pkg ──────────────────────────────────────────────────────────────

describe("jsdom: plugin-bundled simple-pkg", () => {
  it("exports work correctly", async () => {
    const mod = await import("simple-pkg");
    expect(mod.add(10, 20)).toBe(30);
    expect(mod.greet("jsdom")).toBe("Hello, jsdom!");
    expect(mod.VERSION).toBe("1.0.0");
    expect(mod.multiply(5, 6)).toBe(30);
    expect(mod.renamedSecret).toBe("hidden-value");
  });

  it("uses bundle output to build DOM content", async () => {
    const mod = await import("simple-pkg");

    const el = document.createElement("div");
    el.textContent = mod.greet("World");
    document.body.appendChild(el);

    expect(el).toBeInTheDocument();
    expect(el).toHaveTextContent("Hello, World!");

    document.body.removeChild(el);
  });

  it("renders a list from bundle utility functions", async () => {
    const mod = await import("simple-pkg");

    const ul = document.createElement("ul");
    const items = ["alice", "bob", "carol"];
    for (let i = 0, len = items.length; i < len; ++i) {
      const li = document.createElement("li");
      li.textContent = mod.capitalize(items[i]);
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

  it("builds interactive content with bundle functions", async () => {
    const mod = await import("simple-pkg");

    const container = document.createElement("div");
    container.id = "calc-result";
    container.setAttribute("data-result", String(mod.add(7, 8)));
    container.textContent = `Result: ${mod.add(7, 8)}`;
    document.body.appendChild(container);

    expect(container).toBeInTheDocument();
    expect(container).toHaveAttribute("data-result", "15");
    expect(container).toHaveTextContent("Result: 15");

    document.body.removeChild(container);
  });

  it("applies lowercase utility to DOM content", async () => {
    const mod = await import("simple-pkg");

    const span = document.createElement("span");
    span.textContent = mod.lowercase("HELLO WORLD");
    document.body.appendChild(span);

    expect(span).toHaveTextContent("hello world");
    expect(span).toBeVisible();

    document.body.removeChild(span);
  });

  it("default export contains expected shape", async () => {
    const mod = await import("simple-pkg");
    expect(mod.default).toBeDefined();
    expect(mod.default.add).toBeTypeOf("function");
    expect(mod.default.greet).toBeTypeOf("function");
    expect(mod.default.VERSION).toBe("1.0.0");
  });
});

// ── CJS packages with platform: "node" ─────────────────────────────────────

describe("jsdom: cjs-pkg-a (CJS with __filename/__dirname/require)", () => {
  it("exports work and __filename shim returns a string", async () => {
    const mod = (await import("cjs-pkg-a")).default;
    expect(mod.add(3, 4)).toBe(7);
    // __filename shim produces a non-empty basename
    expect(typeof mod.getBasename()).toBe("string");
    expect(mod.getBasename().length).toBeGreaterThan(0);
  });

  it("__dirname shim returns a non-empty string", async () => {
    const mod = (await import("cjs-pkg-a")).default;
    expect(typeof mod.getDirname()).toBe("string");
    expect(mod.getDirname().length).toBeGreaterThan(0);
  });
});

describe("jsdom: cjs-pkg-b (CJS with __dirname/require)", () => {
  it("exports work and __dirname is available", async () => {
    const mod = (await import("cjs-pkg-b")).default;
    expect(mod.multiply(5, 6)).toBe(30);
    expect(mod.dirnameExists()).toBe(true);
  });

  it("resolveFromDir produces a path", async () => {
    const mod = (await import("cjs-pkg-b")).default;
    const resolved = mod.resolveFromDir("test.txt");
    expect(typeof resolved).toBe("string");
    expect(resolved.length).toBeGreaterThan(0);
  });
});

// ── React ───────────────────────────────────────────────────────────────────

describe("jsdom: plugin-bundled React", () => {
  it("React exports essential API", async () => {
    const mod = await import("react");
    const React = mod.default ?? mod;
    expect(React.createElement).toBeTypeOf("function");
    expect(React.useState).toBeTypeOf("function");
    expect(React.useEffect).toBeTypeOf("function");
    expect(React.useRef).toBeTypeOf("function");
    expect(React.memo).toBeTypeOf("function");
  });

  it("createElement produces valid virtual elements", async () => {
    const mod = await import("react");
    const React = mod.default ?? mod;
    const el = React.createElement("h1", { className: "test" }, "Hello from React");
    expect(el.type).toBe("h1");
    expect(el.props.className).toBe("test");
    expect((el.props as Record<string, unknown>).children).toBe("Hello from React");
  });
});
