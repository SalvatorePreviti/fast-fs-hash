/**
 * Shared helpers for {@link FusedPackage} build logic.
 *
 * Pure utilities with no dependency on Vite or Rolldown APIs beyond the
 * type-only Rollup shapes that Rolldown happens to re-use.
 * @internal
 */

import path from "node:path";
import type { Rollup } from "vite";
import type { LoadBundleResult, ProcessChunksResult } from "../types";
import { deduplicateSorted } from "../utils/utils";

/** Extensions that are always CommonJS regardless of package.json "type" field. */
const CJS_EXTENSIONS = new Set([".cjs", ".cts"]);

/** Extensions that are always ESM regardless of package.json "type" field. */
const ESM_EXTENSIONS = new Set([".mjs", ".mts"]);

/**
 * Determines whether a resolved entry point is a CommonJS module.
 *
 * Detection follows Node.js rules:
 * - `.cjs` / `.cts` -> always CJS
 * - `.mjs` / `.mts` -> always ESM
 * - Otherwise -> CJS unless the nearest `package.json` has `"type": "module"`
 *
 * When `packageType` is provided (from a pre-read `package.json`), the
 * filesystem walk is skipped for ambiguous extensions like `.js` / `.ts`.
 */
export function isCjsEntry(entryPoint: string, packageType?: string | undefined): boolean {
  const ext = path.extname(entryPoint).toLowerCase();
  if (CJS_EXTENSIONS.has(ext)) {
    return true;
  }
  if (ESM_EXTENSIONS.has(ext)) {
    return false;
  }
  return packageType !== "module";
}

/**
 * Mutable container populated by a bundler's post-build hook with the
 * sorted input file paths from the build. Returned to the cache layer
 * for input-file hashing without storing transient data on the package.
 * @internal
 */
export interface BuildCapture {
  inputFiles: string[] | null;
}

/**
 * Processes Rollup-compatible output chunks, extracting code/map, bundle stats,
 * and input file paths.
 *
 * @param chunks             Output chunks from Rollup / Rolldown.
 * @param collectInputFiles  When `true`, collects and sorts non-virtual input
 *                           file paths for cache validation.
 */
export function processChunks(
  chunks: (Rollup.OutputChunk | Rollup.OutputAsset)[],
  collectInputFiles: boolean
): ProcessChunksResult {
  let bundleSize = 0;
  let moduleCount = 0;
  let loadResult: LoadBundleResult | null = null;
  const inputFiles: string[] | null = collectInputFiles ? [] : null;
  for (let i = 0, len = chunks.length; i < len; ++i) {
    const outputChunk = chunks[i];
    if (outputChunk.type !== "chunk") {
      continue;
    }
    const { code, map, modules: chunkModules } = outputChunk;
    if (code) {
      bundleSize += Buffer.byteLength(code, "utf8");
      if (loadResult === null) {
        loadResult = { code, map: (map as Rollup.SourceMapInput | null) ?? null };
      }
    }
    if (chunkModules) {
      moduleCount += processModules(chunkModules, inputFiles);
    }
  }
  if (inputFiles) {
    deduplicateSorted(inputFiles);
  }
  return {
    bundleSize,
    moduleCount,
    loadResult,
    inputFiles,
  };
}

/** Counts modules and collects resolved non-virtual input file paths, stripping query suffixes. */
function processModules(chunkModules: Record<string, Rollup.RenderedModule>, inputFiles: string[] | null): number {
  let count = 0;
  for (const key in chunkModules) {
    ++count;
    if (inputFiles && key.charCodeAt(0) !== 0 && !key.startsWith("virtual:")) {
      const qmark = key.indexOf("?");
      inputFiles.push(path.resolve(qmark >= 0 ? key.slice(0, qmark) : key));
    }
  }
  return count;
}

