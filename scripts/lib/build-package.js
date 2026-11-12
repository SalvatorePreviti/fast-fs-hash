/**
 * Shared JS/TS build pipeline for the workspace packages.
 *
 * Both packages ship the same shape — one rolldown CJS bundle, a generated .mjs
 * wrapper that re-exports from it (avoids the dual-instance hazard), and
 * declarations rolled up by rollup-plugin-dts. Everything they disagree on is a
 * field in BUILD_RECIPES below, not a fork of the pipeline.
 */

import { exec } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { elapsed, getPackage, logInfo, logOk } from "./utils.js";

const execAsync = promisify(exec);

/** One line, used for both the ESM and CJS declaration of the loader-cache entry. */
const LOADER_CACHE_DTS =
  'export type { SharedResolutions } from "./index.js";\nexport { sharedResolutions, sharedSourceTextSync } from "./index.js";\n';

const PRECOOKED_EXTERNAL = [/^vite$/, /^vitest$/, /^rolldown(\/|$)/, /^@parcel\/watcher$/, /^fast-fs-hash$/, /^node:/];

/** @type {Record<string, object>} */
export const BUILD_RECIPES = {
  "fast-fs-hash": {
    entries: {
      index: "index.ts",
      "source-map": "source-map.ts",
      "loader-cache": "loader-cache.ts",
    },
    external: [/^node:/, /^@fast-fs-hash\//],
    dtsExternal: [/^node:/],
    resolve: { extensions: [".ts", ".js"] },
    // Fixed, not hashed: `files` in package.json lists exact paths.
    chunkFileNames: "_shared-[name].cjs",
    // No jsdoc: nothing reads doc comments out of the runtime bundle (editors use
    // index.d.ts, which keeps them) and they are 46% of its bytes. `annotation`
    // keeps /*#__PURE__*/ for consumer tree-shaking, `legal` the license banners.
    comments: { jsdoc: false, annotation: true, legal: true },
    optimization: { inlineConst: { mode: "all", pass: 3 } },
    esmWrapper: "createRequire",
    extraDts: {
      // Re-exported from the index declaration rather than rolled up a second time: `SourceMap` is
      // a class, and two structurally-identical declarations of it would not be assignable to each
      // other. Only the RUNTIME is split (see src/source-map.ts) — types cost nothing to share.
      "source-map.d.ts":
        'export type { SourceMapPosition } from "./index.js";\nexport { SourceMap } from "./index.js";\n',
      "source-map.d.cts":
        'export type { SourceMapPosition } from "./index.js";\nexport { SourceMap } from "./index.js";\n',
      "loader-cache.d.ts": LOADER_CACHE_DTS,
      "loader-cache.d.cts": LOADER_CACHE_DTS,
    },
    isStale: (f) =>
      f.startsWith("_bootstrap") ||
      (f.startsWith("_shared-") && (f.endsWith(".cjs") || f.endsWith(".cjs.map"))) ||
      (f.startsWith("FileHashCache-") && (f.endsWith(".js") || f.endsWith(".js.map"))),
  },
  "vite-plugin-precooked": {
    entries: { index: "index.ts" },
    external: PRECOOKED_EXTERNAL,
    dtsExternal: PRECOOKED_EXTERNAL,
    resolve: {
      conditionNames: ["node", "require"],
      extensions: [".cts", ".ts", ".mts", ".cjs", ".mjs", ".js", ".tsx", ".jsx", ".json"],
    },
    // Keep JSDoc so docs survive in the published bundle without source maps.
    comments: { jsdoc: true, annotation: true, legal: true },
    esmWrapper: "defaultImport",
    // Loaded as a vitest setup file before any transform runs — must stay a
    // standalone .mjs rather than be bundled.
    // `fast-fs-hash.*` re-export the dependency verbatim (see ./fast-fs-hash.mjs); they must stay
    // pass-throughs, so they are copied rather than bundled.
    copyFiles: ["fast-fs-hash.mjs", "fast-fs-hash.cjs"],
    // Built and minified rather than copied: a worker loads this once, and under vitest's per-file
    // isolation that is once per TEST FILE — so its comments would be parse cost paid hundreds of
    // times. Standalone, not bundled into the index: it must stay loadable by node directly.
    minifyFiles: ["precooked-runtime.mjs"],
    extraDts: {
      // Fallbacks for optional peer deps, so the package type-checks without them.
      // An ambient `declare module` SHADOWS node resolution rather than merging with
      // it, so empty interfaces would make `RolldownConfigure` unusable — reading any
      // field off the defaults is an error. The index signature keeps it usable.
      "fast-fs-hash.d.ts": 'export * from "fast-fs-hash";\n',
      "fast-fs-hash.d.cts": 'export * from "fast-fs-hash";\n',
      "optional-peer-deps.d.ts": [
        "// Fallback type declarations for optional peer dependencies.",
        "",
        'declare module "rolldown" {',
        "  export interface InputOptions { [key: string]: any }",
        "  export interface OutputOptions { [key: string]: any }",
        "  export interface RolldownOptions { [key: string]: any }",
        "}",
        "",
      ].join("\n"),
    },
    dtsPrelude: '/// <reference path="./optional-peer-deps.d.ts" />\n',
  },
};

/** Names of the value exports of an entry module, in source order. */
function collectValueExports(src) {
  const names = [];
  const add = (name) => {
    if (name && !names.includes(name)) {
      names.push(name);
    }
  };

  // `export { a, b as c }` blocks (skip `export type { ... }`).
  for (const match of src.matchAll(/^export\s+\{([^}]+)\}/gm)) {
    if (/^export\s+type\s+\{/.test(match[0])) {
      continue;
    }
    for (const part of match[1].split(",")) {
      const trimmed = part.trim();
      if (trimmed) {
        add(
          trimmed
            .split(/\s+as\s+/)
            .pop()
            .trim(),
        );
      }
    }
  }

  // `export const { a, b: c } = ...`
  for (const match of src.matchAll(/^export\s+const\s+\{([^}]+)\}\s*=/gm)) {
    for (const part of match[1].split(",")) {
      const trimmed = part.trim();
      if (trimmed) {
        add(
          trimmed
            .split(/\s*:\s*/)
            .pop()
            .trim(),
        );
      }
    }
  }

  // `export const|function|class Foo`
  for (const match of src.matchAll(/^export\s+(?:async\s+)?(?:const|function|class)\s+(\w+)/gm)) {
    add(match[1]);
  }

  return names;
}

async function buildBundle(pkg, recipe) {
  const s = performance.now();
  const { build } = await import("rolldown");

  const input = {};
  for (const [name, file] of Object.entries(recipe.entries)) {
    input[name] = resolve(pkg.srcDir, file);
  }

  await build({
    input,
    external: recipe.external,
    platform: "node",
    resolve: recipe.resolve,
    output: {
      dir: pkg.distDir,
      format: "cjs",
      entryFileNames: "[name].cjs",
      ...(recipe.chunkFileNames ? { chunkFileNames: recipe.chunkFileNames } : {}),
      // Not emitted at all, rather than emitted and left out of `files`: a published bundle
      // carrying a `sourceMappingURL` for a map that was never shipped makes every consumer's
      // bundler warn. Nothing here reads its own map — worker stack remapping targets the
      // `.precook.mjs` artifacts, which carry their own.
      sourcemap: false,
      comments: recipe.comments,
    },
    ...(recipe.optimization ? { optimization: recipe.optimization } : {}),
    treeshake: true,
  });

  logOk(`${pkg.name}: cjs bundle (${elapsed(s)})`);
}

/**
 * Standalone ESM files, minified, each its own entry — see `minifyFiles`. Everything they import stays
 * external (they only reach node builtins and, lazily, `fast-fs-hash` subpaths), so each output is the
 * one file node loads.
 *
 * `keepNames` is deliberately NOT set: nothing here is reached by `Function.prototype.name`, unlike a
 * precooked artifact, whose consumers branch on constructor names.
 */
async function buildStandaloneEsm(pkg, recipe) {
  const files = recipe.minifyFiles ?? [];
  if (files.length === 0) {
    return;
  }
  const s = performance.now();
  const { build } = await import("rolldown");
  await build({
    input: Object.fromEntries(files.map((file) => [file.replace(/\.mjs$/, ""), resolve(pkg.srcDir, file)])),
    external: () => true,
    platform: "node",
    output: {
      dir: pkg.distDir,
      format: "esm",
      entryFileNames: "[name].mjs",
      // Shipped, unlike the CJS bundles': this one is MINIFIED, so a frame in it is unreadable
      // without a map — and it is the file every worker's hooks and stack remap live in.
      sourcemap: true,
      minify: {
        compress: { joinVars: true, unused: true },
        mangle: { toplevel: true },
        codegen: { removeWhitespace: true },
      },
    },
    treeshake: true,
  });
  logOk(`${pkg.name}: standalone esm (${elapsed(s)})`);
}

/**
 * The wrapper's export list comes from a regex over the source, so an export form it does not
 * recognise (`export * from`, say) would vanish from the ESM entry with no error anywhere — the
 * import just resolves to `undefined` at the call site. Compare it against what the built CJS
 * really exports.
 *
 * Skipped, not failed, when the bundle cannot be loaded here: fast-fs-hash's index pulls in the
 * native addon, which may not be built yet in a types-only run.
 */
function verifyEsmWrapper(pkg, name, valueExports) {
  const cjsPath = resolve(pkg.distDir, `${name}.cjs`);
  let real;
  try {
    real = Object.keys(createRequire(import.meta.url)(cjsPath));
  } catch (err) {
    // Said out loud: a safety check that quietly does nothing reads exactly like one that passed.
    logInfo(`${pkg.name}: ${name} — export cross-check skipped (${cjsPath} not loadable here: ${err.code ?? err})`);
    return;
  }
  const missing = real.filter((exported) => !valueExports.includes(exported));
  if (missing.length > 0) {
    throw new Error(
      `${pkg.name}: ESM wrapper for "${name}" is missing ${missing.length} export(s) the CJS bundle has: ` +
        `${missing.join(", ")}. Teach collectValueExports the export form used in src/${name}.`,
    );
  }
}

/** One wrapper per entry — a secondary entry point is unreachable from ESM without one. */
function generateEsmWrapper(pkg, recipe) {
  const s = performance.now();
  for (const [name, file] of Object.entries(recipe.entries)) {
    const valueExports = collectValueExports(readFileSync(resolve(pkg.srcDir, file), "utf8"));
    if (valueExports.length === 0) {
      throw new Error(`${pkg.name}: no value exports found in ${file} — ESM wrapper generation failed`);
    }

    const cjs = `./${name}.cjs`;
    const preamble =
      recipe.esmWrapper === "createRequire"
        ? ['import { createRequire } from "node:module";', "", `const _cjs = createRequire(import.meta.url)("${cjs}");`]
        : [`import _cjs from "${cjs}";`];

    const lines = [
      "// Auto-generated ESM wrapper — re-exports from the CJS bundle to avoid dual instances.",
      "// Do not edit manually; regenerated by scripts/build-ts.js.",
      ...preamble,
      "",
      "export const {",
      ...valueExports.map((exported) => `  ${exported},`),
      "} = _cjs;",
      "",
    ];

    writeFileSync(resolve(pkg.distDir, `${name}.mjs`), lines.join("\n"));
    verifyEsmWrapper(pkg, name, valueExports);
    logInfo(`${pkg.name}: ${name} — ${valueExports.length} ESM exports`);
  }
  logOk(`${pkg.name}: ESM wrappers (${elapsed(s)})`);
}

async function generateTypeDeclarations(pkg, recipe) {
  const s = performance.now();
  const tmpDir = resolve(pkg.dir, "dist-types-tmp");
  rmSync(tmpDir, { recursive: true, force: true });

  try {
    await execAsync(`npx tsc -p ${JSON.stringify(resolve(pkg.dir, "tsconfig.build.json"))}`, {
      cwd: pkg.dir,
    }).catch((err) => {
      const msg = (err.stdout || err.stderr || err.message || "").trim();
      if (msg) {
        console.error(msg);
      }
      throw err;
    });

    const { rollup } = await import("rollup");
    const { dts } = await import("rollup-plugin-dts");

    const bundle = await rollup({
      input: resolve(tmpDir, "index.d.ts"),
      plugins: [dts({ respectExternal: true })],
      external: recipe.dtsExternal,
    });
    await bundle.write({ file: resolve(pkg.distDir, "index.d.ts"), format: "es" });
    await bundle.close();

    for (const [name, content] of Object.entries(recipe.extraDts ?? {})) {
      writeFileSync(resolve(pkg.distDir, name), content);
    }

    if (recipe.dtsPrelude) {
      const indexDts = resolve(pkg.distDir, "index.d.ts");
      writeFileSync(indexDts, recipe.dtsPrelude + readFileSync(indexDts, "utf8"));
    }

    // The `require` resolution path shares the ESM type surface.
    writeFileSync(resolve(pkg.distDir, "index.d.cts"), 'export * from "./index.js";\n');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  logOk(`${pkg.name}: type declarations (${elapsed(s)})`);
}

/** Build one package's JS/TS artifacts into its dist/. */
export async function buildPackage(name) {
  const pkg = getPackage(name);
  const recipe = BUILD_RECIPES[name];
  if (!recipe) {
    throw new Error(`No build recipe for package "${name}"`);
  }

  mkdirSync(pkg.distDir, { recursive: true });

  if (recipe.isStale) {
    for (const f of readdirSync(pkg.distDir)) {
      if (recipe.isStale(f)) {
        rmSync(resolve(pkg.distDir, f), { force: true });
      }
    }
  }

  await buildBundle(pkg, recipe);
  await buildStandaloneEsm(pkg, recipe);
  generateEsmWrapper(pkg, recipe);

  for (const file of recipe.copyFiles ?? []) {
    copyFileSync(resolve(pkg.srcDir, file), resolve(pkg.distDir, file));
  }

  await generateTypeDeclarations(pkg, recipe);
}
