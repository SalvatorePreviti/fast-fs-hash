import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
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

    // Cache file exists on disk.
    const cachePath = path.join(cacheDir, "hello.fsh");
    expect(() => statSync(cachePath)).not.toThrow();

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

    expect(() => statSync(path.join(cacheDir, "no-cache.fsh"))).toThrowError(/ENOENT/);
  });
});
