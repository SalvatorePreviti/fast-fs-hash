/**
 * Child vitest config for `../multi-project.test.ts`, in the shape vitest 3.2+
 * expects: `test.projects` with one shared handle passed to every project's
 * plugin instance. The parent asserts both projects resolved through the
 * precooked bundle and that only ONE artifact was produced for the two of them.
 *
 * Each project injects its own `__PROJECT_NAME__`, and its test asserts it. That
 * is what makes the projects observable: a vitest that ignored `test.projects`
 * would still collect both files under the root config and still report two
 * passing tests — but with no define, so both would fail.
 *
 * `cacheDir` arrives by env because the parent has to read the directory
 * afterwards, and the child is a different process than the one that made it.
 */
import path from "node:path";
import { defineConfig } from "vitest/config";
import { definePrecookedBundles, precooked } from "../../../packages/vite-plugin-precooked/src/index.ts";

const cacheDir = process.env.PRECOOKED_TEST_CACHE_DIR;
if (!cacheDir) {
  throw new Error("PRECOOKED_TEST_CACHE_DIR must be set by the parent test");
}

const entry = path.resolve(import.meta.dirname, "../fixtures/hello-pkg/index.mjs");

// Module scope, so both projects below share one handle — and one build.
const handle = definePrecookedBundles(
  [{ name: "shared", entries: { "@precooked-fixtures/hello-pkg": entry }, watch: false }],
  { id: "projects", cacheDir, projectRoot: import.meta.dirname }
);

const project = (name: string) => ({
  plugins: [precooked({ handle })],
  define: { __PROJECT_NAME__: JSON.stringify(name) },
  test: { name, include: [`${name}/*.test.ts`] },
});

export default defineConfig({
  root: import.meta.dirname,
  test: { projects: [project("alpha"), project("beta")] },
});
