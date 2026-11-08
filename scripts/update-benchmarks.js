/**
 * Runs benchmarks and updates results in README.md.
 *
 * Usage:
 *   node scripts/update-benchmarks.js          — run benchmarks + update README
 *   node scripts/update-benchmarks.js --skip   — update README from last run
 *   node scripts/update-benchmarks.js --check  — verify only; writes nothing, exits 1 on drift
 *
 * `--check` never benchmarks: re-running would produce different numbers every
 * time, so it validates structure instead — that every marker pair is intact
 * (they are easy to delete while hand-editing docs) and that the per-package
 * README copies match. Table contents are compared only against the previous
 * run's output, when one exists.
 */

import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release } from "node:os";
import { resolve } from "node:path";
import {
  benchArgs,
  benchJsonPath,
  elapsed,
  logChanged,
  logError,
  logInfo,
  logOk,
  logTitle,
  ROOT_DIR,
  readBenchJson,
  readJson,
  runScript,
} from "./lib/utils.js";

const _prettierBin = resolve(ROOT_DIR, "node_modules/.bin/prettier");

function formatMarkdown(content, filePath) {
  try {
    return execFileSync(_prettierBin, ["--stdin-filepath", filePath, "--parser", "markdown"], {
      input: content,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      cwd: ROOT_DIR,
      shell: process.platform === "win32",
    });
  } catch {
    return content;
  }
}

const t0 = performance.now();

const BENCH_JSON = benchJsonPath("fast-fs-hash");
const README = resolve(ROOT_DIR, "packages/fast-fs-hash/README.md");
const RAW_DATA_DIR = resolve(ROOT_DIR, "test", "fast-fs-hash", "bench", "raw-data");
const LIST_JSON_PATH = resolve(RAW_DATA_DIR, "list.json");

const BENCH_ENV_START = "<!-- BENCH_ENV:START -->";
const BENCH_ENV_END = "<!-- BENCH_ENV:END -->";

const FHC_BENCHMARKS_START = "<!-- FHC_BENCHMARKS:START -->";
const FHC_BENCHMARKS_END = "<!-- FHC_BENCHMARKS:END -->";

const HASHFILE_BENCHMARKS_START = "<!-- HASHFILE_BENCHMARKS:START -->";
const HASHFILE_BENCHMARKS_END = "<!-- HASHFILE_BENCHMARKS:END -->";

const BENCHMARKS_START = "<!-- BENCHMARKS:START -->";
const BENCHMARKS_END = "<!-- BENCHMARKS:END -->";

const HASH_BUFFER_START = "<!-- HASH_BUFFER_BENCHMARKS:START -->";
const HASH_BUFFER_END = "<!-- HASH_BUFFER_BENCHMARKS:END -->";

const LZ4_BENCHMARKS_START = "<!-- LZ4_BENCHMARKS:START -->";
const LZ4_BENCHMARKS_END = "<!-- LZ4_BENCHMARKS:END -->";

const FILES_EQUAL_BENCHMARKS_START = "<!-- FILES_EQUAL_BENCHMARKS:START -->";
const FILES_EQUAL_BENCHMARKS_END = "<!-- FILES_EQUAL_BENCHMARKS:END -->";
const FIND_PROJECT_ROOT_BENCHMARKS_START = "<!-- FIND_PROJECT_ROOT_BENCHMARKS:START -->";
const FIND_PROJECT_ROOT_BENCHMARKS_END = "<!-- FIND_PROJECT_ROOT_BENCHMARKS:END -->";
const FIND_NEAREST_PROJECT_FILES_BENCHMARKS_START = "<!-- FIND_NEAREST_PROJECT_FILES_BENCHMARKS:START -->";
const FIND_NEAREST_PROJECT_FILES_BENCHMARKS_END = "<!-- FIND_NEAREST_PROJECT_FILES_BENCHMARKS:END -->";
const COUNT_FILES_BENCHMARKS_START = "<!-- COUNT_FILES_BENCHMARKS:START -->";
const COUNT_FILES_BENCHMARKS_END = "<!-- COUNT_FILES_BENCHMARKS:END -->";
const DIR_STATS_BENCHMARKS_START = "<!-- DIR_STATS_BENCHMARKS:START -->";
const DIR_STATS_BENCHMARKS_END = "<!-- DIR_STATS_BENCHMARKS:END -->";
const PRUNE_FILES_BENCHMARKS_START = "<!-- PRUNE_FILES_BENCHMARKS:START -->";
const PRUNE_FILES_BENCHMARKS_END = "<!-- PRUNE_FILES_BENCHMARKS:END -->";
const WATCH_SNAPSHOT_BENCHMARKS_START = "<!-- WATCH_SNAPSHOT_BENCHMARKS:START -->";
const WATCH_SNAPSHOT_BENCHMARKS_END = "<!-- WATCH_SNAPSHOT_BENCHMARKS:END -->";

//  - Benchmark data size

/** Read the benchmark fixture file list. */
function getBenchmarkFileList() {
  if (!existsSync(LIST_JSON_PATH)) {
    return [];
  }
  return JSON.parse(readFileSync(LIST_JSON_PATH, "utf8"));
}

/** Compute total bytes of the benchmark fixture files. */
function getBenchmarkTotalBytes(list) {
  let total = 0;
  for (const rel of list) {
    try {
      total += statSync(resolve(RAW_DATA_DIR, rel)).size;
    } catch {}
  }
  return total;
}

//  - Formatting helpers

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

/** Format a time value in milliseconds — always shows both ms and µs. */
function fmtTime(meanMs) {
  if (meanMs == null || Number.isNaN(meanMs)) {
    return "—";
  }
  const us = meanMs * 1000;
  const msDecimals = us < 1 ? 4 : us < 10 ? 3 : us < 100 ? 2 : 1;
  return `${meanMs.toFixed(msDecimals)} ms (${fmt(us, 1)} µs)`;
}

function fmtThroughput(bytes, meanMs) {
  if (!bytes || !meanMs || meanMs <= 0) {
    return "—";
  }
  const bytesPerSec = (bytes / meanMs) * 1000;
  if (bytesPerSec >= 1e9) {
    return `${(bytesPerSec / 1e9).toFixed(1)} GB/s`;
  }
  if (bytesPerSec >= 1e6) {
    return `${(bytesPerSec / 1e6).toFixed(0)} MB/s`;
  }
  return `${(bytesPerSec / 1e3).toFixed(0)} KB/s`;
}

/** Build a markdown table from header + rows (array of arrays). */
function markdownTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const hdr = `| ${headers.map((h, i) => h.padEnd(widths[i])).join(" | ")} |`;
  const sep = `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`;
  const body = rows.map((r) => `| ${r.map((c, i) => String(c).padEnd(widths[i])).join(" | ")} |`).join("\n");
  return `${hdr}\n${sep}\n${body}`;
}

const CHECK = process.argv.includes("--check");
let checkFailed = false;

/** Every marker pair the generator writes into. Order within a pair matters. */
const MARKER_PAIRS = [
  [BENCH_ENV_START, BENCH_ENV_END],
  [FHC_BENCHMARKS_START, FHC_BENCHMARKS_END],
  [HASHFILE_BENCHMARKS_START, HASHFILE_BENCHMARKS_END],
  [BENCHMARKS_START, BENCHMARKS_END],
  [HASH_BUFFER_START, HASH_BUFFER_END],
  [LZ4_BENCHMARKS_START, LZ4_BENCHMARKS_END],
  [FILES_EQUAL_BENCHMARKS_START, FILES_EQUAL_BENCHMARKS_END],
  [FIND_PROJECT_ROOT_BENCHMARKS_START, FIND_PROJECT_ROOT_BENCHMARKS_END],
  [FIND_NEAREST_PROJECT_FILES_BENCHMARKS_START, FIND_NEAREST_PROJECT_FILES_BENCHMARKS_END],
  [COUNT_FILES_BENCHMARKS_START, COUNT_FILES_BENCHMARKS_END],
  [DIR_STATS_BENCHMARKS_START, DIR_STATS_BENCHMARKS_END],
  [PRUNE_FILES_BENCHMARKS_START, PRUNE_FILES_BENCHMARKS_END],
  [WATCH_SNAPSHOT_BENCHMARKS_START, WATCH_SNAPSHOT_BENCHMARKS_END],
];

/** A hand-edit that drops or duplicates a marker silently stops that table from
 *  ever updating again, so this is the check worth having even without a run. */
function validateMarkers(readme) {
  const problems = [];
  for (const [start, end] of MARKER_PAIRS) {
    const s = readme.indexOf(start);
    const e = readme.indexOf(end);
    if (s === -1) {
      problems.push(`missing ${start}`);
    } else if (e === -1) {
      problems.push(`missing ${end}`);
    } else if (e < s) {
      problems.push(`${end} appears before ${start}`);
    } else if (readme.indexOf(start, s + 1) !== -1 || readme.indexOf(end, e + 1) !== -1) {
      problems.push(`duplicate ${start} / ${end}`);
    }
  }
  return problems;
}

//  - Benchmark execution

/** Only these bench files contribute to README sections. */
const README_BENCH_FILES = [
  "test/fast-fs-hash/bench/hashfiles.bench.ts",
  "test/fast-fs-hash/bench/hashfile.bench.ts",
  "test/fast-fs-hash/bench/hash-buffer.bench.ts",
  "test/fast-fs-hash/bench/file-hash-cache-validate.bench.ts",
  "test/fast-fs-hash/bench/file-hash-cache-serialize.bench.ts",
  "test/fast-fs-hash/bench/file-hash-cache-validate-serialize.bench.ts",
  "test/fast-fs-hash/bench/file-hash-cache-validate-serialize-many.bench.ts",
  "test/fast-fs-hash/bench/file-hash-cache-write-new.bench.ts",
  "test/fast-fs-hash/bench/lz4.bench.ts",
  "test/fast-fs-hash/bench/files-equal.bench.ts",
  "test/fast-fs-hash/bench/find-project-root.bench.ts",
  "test/fast-fs-hash/bench/find-nearest-project-files.bench.ts",
  "test/fast-fs-hash/bench/count-files.bench.ts",
  "test/fast-fs-hash/bench/dir-stats.bench.ts",
  "test/fast-fs-hash/bench/prune-files.bench.ts",
  "test/fast-fs-hash/bench/watch-snapshot.bench.ts",
];

function runBenchmarks() {
  if (CHECK || process.argv.includes("--skip")) {
    const data = readBenchJson("fast-fs-hash");
    if (!data) {
      if (CHECK) {
        logInfo("No previous vitest 5 benchmark output — validating markers and package copies only.");
        return null;
      }
      logError(`No previous vitest 5 benchmark output found at ${BENCH_JSON}`);
      logError("Run without --skip first.");
      process.exit(1);
    }
    logInfo("Reusing previous benchmark output.");
    return data;
  }
  const fileArgs = README_BENCH_FILES.map((f) => resolve(ROOT_DIR, f)).join(" ");
  logInfo(`Running ${README_BENCH_FILES.length} benchmark files…`);
  execSync(`npx vitest bench ${benchArgs("fast-fs-hash")} ${fileArgs}`, { cwd: ROOT_DIR, stdio: "inherit" });
  return readBenchJson("fast-fs-hash");
}

//  - Result extraction

/**
 * Extract the last segment of a vitest group fullName.
 * fullName looks like "path/to/file.bench.ts > outer > inner".
 * Returns the part after the last " > ".
 */
function groupNameSegment(fullName) {
  if (!fullName) {
    return "";
  }
  const idx = fullName.lastIndexOf(" > ");
  return idx >= 0 ? fullName.slice(idx + 3) : fullName;
}

/**
 * Find all benchmarks in a group whose fullName matches a pattern.
 * @param {object} data     Vitest bench JSON output.
 * @param {string} pattern  Substring to search for in group.fullName.
 * @param {boolean} [exact] When true, the last segment of fullName must
 *   equal pattern exactly (ignores the file-path prefix vitest prepends).
 */
function findBenchesInGroup(data, pattern, exact = false) {
  const results = [];
  for (const file of data.files ?? []) {
    for (const group of file.groups ?? []) {
      const match = exact ? groupNameSegment(group.fullName) === pattern : group.fullName?.includes(pattern);
      if (match) {
        for (const b of group.benchmarks ?? []) {
          if (b.mean != null) {
            results.push(b);
          }
        }
      }
    }
  }
  // Sort by rank (fastest first)
  results.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
  return results;
}

//  - Section builders

/** Build a comparison table for a set of benchmarks (slowest = baseline). */
function buildComparisonTable(benches, totalBytes) {
  if (benches.length === 0) {
    return ["_No benchmark data available._"];
  }

  const baseline = benches[benches.length - 1]; // slowest = baseline
  const rows = benches.map((b) => {
    const speedup = baseline.mean / b.mean;
    const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}× faster**`;
    const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "—";
    return [b.name, fmtTime(b.mean), hzStr, fmtThroughput(totalBytes, b.mean), relative];
  });

  return [markdownTable(["Scenario", "Mean", "Hz", "Throughput", "Relative"], rows)];
}

/** Build two tables for FileHashCache benchmarks — native and WASM side by side. */
function buildFhcTables(benchGroups, totalFiles, totalBytes) {
  const allBenches = benchGroups.flat();
  if (allBenches.length === 0) {
    return ["_No benchmark data available._"];
  }

  const nativeBenches = [];
  const wasmBenches = [];
  for (const b of allBenches) {
    const name = b.name.trim().replace(/ {2,}/g, " ");
    if (name.startsWith("native")) {
      nativeBenches.push({ ...b, label: name.replace(/^native\s+/, "") });
    } else if (name.startsWith("wasm")) {
      wasmBenches.push({ ...b, label: name.replace(/^wasm\s+/, "") });
    }
  }

  // "no change" is stat-only — throughput is meaningless.
  // "1 file changed" reads one file — throughput is not meaningful.
  // "many files changed" and "no existing cache" read all files — show throughput.
  const needsThroughput = (label) => !label.includes("no change") && !label.includes("1 file");

  const buildRows = (benches) =>
    benches.map((b) => {
      const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "—";
      const filesPerSec = totalFiles && b.mean > 0 ? `${fmt((totalFiles / b.mean) * 1000, 0)} files/s` : "—";
      const throughput = needsThroughput(b.label) ? fmtThroughput(totalBytes, b.mean) : "—";
      return [b.label, fmtTime(b.mean), hzStr, filesPerSec, throughput];
    });

  const headers = ["Scenario", "Mean", "Hz", "Files/s", "Throughput"];
  const lines = [];
  if (nativeBenches.length > 0) {
    lines.push("**Native (C++ addon):**", "", markdownTable(headers, buildRows(nativeBenches)));
  }
  if (wasmBenches.length > 0) {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push("**WASM fallback:**", "", markdownTable(headers, buildRows(wasmBenches)));
  }
  return lines;
}

//  - README update

function updateReadmeSection(readme, startMarker, endMarker, content) {
  const startIdx = readme.indexOf(startMarker);
  const endIdx = readme.indexOf(endMarker);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    logError(`Could not find ${startMarker} / ${endMarker} markers in README.md`);
    process.exit(1);
  }
  return `${readme.slice(0, startIdx + startMarker.length)}\n\n${content}\n\n${readme.slice(endIdx)}`;
}

//  - Environment info

/** Detect CPU model string via Node.js os.cpus(). */
function getCpuModel() {
  const c = cpus();
  return c.length > 0 ? c[0].model.trim() : "unknown";
}

/** Detect OS label via Node.js os module. */
function getOsLabel() {
  const p = platform();
  const label = p === "darwin" ? "macOS" : p === "win32" ? "Windows" : p === "linux" ? "Linux" : p;
  return `${label} ${release()} (${arch()})`;
}

//  - Main

logTitle("Updating benchmarks");

const benchData = runBenchmarks();

if (CHECK) {
  const problems = validateMarkers(readFileSync(README, "utf8"));
  for (const p of problems) {
    logError(`README.md: ${p}`);
  }
  if (problems.length > 0) {
    checkFailed = true;
  } else {
    logOk(`README.md: all ${MARKER_PAIRS.length} benchmark marker pairs intact`);
  }
  // Package copies are verified by build-readme.js, which never writes under CI.
  process.env.CI = "true";
  if (benchData === null) {
    await runScript("build-readme.js").catch(() => {
      checkFailed = true;
    });
    process.exit(checkFailed ? 1 : 0);
  }
}

const benchFileList = getBenchmarkFileList();
const totalBytes = getBenchmarkTotalBytes(benchFileList);
const totalFiles = benchFileList.length;
const nodeVersion = `Node.js ${process.version}`;
const vitestMajor = readJson(resolve(ROOT_DIR, "node_modules/vitest/package.json")).version.split(".")[0];
const vitestVersion = `Vitest ${vitestMajor}.x`;
const cpuModel = getCpuModel();
const osLabel = getOsLabel();

//  - Consolidated benchmark environment header

const benchEnvSection = [
  `> ${nodeVersion}, ${vitestVersion} — ${cpuModel}, ${osLabel}, with anti-virus.`,
  ">",
  `> _Results vary by hardware, file sizes, and OS cache state._`,
];

//  - digestFilesParallel benchmarks (bulk file hashing)

const hashBenches = findBenchesInGroup(benchData, "digestFilesParallel", true);

const hashSections = buildComparisonTable(hashBenches, totalBytes);

//  - digestFile benchmarks (single file, multiple sizes)

const HASHFILE_SIZE_GROUPS = ["large file", "medium file", "small file"];

/**
 * Extract the actual group label (e.g. "small file (~1.0 KB)") from the
 * vitest bench JSON.  The fullName looks like:
 *   "digestFile (single file) > small file (~1.0 KB)"
 * We search for the HASHFILE_SIZE_GROUPS substring and return the full
 * last segment so the file-size annotation is preserved.
 */
function findHashFileGroup(data, pattern) {
  for (const file of data.files ?? []) {
    for (const group of file.groups ?? []) {
      if (group.fullName?.includes(pattern) && (group.benchmarks ?? []).some((b) => b.mean != null)) {
        // Last segment after " > " is the describe() label with the size
        const parts = group.fullName.split(" > ");
        return parts[parts.length - 1] || pattern;
      }
    }
  }
  return pattern;
}

/**
 * Parse a size annotation like "(~1.0 KB)" or "(~200 KB)" from a label string.
 * Returns the size in bytes, or 0 if not parseable.
 */
function parseSizeAnnotation(label) {
  const m = label.match(/\(~?([\d.]+)\s*(B|KB|MB|GB)\)/i);
  if (!m) {
    return 0;
  }
  const n = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === "GB") {
    return n * 1e9;
  }
  if (unit === "MB") {
    return n * 1e6;
  }
  if (unit === "KB") {
    return n * 1e3;
  }
  return n;
}

function buildHashFileTables(benchData) {
  const lines = [];
  for (const groupName of HASHFILE_SIZE_GROUPS) {
    const benches = findBenchesInGroup(benchData, groupName);
    if (benches.length === 0) {
      continue;
    }

    // Use the full label from vitest output (includes file size)
    const label = findHashFileGroup(benchData, groupName);
    const fileBytes = parseSizeAnnotation(label);

    // Skip throughput for tiny files — I/O overhead dominates, making the number misleading.
    const showThroughput = fileBytes >= 10000;

    const baseline = benches[benches.length - 1]; // slowest = baseline
    const rows = benches.map((b) => {
      const speedup = baseline.mean / b.mean;
      const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}\xD7 faster**`;
      const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "\u2014";
      const row = [b.name, fmtTime(b.mean), hzStr];
      if (showThroughput) {
        row.push(fmtThroughput(fileBytes, b.mean));
      }
      row.push(relative);
      return row;
    });

    const headers = showThroughput
      ? ["Scenario", "Mean", "Hz", "Throughput", "Relative"]
      : ["Scenario", "Mean", "Hz", "Relative"];

    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(`**${label}:**`, "", markdownTable(headers, rows));
  }
  return lines.length > 0 ? lines : ["_No benchmark data available._"];
}

const hashFileSections = buildHashFileTables(benchData);

//  - FileHashCache benchmarks

const FHC_GROUPS = [
  "FileHashCache — no change",
  "FileHashCache — 1 file changed",
  "FileHashCache — many files changed",
  "FileHashCache — no existing cache",
  "FileHashCache — overwrite",
];

const fhcGroups = FHC_GROUPS.map((g) => findBenchesInGroup(benchData, g));

const fhcSections = buildFhcTables(fhcGroups, totalFiles, totalBytes);

//  - In-memory hash buffer benchmarks

const HASH_BUFFER_GROUPS = ["64 KB buffer", "1 MB buffer"];

const HASH_BUFFER_BYTES = {
  "64 KB buffer": 65536,
  "1 MB buffer": 1048576,
};

function buildHashBufferTables(benchData) {
  const lines = [];
  for (const groupName of HASH_BUFFER_GROUPS) {
    const benches = findBenchesInGroup(benchData, groupName);
    if (benches.length === 0) {
      continue;
    }

    const bufBytes = HASH_BUFFER_BYTES[groupName] || 0;
    const baseline = benches[benches.length - 1]; // slowest = baseline
    const rows = benches.map((b) => {
      const speedup = baseline.mean / b.mean;
      const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}\xD7 faster**`;
      const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "\u2014";
      return [b.name, fmtTime(b.mean), hzStr, fmtThroughput(bufBytes, b.mean), relative];
    });

    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(`**${groupName}:**`, "", markdownTable(["Scenario", "Mean", "Hz", "Throughput", "Relative"], rows));
  }
  return lines.length > 0 ? lines : ["_No benchmark data available._"];
}

const hashBufferSections = buildHashBufferTables(benchData);

//  - LZ4 benchmarks

const LZ4_SIZES = ["64 KB", "1 MB"];
const LZ4_BYTES = { "1 KB": 1024, "64 KB": 65536, "1 MB": 1048576 };

/**
 * Parse ratio annotation "[X%]" from bench name.
 * Returns { cleanName, ratio } where ratio is "X%" or null.
 */
function parseLz4Ratio(name) {
  const m = name.match(/^(.+?)\s*\[([\d.]+%)\]\s*$/);
  if (m) {
    return { cleanName: m[1].trim(), ratio: m[2] };
  }
  return { cleanName: name, ratio: null };
}

function buildLz4Tables(benchData) {
  const lines = [];
  for (const sizeLabel of LZ4_SIZES) {
    const bufBytes = LZ4_BYTES[sizeLabel] || 0;
    const ops = ["compress", "decompress"];

    for (const op of ops) {
      const benches = findBenchesInGroup(benchData, `${op} ${sizeLabel}`, true);
      if (benches.length === 0) {
        continue;
      }

      const isCompress = op === "compress";
      const baseline = benches[benches.length - 1];
      const rows = benches.map((b) => {
        const speedup = baseline.mean / b.mean;
        const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}× faster**`;
        const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "—";
        const tp = bufBytes && b.mean > 0 ? fmtThroughput(bufBytes, b.mean) : "—";
        const { cleanName, ratio } = parseLz4Ratio(b.name);
        const row = [cleanName];
        if (isCompress) {
          row.push(ratio || "—");
        }
        row.push(fmtTime(b.mean), hzStr, tp, relative);
        return row;
      });

      const headers = isCompress
        ? ["Scenario", "Ratio", "Mean", "Hz", "Throughput", "Relative"]
        : ["Scenario", "Mean", "Hz", "Throughput", "Relative"];

      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`**${op} ${sizeLabel}:**`, "", markdownTable(headers, rows));
    }
  }
  return lines.length > 0 ? lines : ["_No benchmark data available._"];
}

const lz4Sections = buildLz4Tables(benchData);

//  - filesEqual benchmarks

function buildFilesEqualTables(benchData) {
  const lines = [];
  // Collect all groups under the "filesEqual" top-level describe
  for (const file of benchData.files ?? []) {
    for (const group of file.groups ?? []) {
      if (!group.fullName?.includes("filesEqual")) {
        continue;
      }
      const benches = (group.benchmarks ?? []).filter((b) => b.mean != null);
      if (benches.length === 0) {
        continue;
      }
      benches.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));

      const label = groupNameSegment(group.fullName);
      const fileBytes = parseSizeAnnotation(label);
      const showThroughput = fileBytes >= 10000;

      const baseline = benches[benches.length - 1];
      const rows = benches.map((b) => {
        const speedup = baseline.mean / b.mean;
        const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}× faster**`;
        const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "—";
        const row = [b.name, fmtTime(b.mean), hzStr];
        if (showThroughput) {
          row.push(fmtThroughput(fileBytes, b.mean));
        }
        row.push(relative);
        return row;
      });

      const headers = showThroughput
        ? ["Scenario", "Mean", "Hz", "Throughput", "Relative"]
        : ["Scenario", "Mean", "Hz", "Relative"];

      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`**${label}:**`, "", markdownTable(headers, rows));
    }
  }
  return lines.length > 0 ? lines : ["_No benchmark data available._"];
}

const filesEqualSections = buildFilesEqualTables(benchData);

//  - findProjectRoot benchmarks

function buildFindProjectRootTables(benchData) {
  const lines = [];
  for (const file of benchData.files ?? []) {
    for (const group of file.groups ?? []) {
      if (!group.fullName?.includes("findProjectRoot")) {
        continue;
      }
      const benches = (group.benchmarks ?? []).filter((b) => b.mean != null);
      if (benches.length === 0) {
        continue;
      }
      benches.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));

      const label = groupNameSegment(group.fullName);
      // Skip the top-level "findProjectRoot" group itself (it contains the
      // sub-describes, not benchmarks).
      if (label === "findProjectRoot") {
        continue;
      }

      const baseline = benches[benches.length - 1];
      const rows = benches.map((b) => {
        const speedup = baseline.mean / b.mean;
        const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}× faster**`;
        const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "—";
        return [b.name, fmtTime(b.mean), hzStr, relative];
      });

      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`**${label}:**`, "", markdownTable(["Scenario", "Mean", "Hz", "Relative"], rows));
    }
  }
  return lines.length > 0 ? lines : ["_No benchmark data available._"];
}

const findProjectRootSections = buildFindProjectRootTables(benchData);

//  - findNearestProjectFiles benchmarks

function buildFindNearestProjectFilesTables(benchData) {
  const lines = [];
  for (const file of benchData.files ?? []) {
    for (const group of file.groups ?? []) {
      if (!group.fullName?.includes("findNearestProjectFiles")) {
        continue;
      }
      const benches = (group.benchmarks ?? []).filter((b) => b.mean != null);
      if (benches.length === 0) {
        continue;
      }
      benches.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));

      const label = groupNameSegment(group.fullName);
      // Skip the top-level "findNearestProjectFiles" group itself (it contains
      // the sub-describes, not benchmarks).
      if (label === "findNearestProjectFiles") {
        continue;
      }

      const baseline = benches[benches.length - 1];
      const rows = benches.map((b) => {
        const speedup = baseline.mean / b.mean;
        const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}× faster**`;
        const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "—";
        return [b.name, fmtTime(b.mean), hzStr, relative];
      });

      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`**${label}:**`, "", markdownTable(["Scenario", "Mean", "Hz", "Relative"], rows));
    }
  }
  return lines.length > 0 ? lines : ["_No benchmark data available._"];
}

const findNearestProjectFilesSections = buildFindNearestProjectFilesTables(benchData);

//  - countFiles benchmarks

function buildCountFilesTables(benchData) {
  const lines = [];
  for (const file of benchData.files ?? []) {
    for (const group of file.groups ?? []) {
      if (!group.fullName?.includes("countFiles")) {
        continue;
      }
      const benches = (group.benchmarks ?? []).filter((b) => b.mean != null);
      if (benches.length === 0) {
        continue;
      }
      benches.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));

      const label = groupNameSegment(group.fullName);
      // Skip the top-level "countFiles" group itself (holds the sub-describes).
      if (label === "countFiles") {
        continue;
      }

      const baseline = benches[benches.length - 1];
      const rows = benches.map((b) => {
        const speedup = baseline.mean / b.mean;
        const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}× faster**`;
        const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "—";
        return [b.name, fmtTime(b.mean), hzStr, relative];
      });

      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`**${label}:**`, "", markdownTable(["Scenario", "Mean", "Hz", "Relative"], rows));
    }
  }
  return lines.length > 0 ? lines : ["_No benchmark data available._"];
}

const countFilesSections = buildCountFilesTables(benchData);

//  - dirStats benchmarks

function buildDirStatsTables(benchData) {
  const lines = [];
  for (const file of benchData.files ?? []) {
    for (const group of file.groups ?? []) {
      if (!group.fullName?.includes("dirStats")) {
        continue;
      }
      const benches = (group.benchmarks ?? []).filter((b) => b.mean != null);
      if (benches.length === 0) {
        continue;
      }
      benches.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));

      const label = groupNameSegment(group.fullName);
      if (label === "dirStats") {
        continue; // top-level group holds the sub-describes
      }

      const baseline = benches[benches.length - 1];
      const rows = benches.map((b) => {
        const speedup = baseline.mean / b.mean;
        const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}× faster**`;
        const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "—";
        return [b.name, fmtTime(b.mean), hzStr, relative];
      });

      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`**${label}:**`, "", markdownTable(["Scenario", "Mean", "Hz", "Relative"], rows));
    }
  }
  return lines.length > 0 ? lines : ["_No benchmark data available._"];
}

const dirStatsSections = buildDirStatsTables(benchData);

//  - pruneFiles benchmarks

function buildPruneFilesTables(benchData) {
  const lines = [];
  for (const file of benchData.files ?? []) {
    for (const group of file.groups ?? []) {
      if (!group.fullName?.includes("pruneFiles")) {
        continue;
      }
      const benches = (group.benchmarks ?? []).filter((b) => b.mean != null);
      if (benches.length === 0) {
        continue;
      }
      benches.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));

      const label = groupNameSegment(group.fullName);
      if (label === "pruneFiles") {
        continue; // top-level group holds the sub-describes
      }

      const baseline = benches[benches.length - 1];
      const rows = benches.map((b) => {
        const speedup = baseline.mean / b.mean;
        const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}× faster**`;
        const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "—";
        return [b.name, fmtTime(b.mean), hzStr, relative];
      });

      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`**${label}:**`, "", markdownTable(["Scenario", "Mean", "Hz", "Relative"], rows));
    }
  }
  return lines.length > 0 ? lines : ["_No benchmark data available._"];
}

function buildWatchSnapshotTables(benchData) {
  const lines = [];
  for (const file of benchData.files ?? []) {
    for (const group of file.groups ?? []) {
      if (!group.fullName?.includes("watch snapshots")) {
        continue;
      }
      const benches = (group.benchmarks ?? []).filter((b) => b.mean != null);
      if (benches.length === 0) {
        continue;
      }
      benches.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));

      const label = groupNameSegment(group.fullName);
      if (label === "watch snapshots") {
        continue; // top-level group holds the sub-describes
      }

      const baseline = benches[benches.length - 1];
      const rows = benches.map((b) => {
        const speedup = baseline.mean / b.mean;
        const relative = b === baseline ? "baseline" : `**${fmt(speedup, 1)}× faster**`;
        const hzStr = b.hz != null ? `${fmt(b.hz, 0)} op/s` : "—";
        return [b.name, fmtTime(b.mean), hzStr, relative];
      });

      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`**${label}:**`, "", markdownTable(["Scenario", "Mean", "Hz", "Relative"], rows));
    }
  }
  return lines.length > 0 ? lines : ["_No benchmark data available._"];
}

const pruneFilesSections = buildPruneFilesTables(benchData);
const watchSnapshotSections = buildWatchSnapshotTables(benchData);

//  - Write README

let readme = readFileSync(README, "utf8");
readme = updateReadmeSection(readme, BENCH_ENV_START, BENCH_ENV_END, benchEnvSection.join("\n"));
readme = updateReadmeSection(readme, FHC_BENCHMARKS_START, FHC_BENCHMARKS_END, fhcSections.join("\n"));
readme = updateReadmeSection(readme, HASHFILE_BENCHMARKS_START, HASHFILE_BENCHMARKS_END, hashFileSections.join("\n"));
readme = updateReadmeSection(readme, BENCHMARKS_START, BENCHMARKS_END, hashSections.join("\n"));
readme = updateReadmeSection(readme, HASH_BUFFER_START, HASH_BUFFER_END, hashBufferSections.join("\n"));
readme = updateReadmeSection(readme, LZ4_BENCHMARKS_START, LZ4_BENCHMARKS_END, lz4Sections.join("\n"));
readme = updateReadmeSection(
  readme,
  FILES_EQUAL_BENCHMARKS_START,
  FILES_EQUAL_BENCHMARKS_END,
  filesEqualSections.join("\n")
);
readme = updateReadmeSection(
  readme,
  FIND_PROJECT_ROOT_BENCHMARKS_START,
  FIND_PROJECT_ROOT_BENCHMARKS_END,
  findProjectRootSections.join("\n")
);
readme = updateReadmeSection(
  readme,
  FIND_NEAREST_PROJECT_FILES_BENCHMARKS_START,
  FIND_NEAREST_PROJECT_FILES_BENCHMARKS_END,
  findNearestProjectFilesSections.join("\n")
);
readme = updateReadmeSection(
  readme,
  COUNT_FILES_BENCHMARKS_START,
  COUNT_FILES_BENCHMARKS_END,
  countFilesSections.join("\n")
);
readme = updateReadmeSection(readme, DIR_STATS_BENCHMARKS_START, DIR_STATS_BENCHMARKS_END, dirStatsSections.join("\n"));
readme = updateReadmeSection(
  readme,
  PRUNE_FILES_BENCHMARKS_START,
  PRUNE_FILES_BENCHMARKS_END,
  pruneFilesSections.join("\n")
);
readme = updateReadmeSection(
  readme,
  WATCH_SNAPSHOT_BENCHMARKS_START,
  WATCH_SNAPSHOT_BENCHMARKS_END,
  watchSnapshotSections.join("\n")
);
readme = formatMarkdown(readme, README);

const original = readFileSync(README, "utf8");
if (CHECK) {
  if (readme !== original) {
    logError("README.md benchmark tables differ from the last benchmark run — re-run without --check.");
    checkFailed = true;
  } else {
    logOk("README.md benchmark tables match the last benchmark run");
  }
} else if (readme !== original) {
  writeFileSync(README, readme, "utf8");
  logChanged("README.md updated with benchmark results");
} else {
  logOk("README.md benchmarks already up to date");
}

// Sync README (+ LICENSE, NOTICES) to all publishable packages.
// Under --check, CI=true was set above so this verifies instead of writing.
await runScript("build-readme.js").catch((err) => {
  if (!CHECK) {
    throw err;
  }
  checkFailed = true;
});

if (CHECK) {
  if (checkFailed) {
    logError(`Check failed (${elapsed(t0)})`);
    process.exit(1);
  }
  logOk(`Check passed (${elapsed(t0)})`);
} else {
  logOk(`Benchmarks updated (${elapsed(t0)})`);
}
