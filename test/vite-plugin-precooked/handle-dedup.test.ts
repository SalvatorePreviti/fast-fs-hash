import path from "node:path";
import { runnerImport } from "vite";
import { definePrecookedBundles, precooked } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

const dir = import.meta.dirname;
const fixtureEntry = path.resolve(dir, "fixtures/hello-pkg/index.mjs");

describe("vite-plugin-precooked: handle dedup", () => {
  test("a shared handle builds each bundle exactly once across multiple plugin instances", async () => {
    let buildCount = 0;

    const handle = definePrecookedBundles([
      {
        name: "hello",
        entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
        // Disable disk cache: this test asserts on the in-process Promise dedup,
        // not on cache hits.
        cache: false,
        rolldown: (defaults) => ({
          ...defaults,
          plugins: [
            ...(Array.isArray(defaults.plugins) ? defaults.plugins : []),
            {
              name: "build-counter",
              buildStart() {
                buildCount += 1;
              },
            },
          ],
        }),
      },
    ]);

    const consumerEntry = path.resolve(dir, "fixtures/consumer.mjs");

    // Two parallel runnerImports each register their own precooked() plugin
    // instance, but both reference the same handle. The handle should
    // memoize the build so it only runs once total.
    await Promise.all([
      runnerImport(consumerEntry, {
        configFile: false,
        plugins: [precooked({ bundles: handle })],
      }),
      runnerImport(consumerEntry, {
        configFile: false,
        plugins: [precooked({ bundles: handle })],
      }),
    ]);

    expect(buildCount).toBe(1);
  });

  test("two distinct handles with identical-looking config build independently", async () => {
    let buildCountA = 0;
    let buildCountB = 0;

    const makeHandle = (counter: { n: number }) =>
      definePrecookedBundles([
        {
          name: "hello",
          entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
          cache: false,
          rolldown: (defaults) => ({
            ...defaults,
            plugins: [
              ...(Array.isArray(defaults.plugins) ? defaults.plugins : []),
              {
                name: "counter",
                buildStart() {
                  counter.n += 1;
                },
              },
            ],
          }),
        },
      ]);

    const counterA = { n: 0 };
    const counterB = { n: 0 };
    const handleA = makeHandle(counterA);
    const handleB = makeHandle(counterB);

    const consumerEntry = path.resolve(dir, "fixtures/consumer.mjs");
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: handleA })],
    });
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [precooked({ bundles: handleB })],
    });

    buildCountA = counterA.n;
    buildCountB = counterB.n;
    expect(buildCountA).toBe(1);
    expect(buildCountB).toBe(1);
  });

  test("definePrecookedBundles rejects empty array", () => {
    expect(() => definePrecookedBundles([])).toThrowError(/at least one bundle/);
  });

  test("definePrecookedBundles rejects duplicate bundle names", () => {
    expect(() =>
      definePrecookedBundles([
        { name: "x", entries: { a: fixtureEntry } },
        { name: "x", entries: { b: fixtureEntry } },
      ])
    ).toThrowError(/duplicate bundle name/);
  });

  test("definePrecookedBundles rejects bundle with no entries", () => {
    expect(() => definePrecookedBundles([{ name: "x", entries: {} }])).toThrowError(/no entries/);
  });
});
