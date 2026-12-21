/**
 * Test runner wrapper.
 *
 * - Sets NO_COLOR=1 when stdout is not a TTY (e.g. Claude Code, CI pipes).
 * - Passes all extra arguments, each as given, to `vitest run`: no shell reads them.
 *
 * Usage:
 *   node scripts/run-test.js              — run all tests
 *   node scripts/run-test.js test/foo.ts  — run specific test file
 */

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dirname, "..");

// Disable colors when stdout is not a TTY (pipes, CI, Claude Code).
if (!process.stdout.isTTY) {
  process.env.NO_COLOR = "1";
}

const vitest = resolve(ROOT_DIR, "node_modules/vitest/vitest.mjs");
const run = spawnSync(process.execPath, [vitest, "run", ...process.argv.slice(2)], { cwd: ROOT_DIR, stdio: "inherit" });
process.exit(run.status ?? 1);
