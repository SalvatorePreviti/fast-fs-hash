/**
 * Verifies a packaged native binary's ABI matches the current JS layout.
 *
 * Guards the `reuse-run-id` publish path: reusing prebuilt `.node` artifacts from a
 * prior CI run pairs them with freshly-built JS, so a layout change since that run
 * would ship a mismatched binary (silent state-buffer corruption at the boundary).
 * Every artifact in one CI run shares a source commit — hence one ABI version — so
 * loading the single binary this runner can execute validates the whole reused set.
 *
 * Usage:
 *   node scripts/verify-native-abi.js [target]
 *   (target defaults to fast-fs-hash-node-linux-x64-gnu — loadable on the ubuntu runner)
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import { logError, logOk, ROOT_DIR } from "./lib/utils.js";

const require = createRequire(import.meta.url);

// Expected values read straight from source — the single source of truth.
const FORMAT_TS = resolve(ROOT_DIR, "packages/fast-fs-hash/src/file-hash-cache/file-hash-cache-format.ts");
const source = readFileSync(FORMAT_TS, "utf8");

function sourceConst(name) {
  const m = source.match(new RegExp(`export const ${name}\\s*=\\s*(\\d+)`));
  if (!m) {
    logError(`verify-native-abi: could not read ${name} from ${FORMAT_TS}`);
    process.exit(1);
  }
  return Number(m[1]);
}

const expected = {
  cacheAbiVersion: sourceConst("CACHE_ABI_VERSION"),
  cacheAbiStateHeaderSize: sourceConst("STATE_HEADER_SIZE"),
  cacheAbiHeaderSize: sourceConst("HEADER_SIZE"),
};

const target = process.argv[2] || "fast-fs-hash-node-linux-x64-gnu";
const binPath = resolve(ROOT_DIR, "npm", target, "fast_fs_hash.node");

let binding;
try {
  binding = require(binPath);
} catch (err) {
  logError(`verify-native-abi: cannot load ${binPath}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

// A pre-guard binary lacks these exports (undefined) and correctly fails here.
const mismatches = [];
for (const [key, want] of Object.entries(expected)) {
  if (binding[key] !== want) {
    mismatches.push(`${key}: binary=${binding[key]} expected=${want}`);
  }
}

if (mismatches.length > 0) {
  logError(
    `verify-native-abi: ${target} is stale vs current source — reusing it would ship a mismatched binary:\n  - ${mismatches.join("\n  - ")}\n` +
      `Rebuild native fresh (omit reuse-run-id) instead of reusing this run's artifacts.`,
  );
  process.exit(1);
}

logOk(
  `verify-native-abi: ${target} ABI OK (v${expected.cacheAbiVersion}, state=${expected.cacheAbiStateHeaderSize}, header=${expected.cacheAbiHeaderSize})`,
);
