/**
 * Tests: the global setup's reaper of fixture roots (`tmpRoot`'s `<name>-<pid>` folders) left by test processes that
 * died before their cleanup.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { expect, it } from "vite-plus/test";

import setup, { reapDeadTmpRoots } from "../_reap-tmp";
import { KEPT, TMP_ROOTS, tmpRoot } from "./_tmp-root";

it("removes what no pid names once it is a day old, and a dead process's file, but not what all runs share", () => {
  const roots = tmpRoot("reaper-old");
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  try {
    for (const name of ["ffh-watch-aB3xYz/in", "ffh-new-aB3xYz", "shared"]) {
      mkdirSync(join(roots, name), { recursive: true });
    }
    for (const name of ["stray", `input-${deadPid}`]) {
      writeFileSync(join(roots, name), "");
    }
    const old = Date.now() / 1000 - 25 * 60 * 60;
    for (const name of ["ffh-watch-aB3xYz", "stray", "shared"]) {
      utimesSync(join(roots, name), old, old);
    }
    reapDeadTmpRoots(roots);
    expect(readdirSync(roots).sort()).toEqual(["ffh-new-aB3xYz", "shared"]);
  } finally {
    rmSync(roots, { recursive: true, force: true });
  }
});

it("removes a dead process's fixture root, an unreadable folder in it too, and keeps a live process's and a folder no pid names", () => {
  const roots = tmpRoot("reaper");
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  const dead = join(roots, `watch-${deadPid}`);
  const live = join(roots, `watch-${process.pid}`);
  const notARoot = join(roots, "probes"); // no pid: a folder made by hand
  for (const dir of [join(dead, "locked"), live, notARoot]) {
    mkdirSync(dir, { recursive: true });
  }
  chmodSync(join(dead, "locked"), 0o000); // as a watcher test killed before its restore leaves it
  if (process.platform === "darwin") {
    mkdirSync(join(dead, "listed/in"), { recursive: true });
    spawnSync("/bin/chmod", ["+a", "everyone deny list,search,readattr", join(dead, "listed")]);
  }
  try {
    reapDeadTmpRoots(roots);
    expect([dead, live, notARoot].map((d) => existsSync(d))).toEqual([false, true, true]);
  } finally {
    if (existsSync(dead)) {
      chmodSync(join(dead, "locked"), 0o755);
    }
    rmSync(roots, { recursive: true, force: true });
  }
});

it("reaps the fixture roots' folder from the global setup", () => {
  const dead = join(TMP_ROOTS, `reaper-setup-${spawnSync(process.execPath, ["-e", ""]).pid}`);
  mkdirSync(dead, { recursive: true });
  try {
    setup();
    expect(existsSync(dead)).toBe(false);
  } finally {
    rmSync(dead, { recursive: true, force: true });
  }
});

it("reaps from the global setup the kept fixtures no test file began with for two hours", () => {
  const old = join(KEPT, `reaper.old.${process.pid}`);
  const recent = join(KEPT, `reaper.new.${process.pid}`);
  try {
    [old, recent].forEach((set) => mkdirSync(join(set, "fixture"), { recursive: true }));
    const time = Date.now() / 1000 - 2.1 * 60 * 60;
    utimesSync(old, time, time);
    setup();
    expect([old, recent].map((set) => existsSync(set))).toEqual([false, true]);
  } finally {
    [old, recent].forEach((set) => rmSync(set, { recursive: true, force: true }));
  }
});

it("gives a test and its child processes a temp folder Spotlight skips", () => {
  const child = spawnSync(process.execPath, ["-p", "os.tmpdir()"], { encoding: "utf8" }).stdout.trim();
  const skipped = /^ffh(-\d+)?\.noindex$/;
  expect([tmpdir(), child].map((dir) => basename(dir))).toEqual([
    expect.stringMatching(skipped),
    expect.stringMatching(skipped),
  ]);
});

it("reaps nothing, and throws nothing, before any run has made a fixture root", () => {
  expect(reapDeadTmpRoots(join(tmpRoot("reaper"), "absent"))).toBeUndefined();
});
