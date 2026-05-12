/**
 * Tests for the production-ready handle extensions added in 1.0.0-rc.1:
 *   - `handle.warmup()`
 *   - `handle.invalidate({ filePath })`
 *   - `handle.invalidateDisk(name?)`
 *   - `onBundleBuilt` / `onBundleError` callbacks
 *   - `logger` option
 *   - `PRECOOKED_DEBUG=1` env var → default logger
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RolldownOptions } from "rolldown";
import type { PrecookedBuildContext, PrecookedErrorContext, PrecookedLogger } from "vite-plugin-precooked";
import { definePrecookedBundles } from "vite-plugin-precooked";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/hello-pkg/index.mjs");

let dir: string;
let cacheDir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-ext-"));
  cacheDir = path.join(dir, "cache");
  mkdirSync(cacheDir, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("handle.warmup()", () => {
  test("builds every declared bundle in parallel and returns them in declaration order", async () => {
    await using handle = definePrecookedBundles(
      [
        { name: "a", entries: { "@x/a": fixtureEntry }, cache: false },
        { name: "b", entries: { "@x/b": fixtureEntry }, cache: false },
      ],
      { cacheDir }
    );
    const built = await handle.warmup();
    expect(built).toHaveLength(2);
    expect(built[0]?.name).toBe("a");
    expect(built[1]?.name).toBe("b");
  });

  test("rejects after dispose()", async () => {
    const handle = definePrecookedBundles([{ name: "x", entries: { "@x/x": fixtureEntry }, cache: false }], {
      cacheDir,
    });
    await handle.dispose();
    await expect(handle.warmup()).rejects.toThrow(/disposed/);
  });
});

describe("handle.invalidate({ filePath })", () => {
  test("invalidates every bundle whose inputFiles includes the path", async () => {
    let buildCountA = 0;
    let buildCountB = 0;
    const mkBundle = (name: string, counter: { n: number }) => ({
      name,
      entries: { [`@x/${name}`]: fixtureEntry },
      cache: false as const,
      rolldown: (d: RolldownOptions): RolldownOptions => ({
        ...d,
        plugins: [
          ...(Array.isArray(d.plugins) ? d.plugins : []),
          {
            name: "counter",
            buildStart: () => {
              counter.n += 1;
            },
          },
        ],
      }),
    });
    const cntA = { n: 0 };
    const cntB = { n: 0 };
    await using handle = definePrecookedBundles([mkBundle("a", cntA), mkBundle("b", cntB)], { cacheDir });

    // Resolve both — both inputFiles include fixtureEntry.
    await handle.warmup();
    buildCountA = cntA.n;
    buildCountB = cntB.n;
    expect(buildCountA).toBe(1);
    expect(buildCountB).toBe(1);

    // Invalidate by file path → both bundles drop.
    handle.invalidate({ filePath: fixtureEntry });
    await handle.warmup();
    // Each rebuilt once more.
    expect(cntA.n).toBe(2);
    expect(cntB.n).toBe(2);
  });

  test("ignores bundles that haven't been resolved yet", async () => {
    await using handle = definePrecookedBundles([{ name: "x", entries: { "@x/x": fixtureEntry }, cache: false }], {
      cacheDir,
    });
    // Don't resolve. invalidate({ filePath }) should silently do nothing.
    expect(() => handle.invalidate({ filePath: fixtureEntry })).not.toThrow();
  });

  test("accepts relative paths and resolves them against cwd", async () => {
    const originalCwd = process.cwd();
    process.chdir(path.dirname(fixtureEntry));
    try {
      await using handle = definePrecookedBundles([{ name: "x", entries: { "@x/x": fixtureEntry }, cache: false }], {
        cacheDir,
      });
      await handle.resolve("x");
      // Relative path that resolves to fixtureEntry.
      handle.invalidate({ filePath: path.basename(fixtureEntry) });
      // Build again — the in-memory state was dropped.
      const built = await handle.resolve("x");
      expect(built.name).toBe("x");
    } finally {
      process.chdir(originalCwd);
    }
  });
});

describe("handle.invalidateDisk(name?)", () => {
  test("removes .fsh + .precook.mjs + .map artifacts and forces rebuild", async () => {
    const handle = definePrecookedBundles([{ name: "x", entries: { "@x/x": fixtureEntry } }], { cacheDir });
    await handle.resolve("x");
    await handle.dispose();
    const before = readdirSync(cacheDir);
    expect(before.some((f) => f.startsWith("x.") && f.endsWith(".fsh"))).toBe(true);
    expect(before.some((f) => f.startsWith("x.") && f.endsWith(".precook.mjs"))).toBe(true);

    // Reopen the handle and invalidate the disk cache for "x".
    await using handle2 = definePrecookedBundles([{ name: "x", entries: { "@x/x": fixtureEntry } }], { cacheDir });
    const removed = await handle2.invalidateDisk("x");
    expect(removed).toBeGreaterThanOrEqual(3); // .fsh + .precook.mjs + .precook.mjs.map
    const after = readdirSync(cacheDir);
    expect(after.some((f) => f.startsWith("x.") && f.endsWith(".fsh"))).toBe(false);
    expect(after.some((f) => f.startsWith("x.") && f.endsWith(".precook.mjs"))).toBe(false);
  });

  test("with no arg, clears every declared bundle's artifacts", async () => {
    const handle = definePrecookedBundles(
      [
        { name: "a", entries: { "@x/a": fixtureEntry } },
        { name: "b", entries: { "@x/b": fixtureEntry } },
      ],
      { cacheDir }
    );
    await handle.warmup();
    await handle.dispose();

    await using handle2 = definePrecookedBundles(
      [
        { name: "a", entries: { "@x/a": fixtureEntry } },
        { name: "b", entries: { "@x/b": fixtureEntry } },
      ],
      { cacheDir }
    );
    const removed = await handle2.invalidateDisk();
    expect(removed).toBeGreaterThanOrEqual(6); // 3 artifacts × 2 bundles
    // The handle-scope `__project_markers__.fsh` is intentionally NOT
    // removed — it's not a per-bundle artifact. Only per-bundle .fsh
    // files should be gone.
    const remaining = readdirSync(cacheDir);
    expect(remaining.some((f) => f.startsWith("a.") || f.startsWith("b."))).toBe(false);
  });

  test("throws on unknown bundle name", async () => {
    await using handle = definePrecookedBundles([{ name: "x", entries: { "@x/x": fixtureEntry } }], { cacheDir });
    await expect(handle.invalidateDisk("nope")).rejects.toThrow(/unknown bundle/);
  });

  test("returns 0 when cacheDir doesn't exist", async () => {
    await using handle = definePrecookedBundles([{ name: "x", entries: { "@x/x": fixtureEntry } }], {
      cacheDir: path.join(dir, "never-created"),
    });
    expect(await handle.invalidateDisk()).toBe(0);
  });
});

describe("onBundleBuilt / onBundleError callbacks", () => {
  test("onBundleBuilt fires with the right context (cold build, not from watch)", async () => {
    const events: Array<{ name: string; context: PrecookedBuildContext }> = [];
    await using handle = definePrecookedBundles(
      [{ name: "x", entries: { "@x/x": fixtureEntry }, cache: false, watch: false }],
      {
        cacheDir,
        onBundleBuilt: (built, context) => {
          events.push({ name: built.name, context });
        },
      }
    );
    await handle.resolve("x");
    expect(events).toHaveLength(1);
    const ev = events[0];
    expect(ev?.name).toBe("x");
    expect(ev?.context.name).toBe("x");
    expect(ev?.context.fromCache).toBe(false);
    expect(ev?.context.fromWatch).toBe(false);
    expect(ev?.context.durationMs).toBeGreaterThan(0);
  });

  test("onBundleBuilt fires with fromCache=true on a cache hit", async () => {
    const builds: PrecookedBuildContext[] = [];
    const make = () =>
      definePrecookedBundles([{ name: "x", entries: { "@x/x": fixtureEntry }, watch: false }], {
        cacheDir,
        onBundleBuilt: (_b, ctx) => {
          builds.push(ctx);
        },
      });
    {
      const h = make();
      await h.resolve("x");
      await h.dispose();
    }
    // Fresh handle → memo miss but disk-cache hit.
    {
      await using h = make();
      await h.resolve("x");
    }
    expect(builds).toHaveLength(2);
    expect(builds[0]?.fromCache).toBe(false);
    expect(builds[1]?.fromCache).toBe(true);
  });

  test("onBundleError fires when a build fails; error still propagates", async () => {
    const errors: Array<{ err: unknown; context: PrecookedErrorContext }> = [];
    const bogusEntry = path.join(dir, "does-not-exist.mjs");
    await using handle = definePrecookedBundles(
      [{ name: "x", entries: { "@x/x": bogusEntry }, cache: false, watch: false }],
      {
        cacheDir,
        onBundleError: (err, context) => {
          errors.push({ err, context });
        },
      }
    );
    await expect(handle.resolve("x")).rejects.toThrow();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.context.name).toBe("x");
    expect(errors[0]?.context.fromWatch).toBe(false);
    expect(errors[0]?.context.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("a throwing user callback never breaks the build pipeline", async () => {
    await using handle = definePrecookedBundles(
      [{ name: "x", entries: { "@x/x": fixtureEntry }, cache: false, watch: false }],
      {
        cacheDir,
        onBundleBuilt: () => {
          throw new Error("user callback boom");
        },
      }
    );
    // The throw inside onBundleBuilt should be swallowed; resolve still succeeds.
    await expect(handle.resolve("x")).resolves.toBeDefined();
  });
});

describe("logger option", () => {
  test("emits debug/info events on build", async () => {
    const calls: Array<{ level: string; msg: string; ctx: Record<string, unknown> | undefined }> = [];
    const logger: PrecookedLogger = {
      debug: (msg, ctx) => calls.push({ level: "debug", msg, ctx }),
      info: (msg, ctx) => calls.push({ level: "info", msg, ctx }),
    };
    await using handle = definePrecookedBundles(
      [{ name: "x", entries: { "@x/x": fixtureEntry }, cache: false, watch: false }],
      { cacheDir, logger }
    );
    await handle.resolve("x");
    expect(calls.some((c) => c.level === "debug" && c.msg.includes("build start"))).toBe(true);
    expect(calls.some((c) => c.level === "info" && c.msg.includes("build complete"))).toBe(true);
  });

  test("emits error event when a build fails", async () => {
    const errs: Array<{ msg: string; err: unknown }> = [];
    const logger: PrecookedLogger = {
      error: (msg, err) => errs.push({ msg, err }),
    };
    const bogusEntry = path.join(dir, "does-not-exist.mjs");
    await using handle = definePrecookedBundles(
      [{ name: "x", entries: { "@x/x": bogusEntry }, cache: false, watch: false }],
      { cacheDir, logger }
    );
    await expect(handle.resolve("x")).rejects.toThrow();
    expect(errs.some((e) => e.msg.includes("build failed"))).toBe(true);
  });

  test("user-provided logger wins over PRECOOKED_DEBUG", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const originalEnv = process.env.PRECOOKED_DEBUG;
    process.env.PRECOOKED_DEBUG = "1";
    try {
      const myLog: string[] = [];
      const logger: PrecookedLogger = {
        info: (msg) => myLog.push(msg),
      };
      await using handle = definePrecookedBundles(
        [{ name: "x", entries: { "@x/x": fixtureEntry }, cache: false, watch: false }],
        { cacheDir, logger }
      );
      await handle.resolve("x");
      expect(myLog.length).toBeGreaterThan(0);
      // The default-debug logger writes to console.error; the user
      // logger should suppress it.
      const precookedConsoleCalls = consoleSpy.mock.calls.filter(
        (args) => typeof args[0] === "string" && args[0].startsWith("[precooked")
      );
      expect(precookedConsoleCalls).toHaveLength(0);
    } finally {
      if (originalEnv === undefined) {
        delete process.env.PRECOOKED_DEBUG;
      } else {
        process.env.PRECOOKED_DEBUG = originalEnv;
      }
      consoleSpy.mockRestore();
    }
  });
});

describe("PRECOOKED_DEBUG=1 default logger", () => {
  test("when set and no logger option, prints to console.error", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const originalEnv = process.env.PRECOOKED_DEBUG;
    process.env.PRECOOKED_DEBUG = "1";
    try {
      await using handle = definePrecookedBundles(
        [{ name: "x", entries: { "@x/x": fixtureEntry }, cache: false, watch: false }],
        { cacheDir }
      );
      await handle.resolve("x");
      const precookedCalls = consoleSpy.mock.calls.filter(
        (args) => typeof args[0] === "string" && args[0].startsWith("[precooked")
      );
      expect(precookedCalls.length).toBeGreaterThan(0);
    } finally {
      if (originalEnv === undefined) {
        delete process.env.PRECOOKED_DEBUG;
      } else {
        process.env.PRECOOKED_DEBUG = originalEnv;
      }
      consoleSpy.mockRestore();
    }
  });

  test("PRECOOKED_DEBUG=0 / 'false' / '' disables the default logger", async () => {
    for (const value of ["0", "false", ""]) {
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const originalEnv = process.env.PRECOOKED_DEBUG;
      process.env.PRECOOKED_DEBUG = value;
      try {
        await using handle = definePrecookedBundles(
          [
            {
              name: `x_${value || "empty"}`,
              entries: { [`@x/x_${value || "empty"}`]: fixtureEntry },
              cache: false,
              watch: false,
            },
          ],
          { cacheDir }
        );
        await handle.resolve(`x_${value || "empty"}`);
        const precookedCalls = consoleSpy.mock.calls.filter(
          (args) => typeof args[0] === "string" && args[0].startsWith("[precooked")
        );
        expect(precookedCalls).toHaveLength(0);
      } finally {
        if (originalEnv === undefined) {
          delete process.env.PRECOOKED_DEBUG;
        } else {
          process.env.PRECOOKED_DEBUG = originalEnv;
        }
        consoleSpy.mockRestore();
      }
    }
  });
});
