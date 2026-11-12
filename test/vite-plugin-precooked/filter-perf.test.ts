import path from "node:path";

import { runnerImport } from "vite";
import { describe, expect, test } from "vite-plus/test";

import { precooked } from "./_precooked.ts";

const dir = import.meta.dirname;
const fixtureEntry = path.resolve(dir, "fixtures/hello-pkg/index.mjs");

describe("vite-plugin-precooked: hot-hook filters", () => {
  test("load handler is only invoked for virtual:precook: ids", async () => {
    // Wrap precooked()'s plugin.load to count invocations and observe ids.
    // If filtering works, only `virtual:precook:...` ids reach the handler.
    const seen: string[] = [];
    const base = precooked({
      bundles: [
        {
          name: "hello",
          entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
        },
      ],
    });

    const wrappedLoad = base.load;
    if (typeof wrappedLoad !== "object" || wrappedLoad === null || !("handler" in wrappedLoad)) {
      throw new Error("expected filtered (object-form) load hook");
    }

    const wrapped = {
      ...base,
      load: {
        ...wrappedLoad,
        handler(this: unknown, id: string) {
          seen.push(id);
          return (wrappedLoad.handler as (this: unknown, id: string) => unknown).call(this, id);
        },
      },
    };

    const consumerEntry = path.resolve(dir, "fixtures/consumer.mjs");
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [wrapped],
    });

    expect(seen.length).toBeGreaterThan(0);
    for (const id of seen) {
      expect(id.startsWith("virtual:precook:")).toBe(true);
    }
  });

  test("resolveId handler is only invoked for matching specifiers", async () => {
    const seen: string[] = [];
    const base = precooked({
      bundles: [
        {
          name: "hello",
          entries: { "@precooked-fixtures/hello-pkg": fixtureEntry },
        },
      ],
    });

    const wrappedResolve = base.resolveId;
    if (typeof wrappedResolve !== "object" || wrappedResolve === null || !("handler" in wrappedResolve)) {
      throw new Error("expected filtered (object-form) resolveId hook");
    }

    const wrapped = {
      ...base,
      resolveId: {
        ...wrappedResolve,
        handler(this: unknown, source: string, importer: string | undefined, opts: unknown) {
          seen.push(source);
          return (wrappedResolve.handler as (this: unknown, ...args: unknown[]) => unknown).call(
            this,
            source,
            importer,
            opts,
          );
        },
      },
    };

    const consumerEntry = path.resolve(dir, "fixtures/consumer.mjs");
    await runnerImport(consumerEntry, {
      configFile: false,
      plugins: [wrapped],
    });

    // Every reaching source must be either a configured specifier or one of
    // our own virtual ids (proxies importing the merged module). Filter
    // rejects everything else at the rust level.
    for (const source of seen) {
      const isConfigured = source === "@precooked-fixtures/hello-pkg";
      const isOurVirtual = source.startsWith("virtual:precook:");
      expect(isConfigured || isOurVirtual).toBe(true);
    }
  });
});
