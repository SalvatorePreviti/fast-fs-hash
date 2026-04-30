/**
 * Stack-trace correctness against the real precooked vitest pipeline.
 *
 * This file is run by a CHILD vitest spawned from
 * `../integration.test.ts` — NOT by the root suite.
 *
 * The plugin emits each merged bundle as a real `.mjs` file in the
 * cache dir under `node_modules/.vite/precooked/` with a sibling
 * `<bundle>.<fp>.mjs.map`. Vitest externalizes those paths (workers
 * `import()` them natively, skipping vite's SSR transform pipeline).
 *
 * Because the bundle file isn't in vite's module graph, V8's raw
 * `error.stack` does NOT get remapped (vite's `Error.prepareStackTrace`
 * interceptor only knows about modules it loaded). Instead, vitest's
 * reporter remaps frames via `parseErrorStacktrace` with a
 * `getSourceMap` that falls back to reading the file from disk and
 * extracting its sibling `.map` (see `extractSourcemapFromFile` in
 * vite). That's the user-visible path: when a test fails, the failure
 * report shows original source coords. We verify by invoking the same
 * helper here.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { explode } from "@precooked-fixtures/throwing-pkg";
import type { ExplodeOptions } from "@precooked-fixtures/ts-throwing-pkg";
import { tsExplode } from "@precooked-fixtures/ts-throwing-pkg";
import { parseErrorStacktrace } from "@vitest/utils/source-map";
import { describe, expect, test } from "vitest";

const SOURCEMAP_URL_RE = /\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/m;
const DATA_URI_RE = /^data:application\/json[^,]+base64,(.+)$/;

/**
 * Mirrors vitest's reporter-side `getSourceMap` (cli-api ~line 12619):
 * for a stack frame whose `file` isn't in vite's module graph but
 * exists on disk, scan the file for a `//# sourceMappingURL=` comment
 * and return the referenced map (data-URI inline OR sibling .map file).
 *
 * In our architecture every precooked bundle is a real file with a
 * sibling `<file>.map`, so this path is what gets exercised.
 */
const getSourceMap = (file: string): unknown => {
  if (!existsSync(file)) {
    return undefined;
  }
  const code = readFileSync(file, "utf8");
  const match = SOURCEMAP_URL_RE.exec(code);
  if (!match) {
    return undefined;
  }
  const url = match[1] as string;
  const data = DATA_URI_RE.exec(url);
  if (data) {
    return JSON.parse(Buffer.from(data[1] as string, "base64").toString("utf8"));
  }
  const mapPath = path.resolve(path.dirname(file), url);
  if (!existsSync(mapPath)) {
    return undefined;
  }
  return JSON.parse(readFileSync(mapPath, "utf8"));
};

describe("vite-plugin-precooked: stack traces map back to original source", () => {
  test("a throw inside a precooked package remaps to the original on-disk file via vitest's reporter", () => {
    let caught: Error | undefined;
    try {
      explode();
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("boom from throwing-pkg");

    const frames = parseErrorStacktrace(caught as Error, { getSourceMap });
    const explodeFrame = frames.find((f) => f.method === "explode");
    expect(explodeFrame).toBeDefined();
    // The `explode` frame must point at the ORIGINAL on-disk file
    // (not the bundled .mjs) — the throw lives on line 6 of index.mjs.
    expect(explodeFrame?.file).toMatch(/throwing-pkg[\\/]index\.mjs$/);
    expect(explodeFrame?.line).toBe(6);
  });

  test("a TypeScript source file with type-only declarations still maps the throw to the correct line", () => {
    // The TS fixture exports `interface ExplodeOptions` + `type
    // ExplodeResult` BEFORE the throwing function. Type-only
    // declarations are stripped at build time; the source map must
    // compensate so the post-build line numbers don't drift away from
    // the original `index.ts:15` (where `throw new Error(...)` lives).
    const opts: ExplodeOptions = { message: "boom from ts-throwing-pkg", code: 42 };
    let caught: Error | undefined;
    try {
      tsExplode(opts);
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.message).toBe("boom from ts-throwing-pkg");

    const frames = parseErrorStacktrace(caught as Error, { getSourceMap });
    const tsFrame = frames.find((f) => f.method === "tsExplode");
    expect(tsFrame).toBeDefined();
    expect(tsFrame?.file).toMatch(/ts-throwing-pkg[\\/]index\.ts$/);
    expect(tsFrame?.line).toBe(15);
  });
});
