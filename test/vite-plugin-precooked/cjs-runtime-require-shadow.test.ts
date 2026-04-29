import path from "node:path";
import { definePrecookedBundles } from "vite-plugin-precooked";
import { describe, expect, test } from "vitest";

const fixtureEntry = path.resolve(import.meta.dirname, "fixtures/cjs-require-resolve-pkg/index.cjs");

describe("vite-plugin-precooked: surgical require shadow for CJS source", () => {
  test("a CJS file using `require.resolve` does NOT lose rolldown static inlining for its `require('./literal')` calls", async () => {
    // Regression for the over-shadowing bug:
    //
    // An earlier intrinsics fix shadowed `require` (via `var require = ...`)
    // for any CJS file that contained `require.resolve` or `require.cache`.
    // The shadow swallowed plain `require("./sibling.cjs")` calls too,
    // routing them through Node's runtime CJS loader instead of letting
    // rolldown inline them as `require_X()` thunks. Inside jsdom, this
    // caused two problems:
    //   1. Transitive npm deps (`whatwg-mimetype`, etc.) resolved against
    //      the bundle file's path — finding the wrong nested copy.
    //   2. Files like `Attr-impl.js` got loaded via Node's real CJS
    //      cache in a different order than the bundle expected, hitting
    //      a circular `class extends undefined` failure.
    //
    // The fix: rewrite ONLY runtime forms (`require.resolve`,
    // `require.cache`) via a per-file `__precook_require` declared with a
    // distinct name, so plain `require(...)` is left untouched and
    // rolldown's CJS-to-ESM static inlining still fires.
    await using handle = definePrecookedBundles([
      {
        name: "shadow",
        entries: { "@precooked-fixtures/cjs-require-resolve-pkg": fixtureEntry },
        cache: false,
      },
    ]);
    const built = await handle.resolve("shadow");
    const code = built.mergedCode;

    // Static inlining: rolldown emits a `require_sibling` thunk and a
    // `require_sibling()` call site. If the broad shadow were back, neither
    // would appear — the call would be `require("./sibling.cjs")` going
    // through Node at runtime instead.
    // The minifier may merge adjacent `var` declarations, so we look
    // for the assignment shape rather than a literal `var require_…`.
    expect(code).toMatch(/require_sibling = .*?__commonJSMin/);
    expect(code).toContain("require_sibling()");

    // The runtime form `require.resolve(...)` IS rewritten to anchor at
    // the source file URL via the per-file local.
    expect(code).toContain("__precook_require.resolve(");

    // The per-file local must NOT be named `require` (that name is
    // reserved for static-inlinable bare `require(...)` calls).
    expect(code).not.toMatch(/^\s*var require = __precook_meta/m);
  });
});
