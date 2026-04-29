import path from "node:path";
import { runnerImport } from "vite";
import { definePrecookedBundles, precooked } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

const dir = import.meta.dirname;
const watchEntry = path.resolve(dir, "fixtures/watch-pkg/index.mjs");
const consumerEntry = path.resolve(dir, "fixtures/watch-consumer.mjs");

interface ResultModule {
  result: { value: string };
}

/**
 * Invoke the plugin's `handleHotUpdate` hook directly and assert what it does.
 * The hook is a function on the returned plugin object; we type-narrow then call.
 */
type HotUpdateFn = (
  this: unknown,
  ctx: {
    file: string;
    timestamp: number;
    modules: unknown[];
    read: () => string;
    server: { moduleGraph: { getModuleById: (id: string) => null; invalidateModule: () => void } };
  }
) => unknown;

function getHotUpdate(plugin: ReturnType<typeof precooked>): HotUpdateFn | undefined {
  // biome-ignore lint/suspicious/noExplicitAny: deliberate plugin-type bypass
  const raw = (plugin as any).handleHotUpdate;
  if (typeof raw === "function") {
    return raw as HotUpdateFn;
  }
  if (raw && typeof raw === "object" && typeof raw.handler === "function") {
    return raw.handler as HotUpdateFn;
  }
  return undefined;
}

describe("vite-plugin-precooked: watch-mode invalidation", () => {
  test("changed file inside a precooked package's input set triggers handle invalidation", async () => {
    let buildCount = 0;
    const handle = definePrecookedBundles([
      {
        name: "watch-test",
        entries: { "@precooked-fixtures/watch-pkg": watchEntry },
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

    // First build via runnerImport. Forces the plugin's `configResolved`
    // hook to run and populates the internal `resolutionByName` map.
    const plugin = precooked({ bundles: handle });
    await runnerImport<ResultModule>(consumerEntry, {
      configFile: false,
      plugins: [plugin],
    });
    expect(buildCount).toBe(1);

    // Synthesize a hot-update event for the entry file. The hook should
    // call `handle._invalidate("watch-test")`, dropping its inflight
    // Promise, and return at least one stale module (or undefined if the
    // module graph mock holds nothing).
    const hotUpdate = getHotUpdate(plugin);
    expect(hotUpdate).toBeDefined();

    let invalidated = 0;
    hotUpdate?.call(plugin, {
      file: watchEntry,
      timestamp: Date.now(),
      modules: [],
      read: () => "",
      server: {
        moduleGraph: {
          getModuleById: () => null,
          invalidateModule: () => {
            invalidated += 1;
          },
        },
      },
    });
    // Our mock graph returns null for every id, so invalidateModule is
    // never called — the assertion that matters is that the next build
    // actually runs again.
    expect(invalidated).toBe(0);

    // Next access of the bundle should rebuild because the inflight
    // promise was cleared by `_invalidate`.
    await handle._resolve("watch-test");
    expect(buildCount).toBe(2);
  });

  test("file outside any bundle's input set is ignored (no rebuild, no invalidation)", async () => {
    let buildCount = 0;
    const handle = definePrecookedBundles([
      {
        name: "watch-test-2",
        entries: { "@precooked-fixtures/watch-pkg": watchEntry },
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

    const plugin = precooked({ bundles: handle });
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [plugin],
    });
    expect(buildCount).toBe(1);

    const hotUpdate = getHotUpdate(plugin);
    hotUpdate?.call(plugin, {
      file: "/some/unrelated/path/that/no/bundle/touches.mjs",
      timestamp: Date.now(),
      modules: [],
      read: () => "",
      server: {
        moduleGraph: {
          getModuleById: () => null,
          invalidateModule: () => {
            /* noop */
          },
        },
      },
    });

    // Bundle should still be cached — _resolve returns the same Promise
    // from the inflight map without rebuilding.
    await handle._resolve("watch-test-2");
    expect(buildCount).toBe(1);
  });

  test("watch: false on a bundle skips its invalidation even when a tracked file changes", async () => {
    let buildCount = 0;
    const handle = definePrecookedBundles([
      {
        name: "watch-off",
        entries: { "@precooked-fixtures/watch-pkg": watchEntry },
        cache: false,
        watch: false,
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

    const plugin = precooked({ bundles: handle });
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [plugin],
    });
    expect(buildCount).toBe(1);

    const hotUpdate = getHotUpdate(plugin);
    hotUpdate?.call(plugin, {
      file: watchEntry,
      timestamp: Date.now(),
      modules: [],
      read: () => "",
      server: {
        moduleGraph: {
          getModuleById: () => null,
          invalidateModule: () => {
            /* noop */
          },
        },
      },
    });

    // With watch: false the bundle is NOT invalidated even when its own
    // file changes. _resolve returns the cached promise, no rebuild.
    await handle._resolve("watch-off");
    expect(buildCount).toBe(1);
  });
});
