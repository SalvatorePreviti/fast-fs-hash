import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PrecookedBundlesHandle } from "vite-plugin-precooked";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { cacheFiles } from "./_cache-dir.ts";
import { precooked } from "./_precooked.ts";

const entry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(path.join(tmpdir(), "precooked-plugin-cachedir-"));
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: plugin array shorthand", () => {
  test("forwards cacheDir to the internally-built handle", async () => {
    const plugin = precooked({
      bundles: [{ name: "h", entries: { hello: entry }, watch: false }],
      cacheDir,
    });

    const id = await plugin.resolveId?.handler("hello");
    expect(id).toMatch(/^virtual:precook:/);

    // The build wrote its artifact into the chosen folder, not the default.
    expect(cacheFiles(cacheDir).some((f) => f.endsWith(".precook.mjs"))).toBe(true);
  });

  test("forwards the whole handle option set, not a hand-picked subset", async () => {
    // `projectRoot` and `prune` were unreachable through the shorthand: the
    // plugin used to forward `cacheDir` alone.
    const projectRoot = mkdtempSync(path.join(tmpdir(), "precooked-plugin-root-"));
    try {
      const built: string[] = [];
      const plugin = precooked({
        bundles: [{ name: "h", entries: { hello: entry }, watch: false }],
        cacheDir,
        projectRoot,
        prune: false,
        onBundleBuilt: (b) => built.push(b.name),
      });
      await plugin.resolveId?.handler("hello");
      expect(built).toEqual(["h"]);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  test("pairing a handle with handle options is a type error", () => {
    // A handle is already configured; forwarding options alongside it used to
    // be a silent no-op. Compile-time only — nothing to run.
    const handle = {} as unknown as PrecookedBundlesHandle;
    const check = (): void => {
      // @ts-expect-error `cacheDir` is not accepted next to `handle`.
      precooked({ handle, cacheDir });
    };
    expect(typeof check).toBe("function");
  });
});
