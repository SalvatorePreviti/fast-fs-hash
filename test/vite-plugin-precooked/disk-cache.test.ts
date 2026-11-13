import {
  appendFileSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { runnerImport } from "vite";
import type { SourceMapsOption } from "vite-plugin-precooked";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { cacheFiles, generationDirs } from "./_cache-dir.ts";
import { definePrecookedBundles, precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const fixtureEntry = path.resolve(dir, "fixtures/hello-pkg/index.mjs");
const consumerEntry = path.resolve(dir, "fixtures/consumer.mjs");

let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(path.join(tmpdir(), "precooked-cache-"));
});

afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

interface ResultModule {
  result: { greeting: string; sum: number };
}

function makeHandle(buildCounter: { n: number }, sourceMaps?: SourceMapsOption) {
  return definePrecookedBundles(
    [
      {
        name: "hello",
        entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
        rolldown: (defaults) => ({
          ...defaults,
          plugins: [
            ...(Array.isArray(defaults.plugins) ? defaults.plugins : []),
            {
              name: "build-counter",
              buildStart() {
                buildCounter.n += 1;
              },
            },
          ],
        }),
      },
    ],
    { cacheDir, sourceMaps },
  );
}

async function runOnce(handle: ReturnType<typeof makeHandle>) {
  return runnerImport<ResultModule>(consumerEntry, {
    configFile: false,
    plugins: [precooked({ handle })],
  });
}

describe("vite-plugin-precooked: disk cache", () => {
  test("first run builds and writes cache; second run loads from cache without building", async () => {
    const counter = { n: 0 };

    // First run: cache miss, build runs.
    const { module: m1 } = await runOnce(makeHandle(counter));
    expect(m1.result.greeting).toBe("hello from precooked");
    expect(counter.n).toBe(1);

    // The generation is on disk: <bundleName>.<hex10>/bundle.fsh
    expect(cacheFiles(cacheDir).some((f) => f.endsWith("/hello/node/bundle.fsh"))).toBe(true);

    // Second run: cache hit. New handle (so the in-process Promise dedup
    // doesn't apply) but same cacheDir → should load from disk, no build.
    const counter2 = { n: 0 };
    const { module: m2 } = await runOnce(makeHandle(counter2));
    expect(m2.result.greeting).toBe("hello from precooked");
    expect(counter2.n).toBe(0);
  });

  test("modifying a tracked source file invalidates the cache", async () => {
    // Use a fresh fixture file we can mutate without breaking other tests.
    const mutableFixtureDir = mkdtempSync(path.join(tmpdir(), "precooked-mut-"));
    const mutableEntry = path.join(mutableFixtureDir, "index.mjs");
    const mutablePackageJson = path.join(mutableFixtureDir, "package.json");
    writeFileSync(
      mutablePackageJson,
      JSON.stringify({ name: "@precooked-fixtures/mutable", type: "module", main: "./index.mjs" }),
    );
    writeFileSync(mutableEntry, "export const value = 1;\n");

    try {
      let n = 0;
      const makeMutableHandle = () =>
        definePrecookedBundles(
          [
            {
              name: "mutable",
              entries: { "@precooked-fixtures/mutable": mutableEntry },
              rolldown: (defaults) => ({
                ...defaults,
                plugins: [
                  ...(Array.isArray(defaults.plugins) ? defaults.plugins : []),
                  {
                    name: "counter",
                    buildStart() {
                      n += 1;
                    },
                  },
                ],
              }),
            },
          ],
          { cacheDir },
        );

      const mutableConsumer = path.join(mutableFixtureDir, "consumer.mjs");
      writeFileSync(
        mutableConsumer,
        `import { value } from "@precooked-fixtures/mutable";\nexport const result = { value };\n`,
      );

      // First run: build.
      n = 0;
      await runnerImport(mutableConsumer, {
        configFile: false,
        plugins: [precooked({ handle: makeMutableHandle() })],
      });
      expect(n).toBe(1);

      // Second run with no changes: cache hit.
      n = 0;
      await runnerImport(mutableConsumer, {
        configFile: false,
        plugins: [precooked({ handle: makeMutableHandle() })],
      });
      expect(n).toBe(0);

      // Now mutate the source file. Wait long enough for mtime to advance
      // even on filesystems with low-resolution timestamps.
      await new Promise((r) => setTimeout(r, 1100));
      writeFileSync(mutableEntry, "export const value = 2; // changed\n");

      // Third run: stat changed → re-hash → content differs → rebuild.
      n = 0;
      await runnerImport(mutableConsumer, {
        configFile: false,
        plugins: [precooked({ handle: makeMutableHandle() })],
      });
      expect(n).toBe(1);
    } finally {
      rmSync(mutableFixtureDir, { recursive: true, force: true });
    }
  });

  test("a save that does not change content is a cache hit, not a rebuild", async () => {
    // Editors atomically write-and-rename on every save and formatters rewrite
    // identical bytes, so `statsDirty` (stat moved, content identical) is the
    // common case in a watch session — rebuilding on it would burn a full
    // rolldown pass for nothing.
    const fixtureDir = mkdtempSync(path.join(tmpdir(), "precooked-nochange-"));
    const entry = path.join(fixtureDir, "index.mjs");
    const SOURCE = "export const value = 1;\n";
    writeFileSync(path.join(fixtureDir, "package.json"), JSON.stringify({ name: "@f/nochange", type: "module" }));
    writeFileSync(entry, SOURCE);

    try {
      let n = 0;
      const makeHandleFn = () =>
        definePrecookedBundles(
          [
            {
              name: "nochange",
              entries: { "@f/nochange": entry },
              rolldown: (defaults) => ({
                ...defaults,
                plugins: [
                  ...(Array.isArray(defaults.plugins) ? defaults.plugins : []),
                  {
                    name: "counter",
                    buildStart() {
                      n += 1;
                    },
                  },
                ],
              }),
            },
          ],
          { cacheDir },
        );

      const consumer = path.join(fixtureDir, "consumer.mjs");
      writeFileSync(consumer, `import { value } from "@f/nochange";\nexport const result = { value };\n`);
      const run = async (): Promise<number> => {
        n = 0;
        await runnerImport(consumer, { configFile: false, plugins: [precooked({ handle: makeHandleFn() })] });
        return n;
      };

      expect(await run()).toBe(1);

      // Bump the mtime past a low-resolution filesystem's granularity, the way
      // each of these three no-op shapes would in a real edit session.
      const bumpMtime = async (): Promise<void> => {
        await new Promise((r) => setTimeout(r, 1100));
      };

      await bumpMtime();
      writeFileSync(entry, SOURCE); // rewrite identical bytes
      expect(await run()).toBe(0);

      await bumpMtime();
      const staging = path.join(fixtureDir, "index.mjs.tmp");
      writeFileSync(staging, SOURCE);
      renameSync(staging, entry); // atomic write-rename, same content
      expect(await run()).toBe(0);

      await bumpMtime();
      const when = new Date();
      utimesSync(entry, when, when); // pure touch
      expect(await run()).toBe(0);

      // The hit path re-stamps the manifest, so the run after a no-op save is a
      // plain `upToDate` hit rather than another re-hash.
      expect(await run()).toBe(0);
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  test("a cacheDir reached through a symlink still tracks its inputs", async () => {
    // The cache root is the common ancestor of the cache dir and the inputs, and
    // rolldown reports inputs realpath'd. A cacheDir left in its symlinked form
    // therefore shares no prefix with them (macOS hands out `/var/...` for a
    // `/private/var/...` tmpdir), collapsing the root onto the cache dir itself
    // and dropping every input from the tracked set — a cache that can no longer
    // notice a source edit.
    const realDir = mkdtempSync(path.join(tmpdir(), "precooked-realdir-"));
    const linkDir = path.join(realDir, "link");
    symlinkSync(realDir, linkDir, "dir");

    try {
      // Through the symlink, and not yet created: the tail must resolve too.
      const linkedCacheDir = path.join(linkDir, "nested/cache");
      const handle = definePrecookedBundles(
        [{ name: "hello", entries: { "@precooked-fixtures/hello-pkg": fixtureEntry } }],
        {
          cacheDir: linkedCacheDir,
        },
      );

      // Canonicalized, then the handle's own `<id>/<profile>` folder below it.
      expect(handle.cacheDir).toBe(
        path.join(realpathSync.native(realDir), "nested/cache", "t", process.env.NODE_ENV ?? "default"),
      );

      let n = 0;
      const makeLinked = () =>
        definePrecookedBundles(
          [
            {
              name: "hello",
              entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
              rolldown: (defaults) => ({
                ...defaults,
                plugins: [
                  ...(Array.isArray(defaults.plugins) ? defaults.plugins : []),
                  {
                    name: "counter",
                    buildStart() {
                      n += 1;
                    },
                  },
                ],
              }),
            },
          ],
          { cacheDir: linkedCacheDir },
        );

      n = 0;
      await runOnce(makeLinked());
      expect(n).toBe(1);

      // A hit is only possible if the manifest was written, which only happens
      // when every input is inside the root.
      n = 0;
      await runOnce(makeLinked());
      expect(n).toBe(0);
    } finally {
      rmSync(realDir, { recursive: true, force: true });
    }
  });

  test("cache: false rebuilds every run but still writes the .mjs / .mjs.map artifacts to disk", async () => {
    // Workers `import()` the bundle file directly from disk — the .mjs
    // and .mjs.map files MUST be written even when `cache: false` (those
    // files are the bundle, not the cache). What `cache: false` actually
    // disables is the .fsh fingerprint hit-check, so every run runs
    // rolldown and overwrites the artifact.
    let n = 0;
    const buildCounter = {
      name: "counter",
      buildStart() {
        n += 1;
      },
    };
    const handleFn = () =>
      definePrecookedBundles(
        [
          {
            name: "no-cache",
            entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
            cache: false,
            rolldown: (defaults) => ({
              ...defaults,
              plugins: [...(Array.isArray(defaults.plugins) ? defaults.plugins : []), buildCounter],
            }),
          },
        ],
        { cacheDir },
      );

    await runnerImport<ResultModule>(consumerEntry, {
      configFile: false,
      plugins: [precooked({ handle: handleFn() })],
    });
    expect(n).toBe(1);

    // Second run with a fresh handle (no in-process Promise dedup) but
    // same cacheDir: cache: false → another build, even though inputs
    // didn't change.
    n = 0;
    await runnerImport<ResultModule>(consumerEntry, {
      configFile: false,
      plugins: [precooked({ handle: handleFn() })],
    });
    expect(n).toBe(1);

    // The bundle artifacts (.mjs + .mjs.map) are on disk regardless.
    const ours = cacheFiles(cacheDir).filter((f) => f.includes("/no-cache/"));
    expect(ours.some((f) => f.endsWith(".mjs") && !f.endsWith(".mjs.map"))).toBe(true);
    expect(ours.some((f) => f.endsWith(".mjs.map"))).toBe(true);
  });

  test("NODE_ENV picks the profile, so dev and prod are separate caches and both stay warm", async () => {
    // NODE_ENV is not in the fingerprint: it is the default `profile`, which is a DIRECTORY. So the
    // two environments cannot evict each other, and alternating between them costs nothing.
    let n = 0;
    const buildCounter = { name: "counter", buildStart: () => void (n += 1) };
    const run = async (): Promise<number> => {
      n = 0;
      const handle = definePrecookedBundles(
        [
          {
            name: "envtest",
            entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
            rolldown: (defaults) => ({
              ...defaults,
              plugins: [...(Array.isArray(defaults.plugins) ? defaults.plugins : []), buildCounter],
            }),
          },
        ],
        { id: "env", cacheDir },
      );
      await runnerImport(consumerEntry, { configFile: false, plugins: [precooked({ handle })] });
      return n;
    };

    const original = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "development";
      expect(await run()).toBe(1);
      expect(await run()).toBe(0);

      process.env.NODE_ENV = "production";
      expect(await run()).toBe(1); // its own profile, so its own first build

      process.env.NODE_ENV = "development";
      expect(await run()).toBe(0); // ...and dev was never evicted

      expect(generationDirs(path.join(cacheDir, "env")).sort()).toEqual(["development", "production"]);
    } finally {
      if (original === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = original;
      }
    }
  });

  test("extraFingerprint differentiates cache entries (per-bundle)", async () => {
    let n = 0;
    const buildCounter = {
      name: "counter",
      buildStart() {
        n += 1;
      },
    };
    const makeHandle = (extra: string) =>
      definePrecookedBundles(
        [
          {
            name: "extra",
            entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
            extraFingerprint: extra,
            rolldown: (defaults) => ({
              ...defaults,
              plugins: [...(Array.isArray(defaults.plugins) ? defaults.plugins : []), buildCounter],
            }),
          },
        ],
        { cacheDir },
      );

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ handle: makeHandle("v1") })],
    });
    expect(n).toBe(1);

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ handle: makeHandle("v1") })],
    });
    expect(n).toBe(0); // same extra, cache hit

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ handle: makeHandle("v2") })],
    });
    expect(n).toBe(1); // extra changed, cache miss
  });

  test("extraFingerprint at handle level applies to every bundle", async () => {
    let n = 0;
    const buildCounter = {
      name: "counter",
      buildStart() {
        n += 1;
      },
    };
    const makeHandle = (handleExtra: string) =>
      definePrecookedBundles(
        [
          {
            name: "handlex",
            entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
            rolldown: (defaults) => ({
              ...defaults,
              plugins: [...(Array.isArray(defaults.plugins) ? defaults.plugins : []), buildCounter],
            }),
          },
        ],
        { cacheDir, extraFingerprint: handleExtra },
      );

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ handle: makeHandle("a") })],
    });
    expect(n).toBe(1);

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ handle: makeHandle("b") })],
    });
    expect(n).toBe(1); // handle extra changed, miss
  });

  test("deleting the bundle artifact externally invalidates the cache and rebuilds", async () => {
    const counter = { n: 0 };
    await runOnce(makeHandle(counter));
    expect(counter.n).toBe(1);

    const mjs = cacheFiles(cacheDir).find((f) => f.endsWith("/hello/node/bundle.precook.mjs"));
    expect(mjs).toBeDefined();
    unlinkSync(path.join(cacheDir, mjs as string));

    const counter2 = { n: 0 };
    await runOnce(makeHandle(counter2));
    expect(counter2.n).toBe(1);
  });

  test("modifying the bundle artifact externally invalidates the cache and rebuilds", async () => {
    const counter = { n: 0 };
    await runOnce(makeHandle(counter));
    expect(counter.n).toBe(1);

    const mjs = cacheFiles(cacheDir).find((f) => f.endsWith("/hello/node/bundle.precook.mjs"));
    expect(mjs).toBeDefined();
    appendFileSync(path.join(cacheDir, mjs as string), "\n// externally tampered\n");

    const counter2 = { n: 0 };
    await runOnce(makeHandle(counter2));
    expect(counter2.n).toBe(1);
  });

  test("sourceMaps: 'none' — second run is a clean cache hit (no spurious .map tracking)", async () => {
    const counter = { n: 0 };

    await runOnce(makeHandle(counter, "none"));
    expect(counter.n).toBe(1);

    // No .map should have been emitted alongside the .mjs.
    const files = cacheFiles(cacheDir);
    expect(files.some((f) => f.endsWith(".precook.mjs"))).toBe(true);
    expect(files.some((f) => f.endsWith(".precook.mjs.map"))).toBe(false);

    const counter2 = { n: 0 };
    await runOnce(makeHandle(counter2, "none"));
    expect(counter2.n).toBe(0);
  });

  test("an entry that maps to nothing gets no .map, and is still cacheable", async () => {
    // Rolldown emits no `.map` for a chunk with no mapped content, whatever `sourceMaps` asks for.
    // Tracking one anyway made every later `open()` report it missing — a bundle that rebuilt on
    // every run, forever.
    const entry = path.join(cacheDir, "reexport-only.mjs");
    writeFileSync(entry, `export { basename } from "node:path";\n`);
    const build = async () => {
      await using handle = definePrecookedBundles([{ name: "thin", entries: { thin: entry }, watch: false }], {
        cacheDir,
        projectRoot: cacheDir,
      });
      const built = await handle.resolve("thin");
      return { fromCache: built.fromCache, sourceMapFile: built.sourceMapFile };
    };

    expect(await build()).toEqual({ fromCache: false, sourceMapFile: undefined });
    expect(cacheFiles(cacheDir).some((f) => f.endsWith(".precook.mjs.map"))).toBe(false);
    expect(await build()).toEqual({ fromCache: true, sourceMapFile: undefined });
  });

  test("a bundle served from the disk cache names the same inputs and source map as the build that wrote it", async () => {
    const entry = path.join(cacheDir, "hit-entry.mjs");
    writeFileSync(entry, `export const value = 1;\n`);
    const build = async () => {
      await using handle = definePrecookedBundles([{ name: "hit", entries: { hit: entry }, watch: false }], {
        cacheDir,
        projectRoot: cacheDir,
      });
      const built = await handle.resolve("hit");
      const inputFiles = [...built.inputFiles].sort();
      return { file: built.file, fromCache: built.fromCache, inputFiles, sourceMapFile: built.sourceMapFile };
    };

    const written = await build();
    const served = await build();

    expect({ written: written.fromCache, served: served.fromCache }).toEqual({ written: false, served: true });
    expect({ inputFiles: served.inputFiles, sourceMapFile: served.sourceMapFile }).toEqual({
      inputFiles: [realpathSync(entry)],
      sourceMapFile: `${written.file}.map`,
    });
    expect({ inputFiles: written.inputFiles, sourceMapFile: written.sourceMapFile }).toEqual({
      inputFiles: [realpathSync(entry)],
      sourceMapFile: `${written.file}.map`,
    });
  });

  test("a config change is `stale`: one rebuild into the SAME path, then warm again", async () => {
    // The fingerprint lives inside `bundle.fsh`, not in any filename, so a changed configuration
    // opens as `stale` rather than naming a second copy. That is the whole reason the layout needs
    // no retention: the directory a bundle owns holds one generation, whatever the config does.
    const entry = path.join(cacheDir, "stale-entry.mjs");
    writeFileSync(entry, `export const value = 1;\n`);
    const build = async (extraFingerprint: string) => {
      await using handle = definePrecookedBundles(
        [{ name: "st", entries: { st: entry }, extraFingerprint, watch: false }],
        { cacheDir, projectRoot: cacheDir },
      );
      const built = await handle.resolve("st");
      return { file: built.file, fromCache: built.fromCache };
    };

    const first = await build("a");
    expect(first.fromCache).toBe(false);
    expect((await build("a")).fromCache).toBe(true);

    // Changed config: rebuilt, and at the very same path — which is what lets a dependent bake that
    // path into its own artifact and never rebuild for it.
    const changed = await build("b");
    expect(changed.fromCache).toBe(false);
    expect(changed.file).toBe(first.file);

    // And warm again straight after, so `stale` costs exactly one rebuild, not one per run.
    expect((await build("b")).fromCache).toBe(true);
    // One artifact, not two: nothing accumulated for the superseded configuration.
    expect(cacheFiles(cacheDir).filter((f) => f.endsWith(".precook.mjs")).length).toBe(1);
  });
});
