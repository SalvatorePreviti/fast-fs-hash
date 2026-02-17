/**
 * Spawns a child vitest instance that loads the VitePreBundle plugin
 * and runs integration tests in a jsdom environment.
 *
 * The child vitest resolves bare `import("simple-pkg")` and `import("react")`
 * through the plugin — exactly as a real consumer project would.  This proves
 * end-to-end plugin integration with vitest's module resolution and jsdom.
 */

import { execSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("jsdom integration (plugin + vitest)", () => {
  it("passes all jsdom tests with the plugin loaded in a child vitest instance", () => {
    execSync("node_modules/.bin/vitest run --config test/integration/vitest.config.ts test/integration/jsdom", {
      cwd: ROOT,
      stdio: "pipe",
      timeout: 120_000,
      env: { ...process.env, FORCE_COLOR: "0" },
    });
  }, 120_000);
});
