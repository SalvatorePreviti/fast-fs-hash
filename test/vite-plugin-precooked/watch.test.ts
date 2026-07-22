import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { definePrecookedBundles } from "vite-plugin-precooked";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "precooked-watch-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makePkg(value: string): { entry: string; pkgRoot: string } {
  const pkgRoot = path.join(dir, "pkg");
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(
    path.join(pkgRoot, "package.json"),
    JSON.stringify({ name: "@precooked-fixtures/pkg", type: "module" })
  );
  const entry = path.join(pkgRoot, "index.mjs");
  writeFileSync(entry, `export const value = ${JSON.stringify(value)};\n`);
  return { entry, pkgRoot };
}

describe("vite-plugin-precooked: watch via handle subscriptions", () => {
  test("subscribers fire when a tracked source file changes", async () => {
    const { entry } = makePkg("v1");

    await using handle = definePrecookedBundles([
      {
        name: "watch-pkg",
        entries: { "@precooked-fixtures/pkg": entry },
        cache: false,
      },
    ]);

    // First build (kicks off implicit ensureState).
    const first = await handle.resolve("watch-pkg");
    expect(readFileSync(first.file, "utf8")).toContain("v1");

    // Subscribe and wait for the next event.
    const events: string[] = [];
    const fired = new Promise<void>((resolve) => {
      const unsubscribe = handle._subscribe("watch-pkg", (built) => {
        events.push(readFileSync(built.file, "utf8"));
        if (readFileSync(built.file, "utf8").includes("v2")) {
          unsubscribe();
          resolve();
        }
      });
    });

    // Give @parcel/watcher a beat to attach before we mutate.
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(entry, `export const value = "v2";\n`);

    // Race against a hard timeout so a misbehaving watcher can't hang the test.
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("watcher did not fire within 4s")), 4000)
    );
    await Promise.race([fired, timeout]);

    // The event must show the new content.
    expect(events.some((c) => c.includes("v2"))).toBe(true);
  });

  test("subscribing does NOT trigger a build; the bundle stays lazy until resolve", async () => {
    const { entry } = makePkg("v1");

    let builds = 0;
    await using handle = definePrecookedBundles(
      [{ name: "lazy", entries: { "@precooked-fixtures/pkg": entry }, cache: false }],
      { onBundleBuilt: () => (builds += 1) }
    );

    // Passive subscribe — must not kick off a build.
    handle._subscribe("lazy", () => undefined);
    await new Promise((r) => setTimeout(r, 200));
    expect(builds).toBe(0);

    // First resolve is what actually builds it.
    await handle.resolve("lazy");
    expect(builds).toBe(1);
  });

  test("watch survives handle.invalidate(): the watcher re-arms on the rebuilt bundle", async () => {
    const { entry } = makePkg("v1");

    await using handle = definePrecookedBundles([
      { name: "rearm", entries: { "@precooked-fixtures/pkg": entry }, cache: false },
    ]);

    await handle.resolve("rearm");

    const seen: string[] = [];
    const sawV2 = new Promise<void>((resolve) => {
      handle._subscribe("rearm", (built) => {
        const code = readFileSync(built.file, "utf8");
        seen.push(code);
        if (code.includes("v2")) {
          resolve();
        }
      });
    });

    // Drop all in-memory state — the old code stranded the listener here.
    handle.invalidate();
    // Rebuild: the surviving listener must re-arm the watcher.
    await handle.resolve("rearm");

    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(entry, `export const value = "v2";\n`);

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("watcher did not re-arm within 4s")), 4000)
    );
    await Promise.race([sawV2, timeout]);
    expect(seen.some((c) => c.includes("v2"))).toBe(true);
  });

  test("watch: false skips watcher startup; no events fire on file change", async () => {
    const { entry } = makePkg("a");

    await using handle = definePrecookedBundles([
      {
        name: "watch-off",
        entries: { "@precooked-fixtures/pkg": entry },
        cache: false,
        watch: false,
      },
    ]);

    await handle.resolve("watch-off");
    let fired = 0;
    handle._subscribe("watch-off", () => {
      fired += 1;
    });

    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(entry, `export const value = "b";\n`);
    await new Promise((r) => setTimeout(r, 500));

    expect(fired).toBe(0);
  });

  test("invalidate(name) drops the cached bundle so next _resolve rebuilds", async () => {
    const { entry } = makePkg("a");

    await using handle = definePrecookedBundles([
      {
        name: "inv",
        entries: { "@precooked-fixtures/pkg": entry },
        cache: false,
      },
    ]);

    const first = await handle.resolve("inv");
    expect(readFileSync(first.file, "utf8")).toContain("a");

    // Mutate the source file but DON'T wait for the watcher; explicitly invalidate.
    writeFileSync(entry, `export const value = "b";\n`);
    handle.invalidate("inv");

    const second = await handle.resolve("inv");
    expect(readFileSync(second.file, "utf8")).toContain("b");
    expect(second).not.toBe(first); // fresh BuiltBundle instance
  });

  test("invalidate() with no args drops every bundle", async () => {
    const { entry } = makePkg("x");
    await using handle = definePrecookedBundles([
      { name: "a", entries: { "@precooked-fixtures/pkg": entry }, cache: false },
      { name: "b", entries: { "@precooked-fixtures/pkg": entry }, cache: false },
    ]);

    const a1 = await handle.resolve("a");
    const b1 = await handle.resolve("b");
    handle.invalidate();
    const a2 = await handle.resolve("a");
    const b2 = await handle.resolve("b");

    expect(a2).not.toBe(a1);
    expect(b2).not.toBe(b1);
  });

  test("invalidate(name) for a name not in the handle throws", async () => {
    const { entry } = makePkg("x");
    await using handle = definePrecookedBundles([
      { name: "a", entries: { "@precooked-fixtures/pkg": entry }, cache: false },
    ]);
    expect(() => handle.invalidate("nope")).toThrow(/unknown bundle/);
  });

  test("dispose() closes watchers; subsequent _resolve rejects", async () => {
    const { entry } = makePkg("x");
    const handle = definePrecookedBundles([{ name: "d", entries: { "@precooked-fixtures/pkg": entry }, cache: false }]);
    await handle.resolve("d");
    await handle.dispose();
    await expect(handle.resolve("d")).rejects.toThrow(/disposed/);
  });
});
