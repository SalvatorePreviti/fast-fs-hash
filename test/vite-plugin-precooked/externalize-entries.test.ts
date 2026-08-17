import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { definePrecookedBundles, precooked } from "./_precooked.ts";

// A declared specifier can leave vite's graph entirely: node loads the on-disk proxy itself, which
// costs no fetch round-trip and no per-isolate compile vite's module runner cannot cache. What must
// not change is where it ends up — a cherry-picked subpath keeps the virtual proxy, and if the two
// reached different artifacts the package would have two module instances and no error to say so.

/** On-disk path behind a proxy target, in whichever form the plugin emitted it. */
const artifactPathOf = (target: string): string =>
  target.startsWith("file:") ? fileURLToPath(target) : target.replace(/^\/@fs\/?/, "/");

/** The artifact a proxy's source re-exports from, resolved against the proxy's own location. */
const artifactOf = (code: string, from: string): string => {
  const target = code.match(/["']([^"']+\.precook\.mjs)["']/)?.[1];
  expect(target, `no artifact named in: ${code}`).toBeTruthy();
  const spelled = artifactPathOf(target as string);
  return path.resolve(path.dirname(from), spelled);
};

/** Vitest's resolved options, as it attaches them to the vite config. */
const NOT_WATCHING = { _vitest: { watch: false } };
const WATCHING = { _vitest: { watch: true } };

const SPECIFIER = "@precooked-fixtures/ext-pkg";

let dir: string;

/** A package whose barrel re-exports a deep module, so both spellings reach one bundle. */
function writeFixture(): string {
  const pkgRoot = path.join(dir, "pkg");
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(path.join(pkgRoot, "deep.mjs"), "export const marker = 'deep';\n");
  writeFileSync(path.join(pkgRoot, "index.mjs"), "export * from './deep.mjs';\n");
  writeFileSync(
    path.join(pkgRoot, "package.json"),
    JSON.stringify({
      name: SPECIFIER,
      type: "module",
      exports: { ".": "./index.mjs", "./deep": "./deep.mjs" },
    })
  );
  return path.join(pkgRoot, "index.mjs");
}

function makeHandle(entry: string, externalizeEntries: boolean) {
  return definePrecookedBundles(
    [{ name: "ext", entries: { [SPECIFIER]: entry }, subpaths: true, cache: false, watch: false }],
    { cacheDir: path.join(dir, "cache"), prebuild: true, externalizeEntries }
  );
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-ext-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: externalizing declared entries to their on-disk proxy", () => {
  test("a declared specifier resolves to a real file node can import", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry, true);
    const plugin = precooked({ handle });
    await plugin.configResolved?.(NOT_WATCHING);

    const resolved = await plugin.resolveId?.handler(SPECIFIER);
    expect(resolved).toMatchObject({ external: true });
    const id = (resolved as { id: string }).id;
    expect(existsSync(id)).toBe(true);
    // It is the proxy, not the package source — and it terminates at an artifact that really holds
    // the module. A wildcard barrel re-exports rather than naming slots, so `marker` is the
    // artifact's to carry.
    const artifact = artifactOf(readFileSync(id, "utf8"), id);
    expect(existsSync(artifact)).toBe(true);
    expect(readFileSync(artifact, "utf8")).toMatch(/marker/);
  });

  test("a declared entry and a cherry-picked subpath reach the SAME artifact", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry, true);
    const plugin = precooked({ handle });
    await plugin.configResolved?.(NOT_WATCHING);

    const declared = (await plugin.resolveId?.handler(SPECIFIER)) as { id: string; external: true };
    const cherry = (await plugin.resolveId?.handler(`${SPECIFIER}/deep`)) as string;
    // Only declared entries have a proxy written for them, so the subpath stays inside vite.
    expect(typeof cherry).toBe("string");
    expect(cherry).toMatch(/^virtual:precook:/);

    const viaExternal = artifactOf(readFileSync(declared.id, "utf8"), declared.id);
    const viaVirtual = artifactOf((await plugin.load?.handler(cherry)) as string, dir);
    expect(viaExternal).toBe(viaVirtual);
    expect(existsSync(viaExternal)).toBe(true);
  });

  test("opting out keeps the virtual proxy", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry, false);
    const plugin = precooked({ handle });
    await plugin.configResolved?.(NOT_WATCHING);

    expect(await plugin.resolveId?.handler(SPECIFIER)).toMatch(/^virtual:precook:/);
  });

  test("an SSR build keeps the virtual proxy, so no absolute path is baked into emitted output", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry, true);
    const plugin = precooked({ handle });
    // `build --ssr` is a node target too, which is why the target check alone is not enough.
    plugin.config?.({}, { command: "build", isSsrBuild: true });
    await plugin.configResolved?.(NOT_WATCHING);

    expect(await plugin.resolveId?.handler(SPECIFIER)).toMatch(/^virtual:precook:/);
  });

  test("a client consumer keeps the virtual proxy — the browser cannot load a node-entry", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry, true);
    const plugin = precooked({ handle });
    await plugin.configResolved?.(NOT_WATCHING);

    // Per-request, the way vite's Environment API refines it: the same plugin instance serves both.
    const client = { environment: { config: { consumer: "client" } } };
    const resolved = await plugin.resolveId?.handler.call(client, SPECIFIER);
    expect(resolved).toMatch(/^virtual:precook:/);
  });

  test("watching keeps the virtual proxy, so vite still invalidates importers on rebuild", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry, true);
    const plugin = precooked({ handle });
    await plugin.configResolved?.(WATCHING);

    expect(await plugin.resolveId?.handler(SPECIFIER)).toMatch(/^virtual:precook:/);
  });
});
