import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createServer, normalizePath } from "vite";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { definePrecookedBundles, precooked } from "./_precooked.ts";

// Vitest's `fsModuleCache` reuses a module's transformed code across runs under a key it derives from
// the module's own source and the config. What the plugin answers depends on more than that, so the
// plugin registers a key generator through the `defineCacheKeyGenerator` vitest passes `configureVitest`.

type CacheKeyGenerator = (context: { id: string }) => string | false | undefined;

const SPECIFIER = "@precooked-fixtures/fsc-pkg";

let dir: string;

function writeFixture(): string {
  const pkgRoot = path.join(dir, "pkg");
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(path.join(pkgRoot, "internal.mjs"), "export const marker = 'deep';\n");
  writeFileSync(path.join(pkgRoot, "index.mjs"), "export * from './internal.mjs';\n");
  // The `*` pattern is no named subpath: `internal.mjs` is reachable only as a deep import into the chunk.
  writeFileSync(
    path.join(pkgRoot, "package.json"),
    JSON.stringify({ name: SPECIFIER, type: "module", exports: { ".": "./index.mjs", "./*": "./*" } }),
  );
  return path.join(pkgRoot, "index.mjs");
}

function makeHandle(entry: string) {
  return definePrecookedBundles(
    [{ name: "fsc", entries: { [SPECIFIER]: entry }, subpaths: true, cache: false, watch: false }],
    { cacheDir: path.join(dir, "cache") },
  );
}

/** The generator a plugin registers, the way vitest 5 collects it. */
function cacheKeyGeneratorOf(plugin: ReturnType<typeof precooked>): CacheKeyGenerator {
  const generators: CacheKeyGenerator[] = [];
  plugin.configureVitest?.({ defineCacheKeyGenerator: (g) => generators.push(g) });
  expect(generators).toHaveLength(1);
  return generators[0] as CacheKeyGenerator;
}

/** The id a `resolveId` answer names, in either shape vite takes. */
function idOf(answer: string | { id: string } | null | undefined): string | null | undefined {
  return typeof answer === "string" ? answer : answer?.id;
}

beforeEach(() => {
  // Real path: the ids vite hands vitest are, and so are the entries the handle keeps.
  dir = mkdtempSync(path.join(realpathSync(tmpdir()), "precooked-fsc-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("vite-plugin-precooked: vitest's module cache", () => {
  test("a module cached by a run is not reused by a watch session, which keeps importers in vite's graph", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry);
    const running = precooked({ handle });
    await running.configResolved?.({ _vitest: { watch: false } });
    const watching = precooked({ handle });
    await watching.configResolved?.({ _vitest: { watch: true } });

    const testFile = { id: path.join(dir, "a.test.ts") };
    expect(cacheKeyGeneratorOf(running)(testFile)).not.toBe(cacheKeyGeneratorOf(watching)(testFile));
  });

  test("a module cached on one bundle cache dir is not reused with another", async () => {
    const entry = writeFixture();
    await using first = makeHandle(entry);
    await using second = definePrecookedBundles(
      [{ name: "fsc", entries: { [SPECIFIER]: entry }, subpaths: true, cache: false, watch: false }],
      { cacheDir: path.join(dir, "other-cache") },
    );
    const testFile = { id: path.join(dir, "a.test.ts") };
    expect(cacheKeyGeneratorOf(precooked({ handle: first }))(testFile)).not.toBe(
      cacheKeyGeneratorOf(precooked({ handle: second }))(testFile),
    );
  });

  test("a path into a precooked package is never served from the cache, since a rebuild moves its slots", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry);
    const generate = cacheKeyGeneratorOf(precooked({ handle }));

    expect(generate({ id: entry })).toBe(false);
    expect(generate({ id: path.join(path.dirname(entry), "internal.mjs") })).toBe(false);
  });

  test("every path into a package the project routes here is served from the chunk, not only the first", async () => {
    const entry = writeFixture();
    const pkgRoot = path.dirname(entry);
    writeFileSync(path.join(pkgRoot, "other.mjs"), "export const other = 'other';\n");
    writeFileSync(entry, "export * from './internal.mjs';\nexport * from './other.mjs';\n");
    await using handle = makeHandle(entry);
    const plugin = precooked({ handle });

    // Vite's resolver with no alias in the way: the specifier reaches the plugin itself.
    const routed = {
      resolve: async (source: string) => {
        const id = await plugin.resolveId?.handler(source);
        return typeof id === "string" ? { id } : (id ?? null);
      },
    };
    const generate = cacheKeyGeneratorOf(plugin);
    for (const file of ["internal.mjs", "other.mjs"]) {
      const code = await plugin.load?.handler.call(routed, path.join(pkgRoot, file));
      expect(code, file).toMatch(/\.precook\.mjs/);
      // Served from the chunk, so its cached copy would outlive a rebuild that moves its slots.
      expect(generate({ id: path.join(pkgRoot, file) }), file).toBe(false);
    }
  });

  test("a deep-import proxy id from an earlier run still resolves and loads from the chunk", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry);
    const proxyId = (await precooked({ handle }).resolveId?.handler(`${SPECIFIER}/internal.mjs`)) as string;
    expect(proxyId).toMatch(/^virtual:precook:/);

    // A fresh plugin has registered nothing, as in the next run reading an importer vitest cached.
    expect(await precooked({ handle }).resolveId?.handler(proxyId)).toBe(proxyId);
    expect(await precooked({ handle }).load?.handler(proxyId)).toMatch(/\.precook\.mjs/);
  });

  test("an earlier run's deep-import id whose module left the bundle resolves where its specifier does without it", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry);
    const proxyId = (await precooked({ handle }).resolveId?.handler(`${SPECIFIER}/internal.mjs`)) as string;
    writeFileSync(entry, "export const other = 1;\n");
    handle.invalidate();

    // Vite's resolver, which the plugin asks where the specifier resolves now.
    const asked: string[] = [];
    const internal = path.join(path.dirname(entry), "internal.mjs");
    const vite = {
      resolve: async (source: string) => {
        asked.push(source);
        return { id: internal };
      },
    };
    expect(idOf(await precooked({ handle }).resolveId?.handler.call(vite, proxyId))).toBe(internal);
    expect(asked).toEqual([`${SPECIFIER}/internal.mjs`]);
  });

  test("an earlier run's suffixed deep-import id whose module left the bundle lets vite resolve the suffix", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry);
    const proxyId = (await precooked({ handle }).resolveId?.handler(`${SPECIFIER}/internal.mjs?raw`)) as string;
    expect(proxyId).toMatch(/^virtual:precook:.*\?raw$/);
    writeFileSync(entry, "export const other = 1;\n");
    handle.invalidate();

    // Vite places the query itself, beside any of its own.
    const asked: string[] = [];
    const answer = `${path.join(path.dirname(entry), "internal.mjs")}?v=1&raw`;
    const vite = {
      resolve: async (source: string) => {
        asked.push(source);
        return { id: answer };
      },
    };
    expect(idOf(await precooked({ handle }).resolveId?.handler.call(vite, proxyId))).toBe(answer);
    expect(asked).toEqual([`${SPECIFIER}/internal.mjs?raw`]);
  });

  test("an earlier run's deep-import id whose package the bundle no longer declares resolves where it does without it", async () => {
    const entry = writeFixture();
    let proxyId: string;
    {
      await using before = makeHandle(entry);
      proxyId = (await precooked({ handle: before }).resolveId?.handler(`${SPECIFIER}/internal.mjs`)) as string;
    }
    // The same bundle name, now declaring another package.
    await using handle = definePrecookedBundles(
      [
        {
          name: "fsc",
          entries: { "@precooked-fixtures/fsc-renamed": entry },
          subpaths: true,
          cache: false,
          watch: false,
        },
      ],
      { cacheDir: path.join(dir, "cache") },
    );

    const internal = path.join(path.dirname(entry), "internal.mjs");
    const vite = { resolve: async () => ({ id: internal }) };
    expect(idOf(await precooked({ handle }).resolveId?.handler.call(vite, proxyId))).toBe(internal);
  });

  test("an earlier run's deep-import id whose module left the bundle keeps vite's external answer", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry);
    const proxyId = (await precooked({ handle }).resolveId?.handler(`${SPECIFIER}/internal.mjs`)) as string;
    writeFileSync(entry, "export const other = 1;\n");
    handle.invalidate();

    const answer = { id: path.join(path.dirname(entry), "internal.mjs"), external: true };
    const vite = { resolve: async () => answer };
    expect(await precooked({ handle }).resolveId?.handler.call(vite, proxyId)).toEqual(answer);
  });

  test("an earlier run's deep-import id whose module is gone everywhere fails to resolve", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry);
    const proxyId = (await precooked({ handle }).resolveId?.handler(`${SPECIFIER}/internal.mjs`)) as string;
    writeFileSync(entry, "export const other = 1;\n");
    handle.invalidate();

    const vite = { resolve: async () => null };
    await expect(precooked({ handle }).resolveId?.handler.call(vite, proxyId)).rejects.toThrow(
      `no longer holds "${SPECIFIER}/internal.mjs"`,
    );
  });

  test("an earlier run's deep-import id into the second package of a merged bundle still loads from the chunk", async () => {
    // Two packages side by side, neither under a `node_modules`: each resolves its own name only.
    const packages = ["a", "b"].map((name) => {
      const pkgRoot = path.join(dir, name);
      mkdirSync(pkgRoot, { recursive: true });
      writeFileSync(path.join(pkgRoot, "deep.mjs"), `export const marker = 'deep-${name}';\n`);
      writeFileSync(path.join(pkgRoot, "index.mjs"), "export * from './deep.mjs';\n");
      writeFileSync(
        path.join(pkgRoot, "package.json"),
        JSON.stringify({ name: `${SPECIFIER}-${name}`, type: "module", exports: { ".": "./index.mjs", "./*": "./*" } }),
      );
      return { specifier: `${SPECIFIER}-${name}`, entry: path.join(pkgRoot, "index.mjs") };
    });
    const [a, b] = packages as [(typeof packages)[number], (typeof packages)[number]];
    await using handle = definePrecookedBundles(
      [
        {
          name: "merged",
          entries: { [a.specifier]: a.entry, [b.specifier]: b.entry },
          subpaths: true,
          cache: false,
          watch: false,
        },
      ],
      { cacheDir: path.join(dir, "cache") },
    );
    const proxyId = (await precooked({ handle }).resolveId?.handler(`${b.specifier}/deep.mjs`, b.entry)) as string;
    expect(proxyId).toMatch(/^virtual:precook:/);

    // The next run's re-check and load name no importer.
    expect(await precooked({ handle }).resolveId?.handler(proxyId)).toBe(proxyId);
    expect(await precooked({ handle }).load?.handler(proxyId)).toMatch(/\.precook\.mjs/);
  });

  test("an earlier run's deep-import id of a second precooked instance is answered by that instance", async () => {
    // Installed-shaped, so vite's own resolver finds the package from the importer.
    const pkgRoot = path.join(dir, "node_modules", SPECIFIER);
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(path.join(pkgRoot, "internal.mjs"), "export const marker = 'deep';\n");
    writeFileSync(path.join(pkgRoot, "index.mjs"), "export * from './internal.mjs';\n");
    writeFileSync(
      path.join(pkgRoot, "package.json"),
      JSON.stringify({ name: SPECIFIER, type: "module", exports: { ".": "./index.mjs", "./*": "./*" } }),
    );
    const importer = path.join(dir, "a.test.ts");
    writeFileSync(importer, "");
    await using other = definePrecookedBundles(
      [{ name: "first", entries: { "@precooked-fixtures/fsc-first": writeFixture() }, cache: false, watch: false }],
      { cacheDir: path.join(dir, "cache") },
    );
    await using handle = definePrecookedBundles(
      [
        {
          name: "second",
          entries: { [SPECIFIER]: path.join(pkgRoot, "index.mjs") },
          subpaths: true,
          cache: false,
          watch: false,
        },
      ],
      { cacheDir: path.join(dir, "second-cache") },
    );
    const server = await createServer({
      configFile: false,
      root: dir,
      logLevel: "silent",
      plugins: [precooked({ handle: other }), precooked({ handle })],
    });
    try {
      const deep = `${SPECIFIER}/internal.mjs`;
      const proxyId = (await server.pluginContainer.resolveId(deep, importer))?.id as string;
      expect(proxyId).toMatch(/^virtual:precook:second:/);
      writeFileSync(path.join(pkgRoot, "index.mjs"), "export const other = 1;\n");
      handle.invalidate();

      // The first instance leaves the id alone, so the instance that minted it sees its module gone.
      // Vite versions a dependency's id with `?v=`; the file is what matters.
      const resolved = (await server.pluginContainer.resolveId(proxyId, importer))?.id;
      expect(resolved?.split("?")[0]).toBe(normalizePath(path.join(pkgRoot, "internal.mjs")));
    } finally {
      await server.close();
    }
  });

  test("a proxy id of another handle with a same-named bundle of the same package loads that handle's artifact", async () => {
    const entry = writeFixture();
    await using first = makeHandle(entry);
    await using second = definePrecookedBundles(
      [{ name: "fsc", entries: { [SPECIFIER]: entry }, subpaths: true, cache: false, watch: false }],
      { cacheDir: path.join(dir, "second-cache") },
    );
    const secondPlugin = precooked({ handle: second });
    // Minted by the second instance, as an earlier run's importer vitest cached would hold it.
    const proxyId = (await secondPlugin.resolveId?.handler(SPECIFIER)) as string;
    const server = await createServer({
      configFile: false,
      root: dir,
      logLevel: "silent",
      plugins: [precooked({ handle: first }), secondPlugin],
    });
    try {
      expect(idOf(await server.pluginContainer.resolveId(proxyId))).toBe(proxyId);
      const code = (await server.pluginContainer.load(proxyId)) as string;
      expect(code).toContain(normalizePath(path.join(dir, "second-cache")));
      expect(code).not.toContain(normalizePath(path.join(dir, "cache")));
    } finally {
      await server.close();
    }
  });

  test("an earlier run's deep-import id whose package moved to another bundle resolves to that bundle's proxy", async () => {
    const entry = writeFixture();
    let proxyId: string;
    {
      await using before = makeHandle(entry);
      proxyId = (await precooked({ handle: before }).resolveId?.handler(`${SPECIFIER}/internal.mjs`)) as string;
    }
    const otherEntry = path.join(dir, "other", "index.mjs");
    mkdirSync(path.dirname(otherEntry), { recursive: true });
    writeFileSync(otherEntry, "export const other = 1;\n");
    // The id's bundle still exists, declaring something else; the package now lives in "moved".
    await using handle = definePrecookedBundles(
      [
        { name: "fsc", entries: { "@precooked-fixtures/fsc-other": otherEntry }, cache: false, watch: false },
        { name: "moved", entries: { [SPECIFIER]: entry }, subpaths: true, cache: false, watch: false },
      ],
      { cacheDir: path.join(dir, "cache") },
    );
    const server = await createServer({
      configFile: false,
      root: dir,
      logLevel: "silent",
      plugins: [precooked({ handle })],
    });
    try {
      const resolved = (await server.pluginContainer.resolveId(proxyId))?.id;
      expect(resolved).toMatch(/^virtual:precook:moved:/);
      expect(await server.pluginContainer.load(resolved as string)).toMatch(/\.precook\.mjs/);
    } finally {
      await server.close();
    }
  });

  test("an earlier run's deep-import id of a bundle since removed resolves where its specifier does now", async () => {
    const entry = writeFixture();
    let proxyId: string;
    {
      await using before = makeHandle(entry);
      proxyId = (await precooked({ handle: before }).resolveId?.handler(`${SPECIFIER}/internal.mjs`)) as string;
    }
    await using handle = definePrecookedBundles(
      [
        {
          name: "renamed",
          entries: { "@precooked-fixtures/fsc-renamed": entry },
          subpaths: true,
          cache: false,
          watch: false,
        },
      ],
      { cacheDir: path.join(dir, "cache") },
    );

    const internal = path.join(path.dirname(entry), "internal.mjs");
    const vite = { resolve: async () => ({ id: internal }) };
    expect(idOf(await precooked({ handle }).resolveId?.handler.call(vite, proxyId))).toBe(internal);
  });

  test("a project that resolves the package elsewhere loads its paths as source, cached once that is known", async () => {
    const entry = writeFixture();
    await using handle = makeHandle(entry);
    const plugin = precooked({ handle });
    const generate = cacheKeyGeneratorOf(plugin);
    const internal = path.join(path.dirname(entry), "internal.mjs");

    // An alias back to source: vite's resolver sends the specifier to the file, not to the plugin.
    const aliased = { resolve: async () => ({ id: entry }) };
    expect(await plugin.load?.handler.call(aliased, internal)).toBeNull();
    expect(typeof generate({ id: internal })).toBe("string");
  });
});
