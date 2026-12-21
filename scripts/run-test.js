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
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dirname, "..");

// Disable colors when stdout is not a TTY (pipes, CI, Claude Code).
if (!process.stdout.isTTY) {
  process.env.NO_COLOR = "1";
}

// vitest's own command, as its package.json names it
const manifest = createRequire(import.meta.url).resolve("vitest/package.json");
const vitest = resolve(dirname(manifest), createRequire(import.meta.url)(manifest).bin.vitest);
const run = spawnSync(process.execPath, [vitest, "run", ...process.argv.slice(2)], { cwd: ROOT_DIR, stdio: "inherit" });
process.exit(run.status ?? 1);
