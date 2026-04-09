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

// ---------------------------------------------------------------------------
// Intrinsics preservation
// ---------------------------------------------------------------------------

/**
 * Bundler `define` entries that rewrite path intrinsics to placeholder
 * identifiers. Each module then gets a single-line banner (see
 * {@link buildIntrinsicsBanner}) that shadows the placeholders with
 * per-file values.
 *
 * The two-step approach is safe (define is AST-aware, so string/comment
 * occurrences are never touched) and preserves source line numbers (the
 * banner is a single line concatenated with the original line 1, so
 * sourcemap positions for line 2+ remain identical to the source file).
 */
export const INTRINSICS_DEFINE: Readonly<Record<string, string>> = Object.freeze({
  __dirname: "__vf_dirname",
  __filename: "__vf_filename",
  "import.meta.dirname": "__vf_dirname",
  "import.meta.filename": "__vf_filename",
  "import.meta.url": "__vf_url",
  "import.meta.resolve": "__vf_resolve",
  "import.meta": "__vf_meta",
});

/** Identifiers used by {@link buildIntrinsicsBanner} — kept in sync with {@link INTRINSICS_DEFINE}. */
const INTRINSIC_TOKENS = [
  "__dirname",
  "__filename",
  "import.meta", // catches every `import.meta*` form including bare
] as const;

/**
 * Returns a single-line banner declaring `var __vf_dirname`, `var
 * __vf_filename`, `var __vf_url`, `var __vf_resolve`, and `var __vf_meta`
 * for the given source file, or `null` when the code contains no
 * intrinsics references.
 *
 * The banner has no newlines and is meant to be prepended directly to the
 * file's source so that lines 2+ retain their original line numbers. A
 * cheap `includes()` check is used to skip files with no intrinsics.
 */
export function buildIntrinsicsBanner(code: string, filePath: string): string | null {
  let needsBanner = false;
  for (let i = 0; i < INTRINSIC_TOKENS.length; ++i) {
    if (code.includes(INTRINSIC_TOKENS[i])) {
      needsBanner = true;
      break;
    }
  }
  if (!needsBanner) {
    return null;
  }

  const dirPath = path.dirname(filePath);
  const url = `file://${filePath}`;
  const dirLit = JSON.stringify(dirPath);
  const fileLit = JSON.stringify(filePath);
  const urlLit = JSON.stringify(url);

  // All declarations on a single line (no newlines) so the source's line
  // numbering is preserved end-to-end in stack traces and sourcemaps.
  return (
    `var __vf_dirname=${dirLit};` +
    `var __vf_filename=${fileLit};` +
    `var __vf_url=${urlLit};` +
    `var __vf_resolve=(s)=>new URL(s,${urlLit}).href;` +
    `var __vf_meta={dirname:${dirLit},filename:${fileLit},url:${urlLit},resolve:__vf_resolve};`
  );
}

/**
 * Merges {@link INTRINSICS_DEFINE} into a user-supplied `define` map.
 * User entries take precedence (they could override the intrinsics, which
 * is an acceptable escape hatch).
 */
export function mergeIntrinsicsDefine(
  userDefine: Readonly<Record<string, string>> | undefined
): Record<string, string> {
  return { ...INTRINSICS_DEFINE, ...(userDefine ?? {}) };
}
