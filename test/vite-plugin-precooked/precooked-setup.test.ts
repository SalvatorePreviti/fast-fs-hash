/**
 * `precookedSetup` exists because vitest force-inlines setup files: it builds `inlineFiles` from
 * `test.setupFiles` and checks that BEFORE `server.deps.external`, so naming a real setup file makes
 * vite transform it and its whole graph once per test file. Only the named file is forced, not what it
 * imports — so a one-line stub keeps the forced part at one line.
 *
 * The call itself is pure; the PLUGIN writes the files, from `configResolved`. These tests prove that
 * split, because a consumer's vitest config is synchronous and must not do fs work on its thread.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { precookedSetup } from "vite-plugin-precooked";
import { describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, precooked, testCacheDir } from "./_precooked.ts";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

/**
 * A handle + its plugin, on a cache dir of their own. `registerHooks` is off unless a test is about
 * it: these tests run UNDER vitest, where it defaults on, and it prepends a line to every stub.
 */
function setupHost(slot: string, registerHooks = false) {
  const cacheDir = path.join(testCacheDir(), slot);
  const handle = definePrecookedBundles(
    [{ name: "stub-host", entries: { "@precooked-fixtures/hello-pkg": fixtureEntry }, watch: false }],
    { cacheDir, registerHooks },
  );
  return { handle, plugin: precooked({ handle }), cacheDir };
}

describe("vite-plugin-precooked: precookedSetup", () => {
  test("the call writes nothing; the plugin writes a stub that forwards to the specifier", async () => {
    const { handle, plugin, cacheDir } = setupHost("forwards");
    const file = precookedSetup(handle, "#vitest-setup");

    expect(path.dirname(file)).toBe(handle.cacheDir);
    // Nothing on disk yet: a vitest config must not pay fs on its own thread.
    expect(existsSync(file)).toBe(false);

    await plugin.configResolved?.();

    // One statement: whatever vite has to transform per test file is exactly this.
    expect(readFileSync(file, "utf8")).toBe('import "#vitest-setup";\n');
    // Written via a temp + rename, since this happens outside the handle's build lock.
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("the path is stable across calls, so it can live in a checked-in vitest config", () => {
    const { handle } = setupHost("stable");
    expect(precookedSetup(handle, "#vitest-setup")).toBe(precookedSetup(handle, "#vitest-setup"));
  });

  test("several setup files get one stub each, in the given order", async () => {
    const { handle, plugin } = setupHost("several");
    const files = precookedSetup(handle, ["#setup-a", "#setup-b"]);

    expect(files).toHaveLength(2);
    expect(new Set(files).size).toBe(2);
    await plugin.configResolved?.();
    // vitest runs setupFiles in array order, so the returned order is load-bearing.
    expect(readFileSync(files[0] as string, "utf8")).toBe('import "#setup-a";\n');
    expect(readFileSync(files[1] as string, "utf8")).toBe('import "#setup-b";\n');
  });

  test("specifiers that flatten to the same readable name still get their own stub", async () => {
    // `#a/b` and `#a_b` both sanitize to `_a_b`; sharing one file would give one of the two setup
    // files the other's import, with nothing to notice it.
    const { handle, plugin } = setupHost("collide");
    const [a, b] = precookedSetup(handle, ["#a/b", "#a_b"]);

    expect(a).not.toBe(b);
    await plugin.configResolved?.();
    expect(readFileSync(a as string, "utf8")).toBe('import "#a/b";\n');
    expect(readFileSync(b as string, "utf8")).toBe('import "#a_b";\n');
  });

  test("a specifier that is not a bare word still yields one usable file", async () => {
    const { handle, plugin } = setupHost("scoped");
    const file = precookedSetup(handle, "@scope/pkg/setup.js");

    await plugin.configResolved?.();
    expect(readFileSync(file, "utf8")).toBe('import "@scope/pkg/setup.js";\n');
    expect(path.basename(file)).not.toContain("/");
  });

  // The shape this whole feature is documented with: a setup file declared under an imports-field
  // specifier. Writing the stub is only half of it — the specifier in it has to resolve.
  test("the plugin resolves the imports-field specifier the stub imports", async () => {
    const cacheDir = path.join(testCacheDir(), "hash-specifier");
    const handle = definePrecookedBundles(
      [{ name: "setup", entries: { "#vitest-setup": fixtureEntry }, watch: false }],
      { cacheDir, registerHooks: false },
    );
    const plugin = precooked({ handle });

    const resolved = (await plugin.resolveId?.handler.call({}, "#vitest-setup", undefined)) as string;
    expect(resolved).toBeTypeOf("string");

    // And the id it hands back has to load: the specifier is the tail of the proxy id, so its `#`
    // must not be mistaken for a hash suffix on the way back in.
    const code = (await plugin.load?.handler.call({}, resolved)) as string;
    expect(code).toContain(".precook.mjs");
  });

  /**
   * The stub is the only place the shared-source hook can go: a `.precook.mjs` is read once per worker
   * at import, so the artifact's own prologue — where the stack remap lives — already has its text.
   */
  test("registerHooks puts the shared-source loader ahead of the specifier", async () => {
    const { handle, plugin } = setupHost("hooked", true);
    const file = precookedSetup(handle, "#vitest-setup");

    await plugin.configResolved?.();
    const [first, second] = readFileSync(file, "utf8").split("\n");

    // A `file://` URL, so vite externalizes it and node — not vitest's registry — owns the module.
    // That is what keeps the hook installed once per worker instead of once per test file.
    expect(first).toMatch(/^import "file:\/\/.*precooked-runtime\.mjs";$/);
    expect(second).toBe('import "#vitest-setup";');
    expect(existsSync(fileURLToPath((first as string).slice('import "'.length, -2)))).toBe(true);
  });

  test("a second configResolved leaves the file untouched, so watch mode does not rerun everything", async () => {
    const { handle, plugin } = setupHost("watch");
    const file = precookedSetup(handle, "#vitest-setup");

    await plugin.configResolved?.();
    const before = readdirSync(path.dirname(file)).length;
    await plugin.configResolved?.();

    expect(readFileSync(file, "utf8")).toBe('import "#vitest-setup";\n');
    expect(readdirSync(path.dirname(file))).toHaveLength(before);
  });
});
