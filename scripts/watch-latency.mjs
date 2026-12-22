/**
 * macOS: the watcher's delivery latency with debounceMs 0 per backend, against fs.watch (argument: runs). Files are
 * created at random spacing, so no backend's timer (poll's interval, libuv's FSEvents window) lines up with them;
 * bursts come from a child process, as a checkout's do, stamped before their last file: an upper bound.
 */

import { spawn } from "node:child_process";
import { watch as fsWatch, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { watch } from "../packages/fast-fs-hash/dist/index.mjs";

const RUNS = Number(process.argv[2] || 3);
const SINGLES = 60;
const BURSTS = 5;
const BURST_FILES = 300;

const now = () => Number(process.hrtime.bigint()) / 1e6; // the monotonic clock every process shares
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The median of the values measured, and how many never came (NaN): a missed event, or a burst left incomplete. */
const summary = (values) => {
  const sorted = values.filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)] ?? Number.NaN, lost: values.length - sorted.length };
};

/** The child's time just before its last file, its files written into `dir` named `prefix` 0..BURST_FILES-1. */
function childBurst(dir, prefix) {
  const code = `const fs = require("node:fs");
const base = require("node:path").join(${JSON.stringify(dir)}, ${JSON.stringify(prefix)});
for (let i = 0; i < ${BURST_FILES - 1}; ++i) fs.writeFileSync(base + i, "y");
const stamp = Number(process.hrtime.bigint()) / 1e6;
fs.writeFileSync(base + ${BURST_FILES - 1}, "y");
process.stdout.write(String(stamp));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve(code === 0 && out !== "" ? Number(out) : Number.NaN));
  });
}

async function measure(start) {
  const root = join(tmpdir(), "fast-fs-hash-latency.noindex");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "run-"));
  const seen = new Map(); // file name → first event time
  const { stop, backend } = await start(dir, (path) => {
    const name = basename(path);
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
  return { backend, single: summary(singles), burst: summary(bursts) };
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
  return { stop: () => w.close(), backend: w.backend };
};
const subjects = [
  ours("fsevents"),
  ours("kqueue"),
  ours("poll"),
  async (dir, on) => {
    const w = fsWatch(dir, { recursive: true }, (_type, name) => name && on(join(dir, name)));
    return { stop: () => w.close(), backend: "fs.watch" };
  },
];

for (let run = 1; run <= RUNS; ++run) {
  const row = [];
  for (const start of subjects) {
    const r = await measure(start);
    const lost =
      r.single.lost + r.burst.lost === 0 ? "" : ` (missed: ${r.single.lost} single, ${r.burst.lost} bursts incomplete)`;
    row.push(`${r.backend} single ${r.single.median.toFixed(1)} ms, burst ${r.burst.median.toFixed(1)} ms${lost}`);
  }
  console.log(`run ${run}: ${row.join(" | ")}`);
}
