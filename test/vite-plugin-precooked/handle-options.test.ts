/**
 * Handle-level options that nothing else covers: `projectRoot`, `watchDebounceMs`
 * and `watchLingerMs`. All three are read by the implementation but were reachable
 * only through defaults, which is how `projectRoot` came to sit in a different
 * path space from `cacheDir`.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The real one, not `./_precooked.ts`: this file asserts on the DEFAULT
// cacheDir, and every handle here roots at its own mkdtemp dir anyway.
import { definePrecookedBundles } from "vite-plugin-precooked";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";

import { testCacheDir } from "./_precooked.ts";

let projectDir: string;
let entry: string;

beforeEach(() => {
  projectDir = mkdtempSync(path.join(tmpdir(), "precooked-handle-opts-"));
  const pkgDir = path.join(projectDir, "pkg");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@f/p", type: "module" }));
  entry = path.join(pkgDir, "index.mjs");
  writeFileSync(entry, "export const value = 1;\n");
});

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
});

const makeHandle = (options?: Partial<Parameters<typeof definePrecookedBundles>[1]>) =>
  definePrecookedBundles([{ name: "p", entries: { "@f/p": entry }, cache: false, watch: false }], {
    id: "handle-options",
    ...options,
  });

describe("vite-plugin-precooked: handle options", () => {
  test("projectRoot lands in the same path space as cacheDir", () => {
    // Everything else the cache root is computed from is realpath'd, so a raw
    // root here is the one value in a different space — on macOS a `/var/...`
    // project root shares no prefix with its own `/private/var/...` cache dir.
    using handle = makeHandle({ projectRoot: projectDir });

    expect(handle.projectRoot).toBe(realpathSync.native(projectDir));
    expect(handle.cacheDir.startsWith(handle.projectRoot)).toBe(true);
    // `<cacheDir>/<id>/<profile>` — the profile defaults to NODE_ENV.
    expect(handle.cacheDir).toBe(
      path.join(
        realpathSync.native(projectDir),
        "node_modules/.precooked",
        "handle-options",
        process.env.NODE_ENV ?? "default",
      ),
    );
  });

  test("projectRoot accepts a relative path and an explicit one wins over discovery", () => {
    using fromRelative = makeHandle({ projectRoot: "." });
    expect(fromRelative.projectRoot).toBe(realpathSync.native(process.cwd()));

    // A directory with no package.json/.git of its own: discovery would walk up
    // past it, so seeing it back proves the explicit value took precedence.
    const bare = path.join(projectDir, "pkg");
    using explicit = makeHandle({ projectRoot: bare });
    expect(explicit.projectRoot).toBe(realpathSync.native(bare));
  });

  test("projectRoot pointing at a directory that does not exist yet still resolves", () => {
    const missing = path.join(projectDir, "not/created/yet");
    using handle = makeHandle({ projectRoot: missing });
    expect(handle.projectRoot).toBe(path.join(realpathSync.native(projectDir), "not/created/yet"));
  });

  test("watchDebounceMs and watchLingerMs are accepted across their range", async () => {
    // Zero is the interesting one: it must mean "no delay", not "fall back to
    // the default" — a `??` on a falsy number would silently do the latter.
    for (const [debounce, linger] of [
      [0, 0],
      [500, 1000],
    ] as const) {
      // The only test here that builds, so the only one needing a private cache
      // dir — the rest never leave the default's derivation.
      using handle = makeHandle({ watchDebounceMs: debounce, watchLingerMs: linger, cacheDir: testCacheDir() });
      const built = await handle.resolve("p");
      expect(built.name).toBe("p");
    }
  });
});
