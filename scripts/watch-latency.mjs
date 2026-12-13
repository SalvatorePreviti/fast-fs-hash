/**
 * The watcher's delivery latency with debounceMs 0 per backend, against fs.watch:
 * `node scripts/watch-latency.mjs [runs]`.
 * Single writes are spaced at random, so no backend's timer (poll's interval, libuv's FSEvents window) lines up with
 * them; bursts of new files come from a child process, as a checkout's do, timed from its last write to the last event.
 */

import { spawn } from "node:child_process";
import { watch as fsWatch, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { watch } from "../packages/fast-fs-hash/dist/index.mjs";

const RUNS = Number(process.argv[2] || 3);
const SINGLES = 60;
const BURSTS = 5;
const BURST_FILES = 300;

const now = () => performance.timeOrigin + performance.now(); // comparable across processes
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/** The child's time of its last write, its files written into `dir` named `prefix` 0..BURST_FILES-1. */
function childBurst(dir, prefix) {
  const code = `const fs = require("node:fs");
const base = require("node:path").join(${JSON.stringify(dir)}, ${JSON.stringify(prefix)});
for (let i = 0; i < ${BURST_FILES}; ++i) fs.writeFileSync(base + i, "y");
process.stdout.write(String(performance.timeOrigin + performance.now()));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.once("error", reject);
    child.once("exit", () => resolve(Number(out)));
  });
}

async function measure(start) {
  const dir = mkdtempSync(join(tmpdir(), "ffh-latency-"));
  const seen = new Map(); // file name → first event time
  const stop = await start(dir, (path) => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (!seen.has(name)) {
      seen.set(name, now());
    }
  });
  await sleep(300);
  const singles = [];
  for (let i = 0; i < SINGLES; ++i) {
    await sleep(60 + Math.random() * 100);
    const name = `s${i}`;
    const t0 = now();
    writeFileSync(join(dir, name), "x");
    while (!seen.has(name) && now() - t0 < 2000) {
      await sleep(0);
    }
    singles.push((seen.get(name) ?? Number.NaN) - t0);
  }
  const bursts = [];
  for (let b = 0; b < BURSTS; ++b) {
    const prefix = `b${b}-`;
    const lastWrite = await childBurst(dir, prefix);
    const names = Array.from({ length: BURST_FILES }, (_, i) => prefix + i);
    while (!names.every((n) => seen.has(n)) && now() - lastWrite < 3000) {
      await sleep(1);
    }
    bursts.push(Math.max(...names.map((n) => seen.get(n) ?? Number.NaN)) - lastWrite);
    await sleep(200);
  }
  await stop();
  rmSync(dir, { recursive: true, force: true });
  return { single: median(singles), burst: median(bursts) };
}

const ours = (backend) => async (dir, on) => {
  const w = watch({
    paths: dir,
    backend,
    debounceMs: 0,
    onChange: (batch) => {
      for (const e of batch.events) {
        on(e.path);
      }
    },
  });
  await w.flush();
  return () => w.close();
};
const subjects = {
  fsevents: ours("fsevents"),
  kqueue: ours("kqueue"),
  poll: ours("poll"),
  "fs.watch": async (dir, on) => {
    const w = fsWatch(dir, { recursive: true }, (_type, name) => name && on(join(dir, name)));
    return () => w.close();
  },
};

for (let run = 1; run <= RUNS; ++run) {
  const row = [];
  for (const [name, start] of Object.entries(subjects)) {
    const r = await measure(start);
    row.push(`${name} single ${r.single.toFixed(1)} ms, burst ${r.burst.toFixed(1)} ms`);
  }
  console.log(`run ${run}: ${row.join(" | ")}`);
}
