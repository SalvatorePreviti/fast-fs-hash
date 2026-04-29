import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runnerImport } from "vite";
import { definePrecookedBundles, precooked } from "vite-plugin-precooked";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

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

function makeHandle(buildCounter: { n: number }) {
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
    { cacheDir }
  );
}

async function runOnce(handle: ReturnType<typeof makeHandle>) {
  return runnerImport<ResultModule>(consumerEntry, {
    configFile: false,
    plugins: [precooked({ bundles: handle })],
  });
}

describe("vite-plugin-precooked: disk cache", () => {
  test("first run builds and writes cache; second run loads from cache without building", async () => {
    const counter = { n: 0 };

    // First run: cache miss, build runs.
    const { module: m1 } = await runOnce(makeHandle(counter));
    expect(m1.result.greeting).toBe("hello from precooked");
    expect(counter.n).toBe(1);

    // Cache file exists on disk: <bundleName>.<hex16>.fsh
    const files = readdirSync(cacheDir);
    expect(files.some((f) => /^hello\.[0-9a-f]{10}\.fsh$/.test(f))).toBe(true);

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
      JSON.stringify({ name: "@precooked-fixtures/mutable", type: "module", main: "./index.mjs" })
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
          { cacheDir }
        );

      const mutableConsumer = path.join(mutableFixtureDir, "consumer.mjs");
      writeFileSync(
        mutableConsumer,
        `import { value } from "@precooked-fixtures/mutable";\nexport const result = { value };\n`
      );

      // First run: build.
      n = 0;
      await runnerImport(mutableConsumer, {
        configFile: false,
        plugins: [precooked({ bundles: makeMutableHandle() })],
      });
      expect(n).toBe(1);

      // Second run with no changes: cache hit.
      n = 0;
      await runnerImport(mutableConsumer, {
        configFile: false,
        plugins: [precooked({ bundles: makeMutableHandle() })],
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
        plugins: [precooked({ bundles: makeMutableHandle() })],
      });
      expect(n).toBe(1);
    } finally {
      rmSync(mutableFixtureDir, { recursive: true, force: true });
    }
  });

  test("cache: false disables the cache entirely (no .fsh written)", async () => {
    const handle = definePrecookedBundles(
      [
        {
          name: "no-cache",
          entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
          cache: false,
        },
      ],
      { cacheDir }
    );

    await runnerImport<ResultModule>(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: handle })],
    });

    // No cache files for this bundle should exist.
    let dirContents: string[] = [];
    try {
      dirContents = readdirSync(cacheDir);
    } catch {
      // cacheDir may not exist if cache was disabled before any write.
    }
    expect(dirContents.some((f) => f.startsWith("no-cache."))).toBe(false);
  });

  test("changing NODE_ENV produces a second cache file; alternating envs both stay warm", async () => {
    let n = 0;
    const buildCounter = {
      name: "counter",
      buildStart() {
        n += 1;
      },
    };
    const makeHandle = () =>
      definePrecookedBundles(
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
        { cacheDir }
      );

    const original = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "development";
      n = 0;
      await runnerImport(consumerEntry, {
        configFile: false,
        plugins: [precooked({ bundles: makeHandle() })],
      });
      expect(n).toBe(1); // first run in dev, cache miss

      n = 0;
      await runnerImport(consumerEntry, {
        configFile: false,
        plugins: [precooked({ bundles: makeHandle() })],
      });
      expect(n).toBe(0); // same NODE_ENV, cache hit

      process.env.NODE_ENV = "production";
      n = 0;
      await runnerImport(consumerEntry, {
        configFile: false,
        plugins: [precooked({ bundles: makeHandle() })],
      });
      expect(n).toBe(1); // NODE_ENV changed, different fingerprint → different file → cache miss

      // Two cache files coexist: dev and prod, on disk side by side.
      const envFiles = readdirSync(cacheDir).filter((f) => f.startsWith("envtest."));
      expect(envFiles.length).toBe(2);

      // Switching back to dev hits the original cache entry — not a fresh build.
      process.env.NODE_ENV = "development";
      n = 0;
      await runnerImport(consumerEntry, {
        configFile: false,
        plugins: [precooked({ bundles: makeHandle() })],
      });
      expect(n).toBe(0);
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
        { cacheDir }
      );

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: makeHandle("v1") })],
    });
    expect(n).toBe(1);

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: makeHandle("v1") })],
    });
    expect(n).toBe(0); // same extra, cache hit

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: makeHandle("v2") })],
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
        { cacheDir, extraFingerprint: handleExtra }
      );

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: makeHandle("a") })],
    });
    expect(n).toBe(1);

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: makeHandle("b") })],
    });
    expect(n).toBe(1); // handle extra changed, miss
  });

  test("cacheFile pins a stable filename; alternating fingerprints overwrite the same file", async () => {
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
            name: "pinned",
            entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
            extraFingerprint: extra,
            cacheFile: "pinned.fsh",
            rolldown: (defaults) => ({
              ...defaults,
              plugins: [...(Array.isArray(defaults.plugins) ? defaults.plugins : []), buildCounter],
            }),
          },
        ],
        { cacheDir }
      );

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: makeHandle("v1") })],
    });
    expect(n).toBe(1);

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: makeHandle("v2") })],
    });
    expect(n).toBe(1); // different fingerprint, but pinned filename → cache invalidates and rebuilds

    // Exactly one cache file with the pinned name; no fingerprint-suffixed siblings.
    const files = readdirSync(cacheDir).filter((f) => f.startsWith("pinned."));
    expect(files).toEqual(["pinned.fsh"]);
  });

  test("extraFingerprint encodes records with sorted keys (insertion order doesn't matter)", async () => {
    let n = 0;
    const buildCounter = {
      name: "counter",
      buildStart() {
        n += 1;
      },
    };
    const makeHandle = (extra: Record<string, string>) =>
      definePrecookedBundles(
        [
          {
            name: "rec",
            entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
            extraFingerprint: extra,
            rolldown: (defaults) => ({
              ...defaults,
              plugins: [...(Array.isArray(defaults.plugins) ? defaults.plugins : []), buildCounter],
            }),
          },
        ],
        { cacheDir }
      );

    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: makeHandle({ a: "1", b: "2" }) })],
    });
    expect(n).toBe(1);

    // Same content, different insertion order — should hit the cache.
    n = 0;
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: makeHandle({ b: "2", a: "1" }) })],
    });
    expect(n).toBe(0);
  });
});
