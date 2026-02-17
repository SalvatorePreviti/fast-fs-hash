/**
 * Smoke test: builds the plugin, packs it into a tarball, installs it
 * in the scripts/smoke-test directory, then runs a real `vite build` and
 * `vitest run` against it to verify everything works end to end.
 *
 * The smoke-test fixture files (including package.json) live permanently
 * in scripts/smoke-test/ — only node_modules, dist and lock file are ephemeral.
 *
 * Usage:
 *   node scripts/smoke-test.js              # build + pack + test
 *   node scripts/smoke-test.js --no-build   # skip plugin build, pack + test only
 */

import { execSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const packageDir = resolve(rootDir, "packages/vite-plugin-pre-bundle");
const smokeDir = resolve(__dirname, "smoke-test");

const skipBuild = process.argv.includes("--no-build");

function run(cmd, opts = {}) {
  console.log(`  $ ${cmd}`);
  return execSync(cmd, { stdio: "inherit", ...opts });
}

function runCapture(cmd, opts = {}) {
  return execSync(cmd, { encoding: "utf8", ...opts }).trim();
}

function cleanup() {
  rmSync(resolve(smokeDir, "node_modules"), { recursive: true, force: true });
  rmSync(resolve(smokeDir, "dist"), { recursive: true, force: true });
  rmSync(resolve(smokeDir, "package-lock.json"), { force: true });

  // Remove any leftover tarballs in the root
  try {
    const files = runCapture("ls *.tgz 2>/dev/null || true", { cwd: rootDir });
    for (const f of files.split("\n").filter(Boolean)) {
      rmSync(resolve(rootDir, f), { force: true });
    }
  } catch {}
}

// ── 1. Build the plugin ──────────────────────────────────────────────────────

if (!skipBuild) {
  console.log("\n── Building plugin ──\n");
  run("node scripts/build.js", { cwd: rootDir });
}

// ── 2. Clean up previous runs ───────────────────────────────────────────────

cleanup();

// ── 3. Pack the plugin ──────────────────────────────────────────────────────

console.log("\n── Packing ──\n");
const tarball = runCapture("npm pack --pack-destination ../../", { cwd: packageDir });
const tarballPath = resolve(rootDir, tarball);

if (!existsSync(tarballPath)) {
  console.error(`ERROR: tarball not found at ${tarballPath}`);
  process.exit(1);
}

console.log(`  Created ${tarball}`);

// ── 4. Install dependencies ─────────────────────────────────────────────────

try {
  console.log("\n── Installing ──\n");
  run("npm install --install-strategy=nested", { cwd: smokeDir });
  run(`npm install --no-save "${tarballPath}"`, { cwd: smokeDir });

  // ── 5. Vite build ───────────────────────────────────────────────────────

  console.log("\n── Running vite build ──\n");
  run("npx vite build --config vite.config.mjs", { cwd: smokeDir });

  // Verify output exists and contains expected exports
  const distFile = resolve(smokeDir, "dist", "output.mjs");
  if (!existsSync(distFile)) {
    console.error("ERROR: vite build did not produce dist/output.mjs");
    process.exit(1);
  }

  const output = readFileSync(distFile, "utf8");
  const missing = [];
  for (const sym of ["add", "greet", "VERSION"]) {
    if (!output.includes(sym)) {
      missing.push(sym);
    }
  }
  if (missing.length) {
    console.error(`ERROR: vite build output missing symbols: ${missing.join(", ")}`);
    process.exit(1);
  }
  console.log("\n  ✓ vite build passed — output contains expected exports\n");

  // ── 6. Vitest (ESM config) ────────────────────────────────────────────

  console.log("── Running vitest (ESM config) ──\n");
  run("npx vitest run --config vitest.config.mjs", { cwd: smokeDir });

  console.log("\n  ✓ vitest (ESM) passed\n");

  // ── 7. Vitest (CJS config via vite-plugin-pre-bundle/cjs) ─────────────

  console.log("── Running vitest (CJS config) ──\n");
  run("npx vitest run --config vitest-cjs.config.cjs", { cwd: smokeDir });

  console.log("\n  ✓ vitest (CJS) passed\n");

  // ── Done ──────────────────────────────────────────────────────────────

  console.log("══ All smoke tests passed. ══\n");
} finally {
  cleanup();
}
