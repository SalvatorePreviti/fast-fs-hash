/**
 * Per-file replacement of path intrinsics (`__dirname`, `__filename`,
 * `import.meta.url`, etc.) using esbuild's parser-aware `define` feature
 * via Vite's {@link transformWithEsbuild} wrapper.
 *
 * Unlike regex-based approaches, esbuild's `define` is AST-aware — it
 * will NOT match occurrences inside string literals, template literals,
 * or comments.
 *
 * Both CJS and ESM intrinsics are always replaced when enabled — a CJS
 * package may import ESM helpers (or vice-versa via @rollup/plugin-commonjs),
 * and Vite feeds all modules as ESM to transform hooks regardless of the
 * output format.
 *
 * When `import.meta` is used as a standalone value (e.g.,
 * `const m = import.meta; m.url`), the entire `import.meta` expression
 * is replaced with a cached local variable containing all path properties.
 * Direct property accesses like `import.meta.url` still use the more
 * specific per-property defines for efficiency.
 *
 * @internal
 */

import path from "node:path";
import type { Plugin, TransformResult } from "vite";
import { transformWithEsbuild } from "vite";

/**
 * Creates the `vf-intrinsics` Vite plugin that replaces path intrinsics
 * in source files during the inner package build.
 *
 * Uses esbuild `define` via Vite's `transformWithEsbuild` — transformations
 * are parser-aware and produce source maps.  No direct esbuild dependency.
 */
export function createIntrinsicsPlugin(): Plugin {
  return {
    name: "vf-intrinsics",
    transform: transformIntrinsics,
  };
}

/**
 * Replaces path intrinsics in a module's source code with their original
 * values based on the module's real filesystem location.
 *
 * Uses esbuild's `define` option via Vite's `transformWithEsbuild` for
 * parser-aware replacement that respects strings, comments, and template literals.
 *
 * CJS intrinsics: `__dirname`, `__filename`.
 * ESM intrinsics: `import.meta.dirname`, `import.meta.filename`,
 *   `import.meta.url`, `import.meta.resolve`, and `import.meta` (as object).
 *
 * Quick `includes()` checks skip files that contain no relevant patterns.
 *
 * @returns Transformed code + sourcemap when replacements were made, or `undefined` otherwise.
 */
export async function transformIntrinsics(code: string, id: string): Promise<TransformResult | undefined> {
  const hasDirname = code.includes("__dirname");
  const hasFilename = code.includes("__filename");
  // Check for "import.meta" without trailing dot to also catch standalone
  // usage like `const m = import.meta`.
  const hasImportMeta = code.includes("import.meta");
  if (!hasDirname && !hasFilename && !hasImportMeta) {
    return undefined;
  }
  const qIdx = id.indexOf("?");
  const filePath = qIdx >= 0 ? id.slice(0, qIdx) : id;
  if (!path.isAbsolute(filePath)) {
    return undefined;
  }

  // Build the per-file define map.
  let banner = "";
  const define: Record<string, string> = {};
  const dirPath = path.dirname(filePath);

  if (hasDirname) {
    define.__dirname = JSON.stringify(dirPath);
  }
  if (hasFilename) {
    define.__filename = JSON.stringify(filePath);
  }
  if (hasImportMeta) {
    const url = `file://${filePath}`;
    define["import.meta.dirname"] = JSON.stringify(dirPath);
    define["import.meta.filename"] = JSON.stringify(filePath);
    define["import.meta.url"] = JSON.stringify(url);

    // esbuild `define` only accepts entity names or JSON literals — arrow
    // functions and ternaries are rejected.  Map complex replacements to
    // helper identifiers that are injected as a banner.
    define["import.meta.resolve"] = "__vf_resolve";
    define["import.meta"] = "__vf_meta";

    // Build a banner that declares the helpers.  The resolve helper is
    // a simple arrow wrapping `new URL`.  The meta object is a lazy
    // singleton so repeated `import.meta` references share one instance.
    banner =
      `var __vf_resolve = (s) => new URL(s, ${JSON.stringify(url)}).href,` +
      `__vf_meta = { dirname: ${JSON.stringify(dirPath)}, filename: ${JSON.stringify(filePath)}` +
      `, url: ${JSON.stringify(url)}, resolve: __vf_resolve };\n`;
  }

  // Never pass format — Vite feeds all modules as ESM to transform hooks
  // regardless of the output format.  Passing format: "cjs" would make
  // esbuild add require() wrappers, breaking the Rollup pipeline.
  const result = await transformWithEsbuild(code, id, {
    define,
    sourcemap: true,
    // Prevent any syntax transformations — only apply define replacements.
    // "esnext" avoids downleveling.
    target: "esnext",
    minify: false,
  });

  // esbuild may add a trailing newline; compare trimmed output.
  if (result.code === code || result.code === `${code}\n`) {
    return undefined;
  }

  // Prepend the helper declarations for import.meta.resolve and import.meta
  // object — these provide the implementations behind the simple identifiers
  // that esbuild's define replaced into the code.
  if (banner) {
    result.code = banner + result.code;
  }

  // transformWithEsbuild returns a parsed sourcemap object — use directly.
  return { code: result.code, map: result.map };
}
