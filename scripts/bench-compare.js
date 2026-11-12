/**
 * Compare two vitest benchmark JSON reports (`files[].groups[].benchmarks[]`).
 *
 * Usage: node scripts/bench-compare.js <baseline.json> <current.json> [minPct]
 *
 * Deltas inside the combined relative-margin-of-error are treated as noise, so a
 * real regression isn't buried under run-to-run jitter.
 */

import { readFileSync } from "node:fs";

function collect(path) {
  const out = new Map();
  for (const file of JSON.parse(readFileSync(path, "utf8")).files ?? []) {
    for (const group of file.groups ?? []) {
      for (const b of group.benchmarks ?? []) {
        out.set(`${group.fullName} > ${b.name}`, b);
      }
    }
  }
  return out;
}

const [, , basePath, curPath, minPctArg] = process.argv;
if (!basePath || !curPath) {
  console.error("usage: node scripts/bench-compare.js <baseline.json> <current.json> [minPct]");
  process.exit(1);
}
const minPct = Number(minPctArg ?? 3);

const base = collect(basePath);
const cur = collect(curPath);

const rows = [];
for (const [name, c] of cur) {
  const b = base.get(name);
  if (!b?.hz || !c.hz) {
    continue;
  }
  rows.push({
    name: name.replace("test/fast-fs-hash/bench/", ""),
    pct: ((c.hz - b.hz) / b.hz) * 100,
    base: b.hz,
    cur: c.hz,
    noise: (b.rme ?? 0) + (c.rme ?? 0),
  });
}
rows.sort((a, b) => a.pct - b.pct);

const fmt = (r) =>
  `${r.pct >= 0 ? "+" : ""}${r.pct.toFixed(1)}%  ${Math.round(r.base).toLocaleString()} → ${Math.round(
    r.cur,
  ).toLocaleString()} ops/s  (noise ±${r.noise.toFixed(1)}%)  ${r.name}`;

const notable = rows.filter((r) => Math.abs(r.pct) >= minPct && Math.abs(r.pct) > r.noise);
const regressions = notable.filter((r) => r.pct < 0);
const wins = notable.filter((r) => r.pct > 0);

console.log(`compared ${rows.length} benchmarks (threshold ${minPct}%, noise-aware)\n`);
console.log(`REGRESSIONS (${regressions.length}):`);
for (const r of regressions) {
  console.log("  " + fmt(r));
}
console.log(`\nIMPROVEMENTS (${wins.length}):`);
for (const r of wins) {
  console.log("  " + fmt(r));
}
const mean = rows.reduce((a, r) => a + r.pct, 0) / (rows.length || 1);
console.log(`\nmean delta across all ${rows.length}: ${mean >= 0 ? "+" : ""}${mean.toFixed(2)}%`);
