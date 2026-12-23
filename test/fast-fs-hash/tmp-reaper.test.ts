/**
 * Tests: the global setup's reaper of fixture roots (`tmpRoot`'s `<name>-<pid>` folders) left by test processes that
 * died before their cleanup.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { expect, it } from "vite-plus/test";

import setup, { reapDeadTmpRoots, reapUnused } from "../_reap-tmp";
import { KeptFixtures, madeIn } from "./_kept";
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

it("reaps from a set in use the fixtures no row took for two hours, and what git said in them", () => {
  const file = join(tmpRoot("reaper-row"), "a.test.ts");
  const store = join(TMP_ROOTS, `reaper.${process.pid}`);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");
    const run = new KeptFixtures(file, store);
    const [, used] = ["unused", "used"].map((name) => {
      const made = run.take(name, false, () => {
        mkdirSync(join(madeIn(""), "closed"), { mode: 0o000 });
        return madeIn("");
      });
      run.answers(made)!.set("q", { code: 0, out: Buffer.from(""), said: "" });
      run.check();
      return made;
    });
    const set = dirname(used!);
    const time = Date.now() / 1000 - 2.1 * 60 * 60;
    readdirSync(set)
      .filter((name) => /\.(json|kept)$/.test(name))
      .forEach((name) => utimesSync(join(set, name), time, time));
    new KeptFixtures(file, store).take("used", false, () => "built again");
    reapUnused(set);
    const own = basename(used!);
    const record = expect.stringMatching(/^[0-9a-f]{20}\.json$/);
    expect(readdirSync(set).sort((a, b) => a.length - b.length)).toEqual([
      own,
      `${own}.kept`,
      `${own}.answers`,
      record,
    ]);
    expect(new KeptFixtures(file, store).take("used", false, () => "built again")).toBe(used);
  } finally {
    reapDeadTmpRoots(store, -1);
    [dirname(file), store].forEach((dir) => rmSync(dir, { recursive: true, force: true }));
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

it("throws nothing at a file among the sets, or at a set another run removed", () => {
  const root = tmpRoot("reaper-sets");
  const file = join(root, "counts");
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(file, "");
    reapUnused(file);
    reapUnused(join(root, "gone"));
    expect(readdirSync(root)).toEqual(["counts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("reaps nothing, and throws nothing, before any run has made a fixture root", () => {
  expect(reapDeadTmpRoots(join(tmpRoot("reaper"), "absent"))).toBeUndefined();
});
