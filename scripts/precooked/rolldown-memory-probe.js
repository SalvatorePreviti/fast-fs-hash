#!/usr/bin/env node
/**
 * Does rolldown still retain memory per build?
 *
 * Measured on rolldown 1.2.4: every `generate()`/`write()` leaves native memory behind that neither
 * `close()` nor GC returns, ~13MB per call on the 800-module tree below and ~150MB on a real grid
 * bundle. It is not ours — this script uses no plugin code, one stable input and identical options
 * every round — and there is no option that avoids it: `write()` behaves like `generate()`, reusing one
 * bundler behaves like a fresh one, and it is only ~35% worse with sourcemaps than without.
 *
 * It costs nothing on a cache hit, which never loads rolldown at all. The workflow it hurts is watch
 * mode, where each rebuild adds and nothing gives back.
 *
 * Run it after every rolldown bump: `node scripts/precooked/rolldown-memory-probe.js`. A flat `no-gen`
 * column beside a climbing `gen` one is the signature; two flat columns mean it is fixed.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const MODULES = 800;
const ROUNDS = Number(process.env.ROUNDS ?? 8);

const mb = (bytes) => (bytes / 1048576).toFixed(0).padStart(4);

function makeTree() {
  const dir = mkdtempSync(path.join(tmpdir(), "rolldown-mem-"));
  const names = [];
  for (let i = 0; i < MODULES; ++i) {
    writeFileSync(
      path.join(dir, `m${i}.js`),
      `export const v${i} = ${i};\nexport function f${i}() { return v${i} * 2; }\n`,
    );
    names.push(`export * from './m${i}.js';`);
  }
  writeFileSync(path.join(dir, "index.js"), names.join("\n"));
  return dir;
}

/** RSS after `rounds` build cycles, with `generate` either called or skipped. */
async function measure(rolldown, input, generate) {
  const samples = [];
  for (let i = 0; i < ROUNDS; ++i) {
    const bundle = await rolldown({ input, platform: "node" });
    try {
      if (generate) {
        await bundle.generate({ format: "es", sourcemap: false });
      }
    } finally {
      await bundle.close();
    }
    // Two passes and a turn of the loop, so napi finalizers have every chance to run first.
    globalThis.gc?.();
    await new Promise((r) => setTimeout(r, 20));
    globalThis.gc?.();
    samples.push(process.memoryUsage().rss);
  }
  return samples;
}

async function main() {
  if (!globalThis.gc) {
    console.error("re-run with --expose-gc, or the numbers are just uncollected garbage:");
    console.error("  node --expose-gc scripts/precooked/rolldown-memory-probe.js");
    return 2;
  }
  const { rolldown } = await import("rolldown");
  const { version } = await import("rolldown/package.json", { with: { type: "json" } }).then((m) => m.default);
  const dir = makeTree();
  try {
    // The control first, so a machine warming up does not get read as the leak.
    const flat = await measure(rolldown, path.join(dir, "index.js"), false);
    const grew = await measure(rolldown, path.join(dir, "index.js"), true);
    console.log(`rolldown ${version} — ${MODULES} modules, ${ROUNDS} rounds\n`);
    console.log("  round   close() only   + generate()");
    for (let i = 0; i < ROUNDS; ++i) {
      console.log(`  ${String(i + 1).padStart(5)}   ${mb(flat[i])} MB      ${mb(grew[i])} MB`);
    }
    const perBuild = (grew[ROUNDS - 1] - grew[0]) / (ROUNDS - 1) / 1048576;
    console.log(`\n  retained per build: ${perBuild.toFixed(1)} MB`);
    console.log(perBuild < 1 ? "  FIXED — drop the watch-mode caveat from the README." : "  still leaking.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return 0;
}

process.exitCode = await main();
