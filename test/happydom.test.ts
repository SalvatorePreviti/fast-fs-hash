/**
 * Spawns a child vitest instance that loads the VitePreBundle plugin
 * and runs integration tests in a happy-dom environment.
 *
 * The child vitest resolves bare `import("simple-pkg")` through the plugin —
 * exactly as a real consumer project would.  This proves end-to-end plugin
 * integration with vitest's module resolution and happy-dom.
 */

import { execSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("happy-dom integration (plugin + vitest)", () => {
  it("passes all happy-dom tests with the plugin loaded in a child vitest instance", () => {
    execSync("node_modules/.bin/vitest run --config test/integration/vitest.config.ts test/integration/happydom", {
      cwd: ROOT,
      stdio: "pipe",
      timeout: 120_000,
      env: { ...process.env, FORCE_COLOR: "0" },
    });
  }, 120_000);
});
