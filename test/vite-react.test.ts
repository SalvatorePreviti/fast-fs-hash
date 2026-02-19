/**
 * Integration tests for compatibility with @vitejs/plugin-react.
 *
 * Verifies that the fuse plugin works alongside React's Vite plugin
 * in both build and dev server modes, ensuring no interference
 * between plugin pipelines.
 */

import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { build, createServer } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ViteFuse } from "../packages/vite-plugin-fuse/src/index";
import { SIMPLE_PKG_DIR, simplePkg, TEST_ROOT, TMP_DIR } from "./helpers";

const CACHE_DIR = path.join(TMP_DIR, "integration-react");

const INVALIDATION_GLOBS = [path.join(SIMPLE_PKG_DIR, "**")];

function testFuse(opts: ConstructorParameters<typeof ViteFuse>[0]): ViteFuse {
  return new ViteFuse({ cacheInvalidationGlobs: INVALIDATION_GLOBS, ...opts });
}

function cleanUp(): void {
  rmSync(CACHE_DIR, { recursive: true, force: true });
}

describe("Compatibility with @vitejs/plugin-react", () => {
  const REACT_ENTRY = path.join(TMP_DIR, "react-compat-entry.mjs");

  beforeEach(() => {
    cleanUp();
    writeFileSync(REACT_ENTRY, `export { add, greet } from "simple-pkg";\n`, "utf8");
  });

  afterEach(() => {
    cleanUp();
    rmSync(REACT_ENTRY, { force: true });
  });

  it("builds successfully with @vitejs/plugin-react in the plugin chain", async () => {
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    const result = await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [react(), pb.plugin],
      build: {
        write: false,
        rollupOptions: { input: REACT_ENTRY, preserveEntrySignatures: "exports-only" },
      },
    });

    expect(pb.packages[0].bundleResult?.loadResult?.code).toContain("add");

    const output = Array.isArray(result) ? result[0] : result;
    if ("output" in output) {
      const chunk = output.output.find((o: { type: string }) => o.type === "chunk") as { code: string } | undefined;
      expect(chunk).toBeDefined();
      expect(chunk?.code).toContain("add");
    }
  }, 30_000);

  it("react plugin does not interfere with subpath proxy resolution", async () => {
    writeFileSync(
      REACT_ENTRY,
      `import { add } from "simple-pkg";\nimport { capitalize } from "simple-pkg/utils";\nexport { add, capitalize };\n`,
      "utf8"
    );

    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    const result = await build({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [react(), pb.plugin],
      build: {
        write: false,
        rollupOptions: { input: REACT_ENTRY, preserveEntrySignatures: "exports-only" },
      },
    });

    const output = Array.isArray(result) ? result[0] : result;
    if ("output" in output) {
      const chunk = output.output.find((o: { type: string }) => o.type === "chunk") as { code: string } | undefined;
      expect(chunk?.code).toContain("add");
      expect(chunk?.code).toContain("capitalize");
    }
  }, 30_000);

  it("ssrLoadModule works with both plugins in dev server mode", async () => {
    const pb = testFuse({
      packages: [simplePkg()],
      outDir: CACHE_DIR,
    });

    const server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [react(), pb.plugin],
      server: { middlewareMode: true },
    });

    try {
      const mod = await server.ssrLoadModule(REACT_ENTRY);
      expect(mod.add(10, 20)).toBe(30);
      expect(mod.greet("react")).toBe("Hello, react!");
    } finally {
      await server.close();
    }
  }, 30_000);

  it("virtualize mode works alongside react plugin", async () => {
    // Use greet.mjs as entry — it's self-contained with no imports.
    const greetEntry = path.join(SIMPLE_PKG_DIR, "src", "greet.mjs");
    const VIRT_REACT_ENTRY = path.join(TMP_DIR, "react-virt-entry.mjs");
    writeFileSync(VIRT_REACT_ENTRY, `export { greet } from "greet-virt-react";\n`, "utf8");

    const pb = testFuse({
      packages: [
        {
          name: "greet-virt-react",
          entryPoint: greetEntry,
          subpaths: false,
          mode: "virtualize",
        },
      ],
      outDir: CACHE_DIR,
    });

    const server = await createServer({
      root: TEST_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [react(), pb.plugin],
      server: { middlewareMode: true },
    });

    try {
      const mod = await server.ssrLoadModule(VIRT_REACT_ENTRY);
      expect(mod.greet("virtualized")).toBe("Hello, virtualized!");

      const pkg = pb.packages[0];
      expect(pkg.bundled).toBe(false);
    } finally {
      await server.close();
      rmSync(VIRT_REACT_ENTRY, { force: true });
    }
  }, 30_000);
});
