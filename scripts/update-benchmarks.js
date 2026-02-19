/**
 * Runs benchmarks and updates results in README.md.
 *
 * Usage:
 *   node scripts/update-benchmarks.js          — run benchmarks + update README
 *   node scripts/update-benchmarks.js --skip   — update README from last run
 *
 * After updating README.md the script runs build-readme.js to propagate
 * the changes to the package README.
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const BENCH_JSON = resolve(rootDir, "test", "tmp", "bench-output.json");
const README = resolve(rootDir, "README.md");

const BENCHMARKS_START = "<!-- BENCHMARKS:START -->";
const BENCHMARKS_END = "<!-- BENCHMARKS:END -->";

// ── Formatting helpers ───────────────────────────────────────────────────────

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

// ── Benchmark execution ──────────────────────────────────────────────────────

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
    execSync("npm run build", { cwd: rootDir, stdio: "inherit" });
    console.log("Running benchmarks …");
    execSync(`npx vitest bench --outputJson ${BENCH_JSON}`, { cwd: rootDir, stdio: "inherit" });
  }
  return JSON.parse(readFileSync(BENCH_JSON, "utf8"));
}

// ── Result extraction ────────────────────────────────────────────────────────

/** Find a benchmark result by name substring. */
function findBench(data, nameSubstring) {
  for (const file of data.files) {
    for (const group of file.groups) {
      for (const b of group.benchmarks) {
        if (b.name.includes(nameSubstring) && b.mean != null) {
          return b;
        }
      }
    }
  }
  return null;
}

// ── Section builders ─────────────────────────────────────────────────────────

/** Build the large-package worker-import comparison section. */
function buildWorkerImportSection(fused, raw) {
  const lines = ["### Large package (2 000 modules) — 20 isolated test files", ""];
  if (!fused || !raw) {
    lines.push("_No benchmark data available._");
    return lines;
  }
  const speedup = raw.mean / fused.mean;
  const pctReduction = ((1 - fused.mean / raw.mean) * 100).toFixed(0);
  lines.push(
    markdownTable(
      ["Scenario", "Mean (ms)", "Throughput (hz)", "Relative"],
      [
        [`**Fused** (single .mjs)`, fmt(fused.mean), fmt(fused.hz, 2), `**${fmt(speedup, 2)}× faster**`],
        ["Raw source (multi-file)", fmt(raw.mean), fmt(raw.hz, 2), "baseline"],
      ]
    )
  );
  lines.push("", `**${fmt(speedup, 1)}×** speedup — **~${pctReduction} %** cold-start time reduction per test file.`);
  return lines;
}

/** Build the cache-hit section. */
function buildCacheHitSection(cacheHit) {
  const lines = ["### Large package (2 000 modules) — plugin cache hit", ""];
  if (!cacheHit) {
    lines.push("_No benchmark data available._");
    return lines;
  }
  lines.push(
    markdownTable(
      ["Scenario", "Mean (ms)", "Throughput (hz)"],
      [["resolveImport (hot cache)", fmt(cacheHit.mean, 1), fmt(cacheHit.hz, 2)]]
    )
  );
  return lines;
}

/** Build the small-package worker-import comparison section. */
function buildSmallPackageSection(fused, raw) {
  const lines = ["### Small package (5 modules) — isolated worker import", ""];
  if (!fused || !raw) {
    lines.push("_No benchmark data available._");
    return lines;
  }
  const speedup = raw.mean / fused.mean;
  const pctReduction = ((1 - fused.mean / raw.mean) * 100).toFixed(0);
  lines.push(
    markdownTable(
      ["Scenario", "Mean (ms)", "Throughput (hz)", "Relative"],
      [
        ["Fused (single file)", fmt(fused.mean, 1), fmt(fused.hz, 1), `**${fmt(speedup, 2)}×**`],
        ["Raw source (multi-file)", fmt(raw.mean, 1), fmt(raw.hz, 1), "baseline"],
      ]
    )
  );
  lines.push("", `**${fmt(speedup, 1)}×** speedup — **~${pctReduction} %** cold-start time reduction.`);
  return lines;
}

// ── README update ────────────────────────────────────────────────────────────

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

// ── Main ─────────────────────────────────────────────────────────────────────

const benchData = runBenchmarks();

const chunkyFused = findBench(benchData, "fused (isolated workers)");
const chunkyRaw = findBench(benchData, "raw source (isolated workers)");
const cacheHit = findBench(benchData, "resolveImport (hot cache)");
const simpleFused = findBench(benchData, "fused (single file)");
const simpleRaw = findBench(benchData, "raw source (multi-file)");

const sections = [
  `Results from Node.js ${process.version}, Vitest ${benchData.version ?? "4.x"}:`,
  "",
  ...buildWorkerImportSection(chunkyFused, chunkyRaw),
  "",
  ...buildCacheHitSection(cacheHit),
  "",
  ...buildSmallPackageSection(simpleFused, simpleRaw),
];

updateReadme(sections.join("\n"));

// Propagate to package README.
execSync("node scripts/build-readme.js", { cwd: rootDir, stdio: "inherit" });
