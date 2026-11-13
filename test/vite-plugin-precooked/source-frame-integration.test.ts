import { execFileSync } from "node:child_process";
import path from "node:path";

import { describe, expect, test } from "vite-plus/test";

import { VITEST_BIN } from "./_precooked.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CONFIG = "test/vite-plugin-precooked/integration/vitest.source-frame.config.ts";

describe("vite-plugin-precooked: reporter shows original source on error, not minified output", () => {
  test("an uncaught throw renders the original file:line, never the .precook.mjs artifact", () => {
    // Spawn a child vitest whose single test throws UNCAUGHT from a precooked
    // package. We capture the reporter output and prove it points at the
    // original on-disk source (via the load-hook source map + setup file),
    // exactly as vitest would for un-bundled code — not the minified bundle.
    let failed = false;
    let output = "";
    try {
      execFileSync(process.execPath, [VITEST_BIN, "run", "--config", CONFIG], {
        cwd: REPO_ROOT,
        stdio: "pipe",
        timeout: 60_000,
        // Deterministic, color-free output for parsing (piped stdio has no TTY too).
        env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
      });
    } catch (e) {
      failed = true;
      const err = e as { stdout?: Buffer | string; stderr?: Buffer | string };
      output = String(err.stdout ?? "") + String(err.stderr ?? "");
    }

    // The child test must have failed (that's the whole point).
    expect(failed).toBe(true);
    // The throw is rendered at the ORIGINAL source (throwing-pkg/index.mjs:6)...
    expect(output).toMatch(/throwing-pkg[\\/]index\.mjs:6/);
    // ...and never at the minified merged-bundle artifact.
    expect(output).not.toMatch(/\.precook\.mjs/);
  }, 60_000);
});
