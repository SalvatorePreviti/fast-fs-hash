import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { definePrecookedBundles, precooked } from "./_precooked.ts";

// Guards the core thesis: a worker importing a precooked package reads the single
// merged artifact, never the package's node_modules source. The intrinsics design
// makes bundle and source behaviourally identical (per-file path identity) and
// Node's loader bypasses JS `fs`, so a runtime "did it read source" probe is
// unreliable — the faithful guard is at the resolution boundary. A regression that
// stops intercepting the specifier would resolve it to the source tree, which
// these assertions catch.

/** On-disk path behind a proxy target, in whichever form the plugin emitted it. */
const artifactPathOf = (target: string): string =>
  target.startsWith("file:") ? fileURLToPath(target) : target.replace(/^\/@fs\/?/, "/");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-noread-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: precooked imports terminate at the bundle artifact, not the package source", () => {
  test("a bare specifier resolves to a proxy that loads the on-disk artifact and never references node_modules source", async () => {
    const pkgRoot = path.join(dir, "pkg");
    mkdirSync(pkgRoot, { recursive: true });
    const entry = path.join(pkgRoot, "index.mjs");
    writeFileSync(entry, "export const greeting = 'from-source';\n");
    writeFileSync(
      path.join(pkgRoot, "package.json"),
      JSON.stringify({ name: "@precooked-fixtures/noread-pkg", type: "module", exports: { ".": "./index.mjs" } })
    );

    const cacheDir = path.join(dir, "cache");
    await using handle = definePrecookedBundles(
      [{ name: "noread", entries: { "@precooked-fixtures/noread-pkg": entry }, cache: false, watch: false }],
      { cacheDir, prebuild: true }
    );
    const plugin = precooked({ handle });
    await plugin.configResolved?.();

    // 1. Resolution intercepts the specifier: it becomes a virtual proxy, NOT a
    //    filesystem path into the package source.
    const resolved = await plugin.resolveId?.handler("@precooked-fixtures/noread-pkg");
    expect(resolved).toMatch(/^virtual:precook:/);
    expect(resolved).not.toContain(pkgRoot);

    // 2. The proxy re-exports from the on-disk merged artifact and never names the
    //    package's source tree — so a worker following this chain reads only the
    //    artifact.
    const code = (await plugin.load?.handler(resolved as string)) as string;
    expect(code).toContain(".precook.mjs");
    expect(code).not.toContain(pkgRoot);
    expect(code).toMatch(/greeting/);

    // 3. The artifact the proxy points at actually exists on disk. Whether it is spelled
    //    as a `file:` URL or one of vite's `/@fs/` paths is the plugin's business.
    const target = code.match(/["']([^"']+\.precook\.mjs)["']/)?.[1];
    expect(target).toBeTruthy();
    expect(existsSync(artifactPathOf(target as string))).toBe(true);
  });
});
