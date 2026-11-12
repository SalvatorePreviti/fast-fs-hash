/**
 * Browser-mode E2E for cross-bundle edges: a bundle's artifact imports its dependency's proxy by absolute
 * filesystem path, which no browser can fetch. It works only because vite's import-analysis rewrites
 * an absolute import to `/@fs/` — the same treatment every other external in an artifact gets. This
 * proves it end to end rather than by reading the plugin.
 */
// @ts-expect-error -- resolved by the precooked plugin, no types on the fixture.
import { fromB } from "pkg-b";
// @ts-expect-error -- same.
import { shared } from "vendor-lib";
import { expect, test } from "vite-plus/test";

test("a cross-bundle import resolves and loads in a real browser", () => {
  expect(fromB.marker).toBe("pkg-b-inlined-source");
  expect(fromB.shared.marker).toBe("vendor-lib-inlined-source");
});

test("both routes to the dependency reach one module instance", () => {
  // `pkg-b` got `shared` through its bundle's external import; this file gets it through the
  // dependency's own bundle. Two copies would be two objects.
  expect(fromB.shared).toBe(shared);
});
