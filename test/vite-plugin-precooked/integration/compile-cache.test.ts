import { getCompileCacheDir } from "node:module";

import { expect, test } from "vite-plus/test";

test("a worker compiles with node's compile cache on", () => {
  expect(getCompileCacheDir()).toEqual(expect.any(String));
});
