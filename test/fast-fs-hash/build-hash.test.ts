import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vite-plus/test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

it("build-hash.json holds every vendored source the addon is built from", () => {
  const hashed = Object.keys(JSON.parse(readFileSync(join(ROOT, "build-hash.json"), "utf8")).source.deps);
  const cmake = readFileSync(join(ROOT, "CMakeLists.txt"), "utf8").replaceAll("${LIBDEFLATE_DIR}", "/deps/libdeflate");
  const built = Array.from(cmake.matchAll(/\/deps\/([^"]+\.c)"/g), (match) => match[1]!);
  const libdeflate = readdirSync(join(ROOT, "deps/libdeflate"), { recursive: true, encoding: "utf8" })
    .filter((name) => /\.[ch]$/.test(name))
    .map((name) => `libdeflate/${name.replaceAll("\\", "/")}`);

  expect(built).toContain("libdeflate/lib/arm/cpu_features.c");
  expect(hashed).toEqual(expect.arrayContaining([...built, ...libdeflate]));
});
