/**
 * A file changed within one timestamp tick of the cache's stat could change again inside that tick and keep its stat
 * (git's "racily clean" entry). Such an entry is re-verified by its content before its stat is trusted again: the
 * first open after a write reports `statsDirty` for files changed just before or during the session.
 */
import { readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

import { FileHashCache } from "fast-fs-hash";
import { expect, it } from "vite-plus/test";

import { setupCacheTestDir } from "./_fixture-utils";

const { FIXTURE_DIR, cachePath, fixtureFile } = setupCacheTestDir("racy-clean");

// The suite turns the rule off (vite.config.ts); this file is about it, with a 100 ms tick: wide enough that an open
// right after a write is inside it whatever the clock lag (Linux stamps ctime from a coarse clock). Read per open.
process.env.FAST_FS_HASH_RACY_TICK_MS = "100";
const TICK_MS = 100;

/** A file of the checkout's own: its timestamps are long past any tick of this run. */
const OLD = path.resolve(import.meta.dirname, "../fixtures/hash-fixture");

async function reopenStatus(cp: string, files: string[], rootPath: string): Promise<string> {
  {
    using s = await new FileHashCache({ cachePath: cp, files, rootPath }).open();
    await s.write();
  }
  using s = await new FileHashCache({ cachePath: cp, files, rootPath }).open();
  return s.status;
}

it("re-verifies a file changed just before the open, however long the session lasts before its write", async () => {
  const file = fixtureFile("slow-session.txt");
  const cp = cachePath("slow-session");
  {
    using s = await openJustAfterWriting(file, cp);
    await outlastTick(file); // a bound taken at the write alone would then trust it
    await s.write();
  }
  using s = await new FileHashCache({ cachePath: cp, files: [file], rootPath: FIXTURE_DIR }).open();
  expect(s.status).toBe("statsDirty");
});

it("trusts a file whose stat is older than any tick of the session", async () => {
  expect(await reopenStatus(cachePath("old"), [path.join(OLD, "a.txt")], OLD)).toBe("upToDate");
});

/** A session open on `file`, written less than one tick before the open ended: a busy machine can take longer. */
async function openJustAfterWriting(file: string, cp: string) {
  for (;;) {
    writeFileSync(file, "fresh");
    const s = await new FileHashCache({ cachePath: cp, files: [file], rootPath: FIXTURE_DIR }).open();
    if (Date.now() - statSync(file).ctimeMs < TICK_MS) {
      return s;
    }
    s[Symbol.dispose]();
  }
}

/** Until `file`'s ctime is more than one tick old. */
async function outlastTick(file: string): Promise<void> {
  while (Date.now() - statSync(file).ctimeMs <= TICK_MS + 10) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

it("keeps the entries a session resolved true after its write", async () => {
  const file = fixtureFile("resolved.txt");
  writeFileSync(file, "resolved");
  using s = await new FileHashCache({ cachePath: cachePath("resolved"), files: [file], rootPath: FIXTURE_DIR }).open();
  const entries = await s.resolve();
  await s.write();
  expect(entries.get(0)?.ctimeMs).toBeCloseTo(statSync(file).ctimeMs, 2); // ns to ms rounds two ways
});

it("trusts a file dated in the future once re-verified, not at every open", async () => {
  const file = fixtureFile("future.txt");
  writeFileSync(file, "future");
  const later = new Date(Date.now() + 3_600_000);
  utimesSync(file, later, later);
  const cp = cachePath("future");
  const statuses: string[] = [];
  for (let i = 0; i < 3; i++) {
    using s = await new FileHashCache({ cachePath: cp, files: [file], rootPath: FIXTURE_DIR }).open();
    statuses.push(s.status);
    await s.write();
    await outlastTick(file);
  }
  expect(statuses).toEqual(["missing", "statsDirty", "upToDate"]);
});

it("reads a file whose recorded stat window was edited as missing", async () => {
  const file = fixtureFile("window.txt");
  writeFileSync(file, "window");
  const cp = cachePath("window");
  {
    using s = await new FileHashCache({ cachePath: cp, files: [file], rootPath: FIXTURE_DIR }).open();
    await s.write();
  }
  const raw = readFileSync(cp);
  raw[raw.length - 24] ^= 0x01; // the trailer's statsSinceNs
  writeFileSync(cp, raw);
  using s = await new FileHashCache({ cachePath: cp, files: [file], rootPath: FIXTURE_DIR }).open();
  expect(s.status).toBe("missing");
});

it("by default trusts a file with sub-second times once it is a few ticks old", async () => {
  const file = fixtureFile("default-tick.txt");
  writeFileSync(file, "default");
  while (Date.now() - statSync(file).ctimeMs <= 40) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  delete process.env.FAST_FS_HASH_RACY_TICK_MS; // the default: 20 ms for sub-second times
  try {
    expect(await reopenStatus(cachePath("default-tick"), [file], FIXTURE_DIR)).toBe("upToDate");
  } finally {
    process.env.FAST_FS_HASH_RACY_TICK_MS = String(TICK_MS);
  }
});

it("reads a tick that is not plain digits as the default, never as off", async () => {
  const file = fixtureFile("blank-tick.txt");
  writeFileSync(file, "blank");
  process.env.FAST_FS_HASH_RACY_TICK_MS = " ";
  const cp = cachePath("blank-tick");
  try {
    {
      using s = await new FileHashCache({ cachePath: cp, files: [file], rootPath: FIXTURE_DIR }).open();
      const now = new Date();
      utimesSync(file, now, now); // inside the session: within the default tick whatever the delays around it
      await s.write();
    }
    using s = await new FileHashCache({ cachePath: cp, files: [file], rootPath: FIXTURE_DIR }).open();
    expect(s.status).toBe("statsDirty");
  } finally {
    process.env.FAST_FS_HASH_RACY_TICK_MS = String(TICK_MS);
  }
});
