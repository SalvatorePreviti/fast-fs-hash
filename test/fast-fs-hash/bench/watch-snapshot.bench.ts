/**
 * Benchmark: writeWatchSnapshot / getWatchEventsSince — native vs Node.js.
 *
 * Both sides do the same job: walk a tree, record path + stat metadata, and (for
 * the diff) compare against the previous walk. Node needs a `stat` syscall per
 * file on top of the directory read; the native scanner gets name, type, mtime,
 * inode and size straight from the directory enumeration.
 *
 * This is the tree walk the poll backend also runs on every interval, so it
 * guards that path against regressions too.
 */

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as native from "fast-fs-hash";
import { describe, test } from "vite-plus/test";

import { getBenchOptions } from "./_bench-options";

const ROOT = join(tmpdir(), `fast-fs-hash-watch-snapshot-bench-${process.pid}`);
const TREE = join(ROOT, "tree"); // ~5000 files across 20 subdirs
const SNAPSHOT = join(ROOT, "snapshot.bin");

function buildFixtures(): void {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  const body = Buffer.alloc(64, 0x61);
  for (let d = 0; d < 20; d++) {
    const sub = join(TREE, `dir-${d}`);
    mkdirSync(sub, { recursive: true });
    for (let i = 0; i < 250; i++) {
      writeFileSync(join(sub, `file-${i}.ts`), body);
    }
  }
}

/** Node baseline: the equivalent walk — readdir plus a stat per file. */
async function nodeSnapshot(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) {
      const p = join(e.parentPath, e.name);
      const st = await stat(p);
      out.set(p, `${st.size}:${st.mtimeMs}:${st.ino}`);
    }
  }
  return out;
}

function nodeSnapshotSync(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) {
      const p = join(e.parentPath, e.name);
      const st = statSync(p);
      out.set(p, `${st.size}:${st.mtimeMs}:${st.ino}`);
    }
  }
  return out;
}

/** Node baseline for the diff: re-walk and compare against the previous map. */
function nodeDiffSync(dir: string, previous: Map<string, string>): number {
  const now = nodeSnapshotSync(dir);
  let changes = 0;
  for (const [p, meta] of now) {
    if (previous.get(p) !== meta) {
      changes++;
    }
  }
  for (const p of previous.keys()) {
    if (!now.has(p)) {
      changes++;
    }
  }
  return changes;
}

describe("watch snapshots", async () => {
  buildFixtures();
  await native.writeWatchSnapshot(TREE, SNAPSHOT); // pre-warm the native pool + write the baseline
  const previous = nodeSnapshotSync(TREE);
  const opts = getBenchOptions();

  test("writeWatchSnapshot (~5000 files)", async ({ bench }) => {
    await bench.compare(
      bench("native", async () => void (await native.writeWatchSnapshot(TREE, SNAPSHOT))),
      bench("Node.js (sync, readdir + statSync)", () => void nodeSnapshotSync(TREE)),
      bench("Node.js (async, readdir + stat)", async () => void (await nodeSnapshot(TREE))),
      opts,
    );
  });

  test("getWatchEventsSince — unchanged tree (~5000 files)", async ({ bench }) => {
    await bench.compare(
      bench("native", async () => void (await native.getWatchEventsSince(TREE, SNAPSHOT))),
      bench("Node.js (sync, re-walk + diff)", () => void nodeDiffSync(TREE, previous)),
      opts,
    );
  });
});
