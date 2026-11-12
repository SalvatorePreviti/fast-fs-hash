/**
 * Benchmark runner wrapper.
 *
 * - Sets NO_COLOR=1 when stdout is not a TTY (e.g. Claude Code, CI pipes).
 * - Writes a timestamped JSON report to /tmp/fast-fs-hash-bench/ after each run.
 * - Passes all extra arguments through to `vitest bench`.
 *
 * Always scoped to one package: the two suites' benchmarks are unrelated, take
 * minutes each, and their JSON is read back by different README generators.
 *
 *   node scripts/run-bench.js                                  fast-fs-hash
 *   node scripts/run-bench.js --package vite-plugin-precooked
 *   node scripts/run-bench.js --smoke                          run-once CI gate
 *   node scripts/run-bench.js test/fast-fs-hash/bench/lz4.bench.ts
 */

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { benchArgs, benchJsonPath, getPackage, PACKAGE_NAMES, ROOT_DIR } from "./lib/utils.js";

const REPORT_DIR = "/tmp/fast-fs-hash-bench";

// Disable colors when stdout is not a TTY (pipes, CI, Claude Code).
if (!process.stdout.isTTY) {
  process.env.NO_COLOR = "1";
}

const args = process.argv.slice(2);

// `--smoke` turns the suite into a run-once CI gate (see the bench options
// helper); it's consumed here, not passed through to vitest.
const smoke = args.includes("--smoke");

const pkgIdx = args.indexOf("--package");
const pkgName = pkgIdx >= 0 ? args[pkgIdx + 1] : "fast-fs-hash";
if (!PACKAGE_NAMES.includes(pkgName)) {
  console.error(`Unknown package "${pkgName}". Known: ${PACKAGE_NAMES.join(", ")}`);
  process.exit(1);
}
getPackage(pkgName); // validate

const passthrough = args.filter((a, i) => a !== "--smoke" && i !== pkgIdx && i !== pkgIdx + 1).join(" ");

const outputJson = benchJsonPath(pkgName);
mkdirSync(resolve(ROOT_DIR, "test/tmp"), { recursive: true });
// A failed run is saved only if it wrote a report: never the previous run's.
rmSync(outputJson, { force: true });

const cmd = `npx vitest bench ${benchArgs(pkgName)} ${passthrough}`.trim();

const env = { ...process.env };
if (smoke) {
  env.FAST_FS_HASH_BENCH_SMOKE = "1";
}

try {
  execSync(cmd, { cwd: ROOT_DIR, stdio: "inherit", env });
} catch (e) {
  // vitest exits non-zero on benchmark failure — still save the report if JSON was written.
  if (!existsSync(outputJson)) {
    process.exit(e.status || 1);
  }
}

// Save timestamped report.
if (existsSync(outputJson)) {
  mkdirSync(REPORT_DIR, { recursive: true });

  const now = new Date();
  const ts = now.toISOString().replace(/[T]/g, "_").replace(/[:.]/g, "-").replace("Z", "");
  const reportPath = resolve(REPORT_DIR, `bench_${pkgName}_${ts}.json`);

  const raw = readFileSync(outputJson, "utf8");
  writeFileSync(reportPath, raw, "utf8");

  const size = (Buffer.byteLength(raw) / 1024).toFixed(1);
  console.log(`\nBenchmark report: ${reportPath} (${size} KB)`);
}
