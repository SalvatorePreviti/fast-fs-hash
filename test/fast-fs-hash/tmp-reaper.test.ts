/**
 * Tests: the global setup's reaper of fixture roots (`tmpRoot`'s `<name>-<pid>` folders) left by test processes that
 * died before their cleanup.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vite-plus/test";

import { reapDeadTmpRoots } from "../_reap-tmp";
import { tmpRoot } from "./_tmp-root";

it("removes a dead process's fixture root, an unreadable folder in it too, and keeps a live process's", () => {
  const tree = join(tmpRoot(import.meta.dirname, "reaper"), "test");
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  const dead = join(tree, "suite", "tmp", `watch-${deadPid}`);
  const live = join(tree, "suite", "tmp", `watch-${process.pid}`);
  const deeper = join(tree, "suite", "area", "tmp", `cache-${deadPid}`);
  const cached = join(tree, "suite", "tmp", "cache", `bundle-${deadPid}`); // a suite's cache folder, one level in
  const notOurs = join(tree, "tmp", `probe-${deadPid}`); // the top-level tmp holds hand-made probes
  const notARoot = join(tree, "suite", "fixtures", `fixture-${deadPid}`); // in a folder that is no tmp
  for (const dir of [join(dead, "locked"), live, deeper, cached, notOurs, notARoot]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(tree, "suite", "a.test.ts"), "");
  chmodSync(join(dead, "locked"), 0o000); // as a watcher test killed before its restore leaves it
  try {
    reapDeadTmpRoots(tree);
    expect([dead, live, deeper, cached, notOurs, notARoot].map((d) => existsSync(d))).toEqual([
      false,
      true,
      false,
      false,
      true,
      true,
    ]);
  } finally {
    if (existsSync(dead)) {
      chmodSync(join(dead, "locked"), 0o755);
    }
    rmSync(tree, { recursive: true, force: true });
  }
});
