/**
 * Runs vite-plugin-precooked's benchmarks and updates the results in its README.
 *
 * Usage:
 *   node scripts/precooked/update-benchmarks.js          run benchmarks + update README
 *   node scripts/precooked/update-benchmarks.js --skip   update README from the last run
 *
 * Scoped to this package's vitest project: unscoped, `vitest bench` also runs
 * fast-fs-hash's 23 benchmark files, under both projects.
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { benchJsonPath, ROOT_DIR as rootDir } from "../lib/utils.js";

const PKG = "vite-plugin-precooked";
const BENCH_JSON = benchJsonPath(PKG);
const README = resolve(rootDir, `packages/${PKG}/README.md`);

const BENCHMARKS_START = "<!-- BENCHMARKS:START -->";
const BENCHMARKS_END = "<!-- BENCHMARKS:END -->";

/** Format a number with thousands separator (1 234) and fixed decimals. */
function fmt(n, decimals = 0) {
  if (n == null || Number.isNaN(n)) {
    return "—";
  }
  const fixed = n.toFixed(decimals);
  const [int, frac] = fixed.split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return frac ? `${grouped}.${frac}` : grouped;
}

/** Build a markdown table from header + rows (array of arrays). */
function markdownTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const hdr = `|${headers.map((h, i) => ` ${h.padEnd(widths[i])} `).join("|")}|`;
  const sep = `|${widths.map((w) => ` ${"-".repeat(w)} `).join("|")}|`;
  const body = rows.map((r) => `|${r.map((c, i) => ` ${c.padEnd(widths[i])} `).join("|")}|`).join("\n");
  return `${hdr}\n${sep}\n${body}`;
}

/** Run vitest bench or reuse last output if --skip is passed. */
function runBenchmarks() {
  if (process.argv.includes("--skip")) {
    if (!existsSync(BENCH_JSON)) {
      console.error(`No previous benchmark output found at ${BENCH_JSON}`);
      console.error("Run without --skip first.");
      process.exit(1);
    }
    console.log("Reusing previous benchmark output.");
  } else {
    console.log("Building package …");
    execSync(`npm run build:ts ${PKG}`, { cwd: rootDir, stdio: "inherit" });
    console.log("Running benchmarks …");
    execSync(`npx vitest bench --project ${PKG} --outputJson=${BENCH_JSON}`, { cwd: rootDir, stdio: "inherit" });
  }
  return JSON.parse(readFileSync(BENCH_JSON, "utf8"));
}

/**
 * Pull the human-readable section heading out of a group's fullName.
 * Format: "test/.../foo.bench.ts > vitest run — date-fns, 20 isolated workers".
 * We want the part after the last ` > `.
 */
function groupHeading(fullName) {
  const idx = fullName.lastIndexOf(" > ");
  return (idx >= 0 ? fullName.slice(idx + 3) : fullName).trim();
}

/** Build a markdown section for one group of benchmarks. */
function buildGroupSection(heading, benchmarks) {
  const lines = [`### ${heading}`, ""];
  if (benchmarks.length === 0) {
    lines.push("_No benchmark data available._");
    return lines;
  }
  // Pick the baseline: the slowest mean (highest ms). Speedup column is
  // relative to it; the baseline row itself shows "baseline".
  const slowest = benchmarks.reduce((a, b) => (b.mean > a.mean ? b : a));
  const rows = benchmarks.map((b) => {
    const relative = b === slowest ? "baseline" : `**${fmt(slowest.mean / b.mean, 2)}× faster**`;
    return [b.name, fmt(b.mean), fmt(b.hz, 2), relative];
  });
  lines.push(markdownTable(["Scenario", "Mean (ms)", "Throughput (hz)", "Relative"], rows));
  return lines;
}

/** Replace content between BENCHMARKS:START and BENCHMARKS:END markers. */
function updateReadme(content) {
  const readme = readFileSync(README, "utf8");
  const startIdx = readme.indexOf(BENCHMARKS_START);
  const endIdx = readme.indexOf(BENCHMARKS_END);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    console.error(`Could not find ${BENCHMARKS_START} / ${BENCHMARKS_END} markers in ${README}`);
    process.exit(1);
  }
  const updated = `${readme.slice(0, startIdx + BENCHMARKS_START.length)}\n\n${content}\n\n${readme.slice(endIdx)}`;
  if (updated !== readme) {
    writeFileSync(README, updated, "utf8");
    console.log(`Updated ${README}`);
  } else {
    console.log(`No changes to ${README}`);
  }
}

const benchData = runBenchmarks();

const sections = [`Results from Node.js ${process.version}.`, ""];

for (const file of benchData.files ?? []) {
  for (const group of file.groups ?? []) {
    const benches = (group.benchmarks ?? []).filter((b) => b.mean != null);
    if (benches.length === 0) {
      continue;
    }
    sections.push(...buildGroupSection(groupHeading(group.fullName), benches), "");
  }
}

// The package README is the authored source now — nothing to propagate it to.
updateReadme(sections.join("\n").trimEnd());
