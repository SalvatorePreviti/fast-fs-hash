/**
 * Run by a CHILD vitest on the `forks` pool — see `./vitest.config.ts`.
 *
 * A fork is a separate process, so everything the plugin publishes has to survive `child_process.fork`:
 * the environment it inherits at spawn, and files it reads afterwards. Nothing in-process can help.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { explode } from "@precooked-fixtures/throwing-pkg";
import { expect, test } from "vite-plus/test";

test("a forked child runs the precooked setup stub", () => {
  expect((globalThis as Record<string, unknown>).__forksSetupRan).toBe(true);
  // The artifact, not the fixture's own file: the stub's import is what the bundle serves.
  expect(() => explode()).toThrow("boom from throwing-pkg");
});

test("a forked child inherits the manifest and redirects node's own resolution to it", () => {
  // Exactly the handles this project configured — a process running several vitest instances at once
  // must not cross them.
  const manifests = JSON.parse(process.env.__PRECOOKED_MANIFEST ?? "[]") as string[];
  expect(manifests).toHaveLength(1);
  const manifest = manifests[0] as string;
  expect(existsSync(manifest)).toBe(true);

  // Nothing installs `@precooked-fixtures/throwing-pkg`, so plain node resolution throws here. That it
  // resolves at all is the hook; that it lands in the cache dir is the redirect.
  const resolved = createRequire(import.meta.url).resolve("@precooked-fixtures/throwing-pkg");
  expect(resolved).toContain(path.dirname(manifest) + path.sep);
});
