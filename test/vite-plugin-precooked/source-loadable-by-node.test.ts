import { execFile } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { describe, expect, test } from "vite-plus/test";

const execFileAsync = promisify(execFile);
const PLUGIN_SRC = pathToFileURL(
  path.resolve(import.meta.dirname, "../../packages/vite-plugin-precooked/src/index.ts"),
).href;

/**
 * Vitest configs are loaded by vite's config loader, which bundles the config
 * file but, when the config does `import "vite-plugin-precooked"`, leaves it
 * to node's native ESM loader (via the workspace symlink). On Node
 * 22 that loader strips types but does not transform new syntax — `using`
 * declarations are a parse error.
 *
 * Regression: an earlier version used `using session = await cache.open()`
 * inside the plugin source, which made every benchmark / consumer config
 * that imported the plugin via the bare specifier fail to load with
 * "SyntaxError: Unexpected identifier 'session'". Replaced with
 * try/finally so node's type-stripping loader can still parse the file.
 */
describe("vite-plugin-precooked: source parses under node's type-stripping loader", () => {
  test("node --experimental-strip-types can import the plugin source", async () => {
    // We don't need to *use* the import — just trigger parse + link. A
    // dynamic import keeps stderr clean if there's an unrelated runtime
    // error; the test fails only on parse / link failures.
    const probe = `import(${JSON.stringify(PLUGIN_SRC)}).then(m => { if (typeof m.precooked !== "function") process.exit(2); }).catch(e => { console.error(e?.stack ?? e); process.exit(1); });`;
    await execFileAsync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", probe], {
      cwd: path.resolve(import.meta.dirname, "../.."),
    });
    // execFileAsync resolves on exit code 0; it rejects (and the test
    // fails) on any non-zero exit.
    expect(true).toBe(true);
  }, 15_000);
});
