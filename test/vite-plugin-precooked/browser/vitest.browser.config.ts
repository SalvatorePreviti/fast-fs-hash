/**
 * Browser-mode E2E (Phase 3b): precook a dependency-free, browser-safe package
 * (date-fns) and prove, in a real browser, that it loads and that its sourcemap
 * maps error positions back to source. Exercises the client branch — served
 * `/@fs/` proxy target (not `file://`), sourcemap URL + content, NO Node setup.
 */
import path from "node:path";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import { precooked } from "../../../packages/vite-plugin-precooked/src/index.ts";
import { cacheDirFor } from "../_cache-dir.ts";

const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
const dateFnsEntry = path.join(repoRoot, "node_modules", "date-fns", "index.js");
const crossBundle = path.resolve(import.meta.dirname, "..", "fixtures", "cross-bundle");

export default defineConfig({
  plugins: [
    precooked({
      cacheDir: cacheDirFor("browser"),
      bundles: [
        { name: "date-fns", entries: { "date-fns": dateFnsEntry }, cache: false, watch: false },
        // A cross-bundle edge emits an absolute path to the dependency's proxy. In a browser that
        // reaches the runtime only if vite rewrites it to `/@fs/` like any other absolute import.
        {
          name: "xb-vendor",
          entries: { "vendor-lib": path.join(crossBundle, "node_modules/vendor-lib/index.mjs") },
          cache: false,
          watch: false,
        },
        {
          name: "xb-b",
          entries: { "pkg-b": path.join(crossBundle, "pkg-b/entry.mjs") },
          dependsOn: ["xb-vendor"],
          cache: false,
          watch: false,
        },
      ],
    }),
  ],
  // Pre-bundle the map consumer the source-map test imports; otherwise vite's
  // dep optimizer discovers it mid-run and reloads a test (flaky).
  optimizeDeps: { include: ["@jridgewell/trace-mapping"] },
  test: {
    include: ["test/vite-plugin-precooked/browser/*.browser.test.ts"],
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      instances: [{ browser: "chromium" }],
    },
  },
});
