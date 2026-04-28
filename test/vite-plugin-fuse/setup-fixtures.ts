/**
 * Generates large test fixture packages dynamically.
 * Called by vitest globalSetup to create chunky-pkg and benchmark fixtures before any test runs.
 * Uses a version stamp to skip regeneration when fixtures are already current.
 *
 * Small fixture packages (simple-pkg, cjs-pkg-a, cjs-pkg-b, cjs-subpath-pkg)
 * are committed as physical files in test/fixtures/.
 */

import path from "node:path";

export const FIXTURES_DIR = path.resolve(import.meta.dirname, "fixtures");

/** Temporary directory for test build output and caches. Gitignored. */
export const TMP_DIR = path.join(path.resolve(import.meta.dirname), "tmp");
export const SIMPLE_PKG_DIR = path.join(FIXTURES_DIR, "simple-pkg");
export const CHUNKY_PKG_DIR = path.join(FIXTURES_DIR, "chunky-pkg");
export const CJS_SUBPATH_DIR = path.join(FIXTURES_DIR, "cjs-subpath-pkg");
export const BENCH_VITEST_PLUGIN_DIR = path.join(FIXTURES_DIR, "bench-vitest-plugin");
