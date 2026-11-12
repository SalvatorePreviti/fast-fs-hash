/**
 * `vite-plugin-precooked/fast-fs-hash` re-exports the dependency so a consumer can use it without
 * declaring it. Reaching it any other way means relying on npm hoisting, which pnpm's strict layout
 * and Yarn PnP deliberately break.
 *
 * It has to be the SAME instance: fast-fs-hash is a native addon with process-global state (the
 * lease registry gating prune intervals), and a second copy would split it with nothing to say so.
 * Identity is the only assertion that catches that.
 */

import * as direct from "fast-fs-hash";
import * as reexported from "vite-plugin-precooked/fast-fs-hash";
import { expect, test } from "vite-plus/test";

test("the subpath re-export is the same module instance as fast-fs-hash itself", () => {
  expect(reexported.FileHashCache).toBe(direct.FileHashCache);
  expect(reexported.pruneFiles).toBe(direct.pruneFiles);
});

test("it re-exports the whole surface, so it cannot drift as fast-fs-hash grows", () => {
  // `export *` omits `default` by design; fast-fs-hash has none, so the surfaces must match exactly.
  expect(direct).not.toHaveProperty("default");
  expect(Object.keys(reexported).sort()).toEqual(Object.keys(direct).sort());
});
