/** Tests: the folders all runs share (_shared-tree.ts): used while whole, and one left in part passed over. */

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { afterAll, expect, it } from "vite-plus/test";

import { shared } from "./_shared-tree";

const NAME = `shared-tree-test-${process.pid}`;
const used: string[] = [];

afterAll(() => {
  for (const dir of used) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("makes a folder once, and another where a file deep in it is gone, leaving the first to its readers", () => {
  let makes = 0;
  const get = () => {
    const dir = shared(NAME, 4, (made) => {
      ++makes;
      for (const name of ["a", "b"]) {
        mkdirSync(join(made, name));
        writeFileSync(join(made, name, "f.txt"), name);
      }
    });
    used.push(dir);
    return dir;
  };
  const first = get();
  expect([get(), makes]).toEqual([first, 1]);

  rmSync(join(first, "b", "f.txt"));
  const next = get();
  expect([basename(next), makes]).toEqual([`${NAME}.1`, 2]);
  expect(readdirSync(next, { recursive: true }).sort()).toEqual(["a", join("a", "f.txt"), "b", join("b", "f.txt")]);
  expect([get(), makes, existsSync(first)]).toEqual([next, 2, true]);
});
