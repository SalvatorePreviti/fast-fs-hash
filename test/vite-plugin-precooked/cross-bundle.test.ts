import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { runnerImport } from "vite";
import type { BuiltBundle, PrecookedBundleConfig } from "vite-plugin-precooked";
import { precookedNodeEntry } from "vite-plugin-precooked";
import { afterEach, describe, expect, test } from "vite-plus/test";

import { cacheFiles } from "./_cache-dir.ts";
import { definePrecookedBundles, precooked } from "./_precooked.ts";

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/cross-bundle");
const vendorEntry = path.join(fixturesDir, "node_modules/vendor-lib/index.mjs");
const pkgBEntry = path.join(fixturesDir, "pkg-b/entry.mjs");
const pkgAEntry = path.join(fixturesDir, "pkg-a/entry.mjs");
const consumer = path.join(fixturesDir, "consumer.mjs");

/** Present in an artifact only if that bundle inlined the file instead of importing it. */
const VENDOR_SOURCE = "vendor-lib-inlined-source";
const B_SOURCE = "pkg-b-inlined-source";

const readCode = (built: BuiltBundle): string => readFileSync(built.file, "utf8");

/**
 * A layered library in miniature: one installed package (`vendor-lib`), one local package on top of
 * it (`pkg-b`), and one local package on top of both (`pkg-a`) — so `vendor-lib` is reached by two
 * routes and has to stay a single instance.
 */
const GRAPH: readonly PrecookedBundleConfig[] = [
  { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
  { name: "b", entries: { "pkg-b": pkgBEntry }, cache: false, watch: false },
  { name: "a", entries: { "pkg-a": pkgAEntry }, cache: false, watch: false },
];

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A writable copy of the vendor package, for the tests that edit it. */
function makeVendorCopy(marker: string): { dir: string; entry: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "precooked-cross-bundle-"));
  tempDirs.push(dir);
  const pkgRoot = path.join(dir, "node_modules/vendor-lib");
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: "vendor-lib", type: "module" }));
  const entry = path.join(pkgRoot, "index.mjs");
  writeFileSync(entry, `export const shared = { marker: ${JSON.stringify(marker)} };\n`);
  return { dir, entry };
}

describe("vite-plugin-precooked: cross-bundle dependencies", () => {
  test("a dependency's specifiers are imported from its artifact, not inlined or re-resolved", async () => {
    await using handle = definePrecookedBundles(GRAPH);

    const [vendor, b, a] = await Promise.all([handle.resolve("vendor"), handle.resolve("b"), handle.resolve("a")]);

    // Each bundle holds its own source and nothing below it. Before cross-bundle edges, `a` and `b` each
    // resolved `vendor-lib` through node and inlined (or externalized to) a copy of their own.
    expect(readCode(vendor)).toContain(VENDOR_SOURCE);
    expect(readCode(b)).toContain(B_SOURCE);
    expect(readCode(b)).not.toContain(VENDOR_SOURCE);
    expect(readCode(a)).not.toContain(B_SOURCE);
    expect(readCode(a)).not.toContain(VENDOR_SOURCE);
  });

  test("runtime: the diamond converges on one instance of the shared dependency", async () => {
    await using handle = definePrecookedBundles(GRAPH);

    const { module: mod } = await runnerImport<{ result: Record<string, unknown> }>(consumer, {
      configFile: false,
      plugins: [precooked({ handle })],
    });

    // `sameSharedObject` is the assertion that matters: `pkg-a` reaches `vendor-lib` directly AND
    // through `pkg-b`, and only a single module instance makes those the same object.
    expect(mod.result).toEqual({
      sameSharedObject: true,
      bMarker: B_SOURCE,
      sharedMarker: VENDOR_SOURCE,
    });
  });

  test("importing a sibling's specifier wires the edge", async () => {
    await using handle = definePrecookedBundles([
      { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
      // `vendor` declaring "vendor-lib" as an entry is the whole declaration needed.
      { name: "b", entries: { "pkg-b": pkgBEntry }, cache: false, watch: false },
    ]);

    const b = await handle.resolve("b");
    // Externalized to vendor's proxy rather than inlined, which is what one shared copy looks like.
    expect(readCode(b)).not.toContain(VENDOR_SOURCE);
    expect(readCode(b)).toMatch(/from"\.\.\/\.\.\/vendor\/node\/entry\./);
  });

  test("an auto-wired edge produces one shared instance at runtime", async () => {
    await using handle = definePrecookedBundles([
      { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
      { name: "b", entries: { "pkg-b": pkgBEntry }, cache: false, watch: false },
    ]);

    const [vendorEntryFile, bEntryFile] = await Promise.all([
      precookedNodeEntry(handle, "vendor-lib"),
      precookedNodeEntry(handle, "pkg-b"),
    ]);
    const [fromVendor, fromB] = await Promise.all([
      import(pathToFileURL(vendorEntryFile).href),
      import(pathToFileURL(bEntryFile).href),
    ]);
    expect(fromB.fromB.shared).toBe(fromVendor.shared);
  });

  test("declaring the specifier in your own entries keeps a second copy on purpose", async () => {
    await using handle = definePrecookedBundles([
      { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
      {
        name: "b",
        // Deliberately a second copy — the error exists for the silent case, not to forbid the choice.
        // Saying so in `entries` is what makes it a decision rather than a default that happened to answer.
        entries: { "pkg-b": pkgBEntry, "vendor-lib": vendorEntry },
        cache: false,
        watch: false,
      },
    ]);

    expect(readCode(await handle.resolve("b"))).toContain(VENDOR_SOURCE);
  });

  test("a blanket transitivePackages does not get to inline a sibling's entry", async () => {
    await using handle = definePrecookedBundles([
      { name: "vendor", entries: { "vendor-lib": vendorEntry }, cache: false, watch: false },
      {
        name: "b",
        entries: { "pkg-b": pkgBEntry },
        // The shape that regressed a real consumer: a catch-all answering for every id it is asked
        // about, including one another bundle declares. `entries` outranks it — a declared specifier
        // is not a transitive package — so the edge wins over the policy, not the other way round.
        transitivePackages: (id) => (id === "some-runner" ? "external" : "bundle"),
        cache: false,
        watch: false,
      },
    ]);

    expect(readCode(await handle.resolve("b"))).not.toContain(VENDOR_SOURCE);
  });

  test("a dependency's edits never rebuild its dependents", async () => {
    const { dir, entry } = makeVendorCopy("v1");
    const localB = path.join(dir, "b.mjs");
    writeFileSync(localB, `export { shared } from "vendor-lib";\nexport const b = 1;\n`);

    await using handle = definePrecookedBundles(
      [
        { name: "vendor", entries: { "vendor-lib": entry }, watch: false },
        { name: "b", entries: { "pkg-b": localB }, watch: false },
      ],
      { projectRoot: dir, cacheDir: path.join(dir, ".precooked") },
    );

    const cold = await handle.resolve("b");
    expect(cold.fromCache).toBe(false);
    const proxyImport = readCode(cold).match(/\.\.\/\.\.\/[^"']+\/entry\.[^"']+\.mjs/)?.[0];
    expect(proxyImport).toBeDefined();

    // A different vendor implementation, and a different export surface with it.
    writeFileSync(entry, `export const shared = { marker: "v2" };\nexport const extra = 2;\n`);
    handle.invalidate();

    const after = await handle.resolve("b");
    // `b` imports `vendor` externally at a path derived from vendor's *configuration*, so nothing
    // about vendor's content or exports reaches it: same artifact, same proxy, served from cache.
    expect(after.fromCache).toBe(true);
    expect(after.file).toBe(cold.file);
    expect(readCode(after)).toContain(proxyImport as string);
    // ...and the proxy itself was refreshed, so it fronts the new build rather than the old one.
    // Resolved against `b`'s own artifact, which is what node does with that relative import.
    const vendorFile = (await handle.resolve("vendor")).file;
    const proxyPath = path.resolve(path.dirname(cold.file), proxyImport as string);
    expect(path.dirname(proxyPath)).toBe(path.dirname(vendorFile));
    expect(readFileSync(proxyPath, "utf8")).toContain(path.basename(vendorFile));
  });

  test("invalidating a dependency leaves its dependents alone", async () => {
    const { dir, entry } = makeVendorCopy("v1");
    const localB = path.join(dir, "b.mjs");
    writeFileSync(localB, `export { shared } from "vendor-lib";\n`);

    await using handle = definePrecookedBundles(
      [
        { name: "vendor", entries: { "vendor-lib": entry }, cache: false, watch: false },
        { name: "b", entries: { "pkg-b": localB }, cache: false, watch: false },
      ],
      { projectRoot: dir, cacheDir: path.join(dir, ".precooked") },
    );

    const first = await handle.resolve("b");
    handle.invalidate("vendor");
    // Nothing to redo: `b`'s artifact imports a path that survives vendor's rebuild.
    expect(await handle.resolve("b")).toBe(first);
  });

  test("a vendor-style graph stays relocatable: cache dir copied elsewhere still loads", async () => {
    // The one shape that has no absolute paths to begin with — `preservePaths: false` drops the
    // per-file intrinsics, `vendor` drops the source-map prologue, `"bundle"` leaves no external
    // node_modules path. A cross-bundle edge must not be what pins it to the machine that built it.
    const { dir, entry } = makeVendorCopy("relocatable");
    const localB = path.join(dir, "b.mjs");
    writeFileSync(localB, `export { shared } from "vendor-lib";\n`);
    const portable = { transitivePackages: "bundle", preservePaths: false, vendor: true, watch: false } as const;
    const cacheDir = path.join(dir, ".precooked");

    await using handle = definePrecookedBundles(
      [
        { name: "vend", entries: { "vendor-lib": entry }, ...portable },
        { name: "bb", entries: { "pkg-b": localB }, ...portable },
      ],
      { projectRoot: dir, cacheDir },
    );

    const built = await handle.resolve("bb");
    const code = readCode(built);
    expect(code).toMatch(/from"\.\.\/\.\.\/vend\/node\/entry\./);
    expect(code).not.toMatch(/["'`]\/[A-Za-z0-9_./@-]{10,}["'`]/);

    // The real claim: move the whole directory somewhere the build never knew about, and import the
    // proxy from there. Anything absolute inside would still reach back to the original.
    const moved = path.join(mkdtempSync(path.join(tmpdir(), "precooked-moved-")), "elsewhere");
    tempDirs.push(path.dirname(moved));
    cpSync(cacheDir, moved, { recursive: true });
    const proxy = cacheFiles(moved).find((f) => f.includes("/vend/") && f.includes("/entry."));
    expect(proxy).toBeDefined();
    const mod = (await import(pathToFileURL(path.join(moved, proxy as string)).href)) as { shared: { marker: string } };
    expect(mod.shared.marker).toBe("relocatable");
  });

  test("watch: a dependency's rebuild keeps its artifact path, and reloads the dependent without rebuilding it", async () => {
    const { dir, entry } = makeVendorCopy("v1");
    const localB = path.join(dir, "b.mjs");
    writeFileSync(localB, `export { shared } from "vendor-lib";\n`);

    await using handle = definePrecookedBundles(
      [
        // Under node_modules, so `watch` has to be explicit — the path heuristic says vendor.
        { name: "vendor", entries: { "vendor-lib": entry }, cache: false, watch: true },
        { name: "b", entries: { "pkg-b": localB }, cache: false, watch: false },
      ],
      { projectRoot: dir, cacheDir: path.join(dir, ".precooked") },
    );

    const vendorFirst = await handle.resolve("vendor");
    const bFirst = await handle.resolve("b");

    const dependentNotified: string[] = [];
    handle._subscribe("b", (built) => dependentNotified.push(built.file));
    const vendorRebuilt = new Promise<void>((resolve) => {
      handle._subscribe("vendor", (built) => {
        if (readCode(built).includes("v2")) {
          resolve();
        }
      });
    });

    await new Promise((r) => setTimeout(r, 100)); // let the watcher attach before mutating
    writeFileSync(entry, `export const shared = { marker: "v2" };\n`);
    await Promise.race([
      vendorRebuilt,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("watcher did not fire within 4s")), 4000)),
    ]);

    // The invariant the whole design rests on: a rebuild does NOT move the artifact, because the
    // fingerprint is over configuration and source content is tracked separately. If it moved, every
    // dependent's baked import would be stale.
    const vendorAfter = await handle.resolve("vendor");
    expect(vendorAfter.file).toBe(vendorFirst.file);
    expect(readCode(vendorAfter)).toContain("v2");

    // So `b` is told to reload and nothing more — same BuiltBundle, never rebuilt.
    expect(dependentNotified).toEqual([bFirst.file]);
    expect(await handle.resolve("b")).toBe(bFirst);
  });

  test("invalidate(): a served dependency's rebuild reloads the dependent without rebuilding it", async () => {
    const { dir, entry } = makeVendorCopy("v1");
    const localB = path.join(dir, "b.mjs");
    writeFileSync(localB, `export { shared } from "vendor-lib";\n`);
    await using handle = definePrecookedBundles(
      [
        { name: "vendor", entries: { "vendor-lib": entry }, cache: false, watch: false },
        { name: "b", entries: { "pkg-b": localB }, cache: false, watch: false },
      ],
      { projectRoot: dir, cacheDir: path.join(dir, ".precooked") },
    );
    await handle.resolve("vendor");
    const bFirst = await handle.resolve("b");
    const dependentNotified: string[] = [];
    handle._subscribe("b", (built) => dependentNotified.push(built.file));
    const vendorRebuilt = new Promise<string>((resolve) =>
      handle._subscribe("vendor", (built) => resolve(readCode(built))),
    );

    writeFileSync(entry, `export const shared = { marker: "v2" };\n`);
    handle.invalidate("vendor");

    expect({ vendor: (await vendorRebuilt).includes("v2"), dependentNotified }).toEqual({
      vendor: true,
      dependentNotified: [bFirst.file],
    });
    expect(await handle.resolve("b")).toBe(bFirst);
  });

  test("watch: an auto-wired edge reloads its dependent too, the same as a declared one", async () => {
    // A dependent whose workers hold a stale copy of a rebuilt dependency is the failure this
    // prevents. The edge is discovered while building `b`, so `b` has to be resolved first.
    const { dir, entry } = makeVendorCopy("v1");
    const localB = path.join(dir, "b.mjs");
    writeFileSync(localB, `export { shared } from "vendor-lib";\n`);

    await using handle = definePrecookedBundles(
      [
        { name: "vendor", entries: { "vendor-lib": entry }, cache: false, watch: true },
        { name: "b", entries: { "pkg-b": localB }, cache: false, watch: false },
      ],
      { projectRoot: dir, cacheDir: path.join(dir, ".precooked") },
    );

    // `b` first: the auto edge is only discovered while building it.
    const bFirst = await handle.resolve("b");
    await handle.resolve("vendor");

    const dependentNotified: string[] = [];
    handle._subscribe("b", (built) => dependentNotified.push(built.file));
    const vendorRebuilt = new Promise<void>((resolve) => {
      handle._subscribe("vendor", (built) => {
        if (readCode(built).includes("v2")) {
          resolve();
        }
      });
    });

    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(entry, `export const shared = { marker: "v2" };\n`);
    await Promise.race([
      vendorRebuilt,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("watcher did not fire within 4s")), 4000)),
    ]);

    expect(dependentNotified).toEqual([bFirst.file]);
    expect(await handle.resolve("b")).toBe(bFirst);
  });
});
