/**
 * Shared JS/TS build pipeline for the workspace packages.
 *
 * Both packages ship the same shape — one rolldown CJS bundle, a generated .mjs
 * wrapper that re-exports from it (avoids the dual-instance hazard), and
 * declarations rolled up by rollup-plugin-dts. Everything they disagree on is a
 * field in BUILD_RECIPES below, not a fork of the pipeline.
 */

import { exec } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { elapsed, getPackage, logInfo, logOk } from "./utils.js";

const execAsync = promisify(exec);

/** One line, used for both the ESM and CJS declaration of the loader-cache entry. */
/** A subpath's declarations, re-exported from the index ones of its module format: `.js` the ESM, `.cjs` the CJS. */
const loaderCacheDts = (index) =>
  `export type { SharedResolutions } from "${index}";\nexport { sharedResolutions, sharedSourceTextSync } from "${index}";\n`;
const sourceMapDts = (index) =>
  `export type { SourceMapPosition } from "${index}";\nexport { SourceMap } from "${index}";\n`;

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
      "source-map.d.ts": sourceMapDts("./index.js"),
      "source-map.d.cts": sourceMapDts("./index.cjs"),
      "loader-cache.d.ts": loaderCacheDts("./index.js"),
      "loader-cache.d.cts": loaderCacheDts("./index.cjs"),
    },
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

/** Builds the CJS bundles; returns each entry's value exports, as rolldown's output lists them. */
async function buildBundle(pkg, recipe) {
  const s = performance.now();
  const { build } = await import("rolldown");

  const input = {};
  for (const [name, file] of Object.entries(recipe.entries)) {
    input[name] = resolve(pkg.srcDir, file);
  }

  const out = await build({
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
  const exportsByEntry = new Map();
  for (const chunk of out.output) {
    if (chunk.type === "chunk" && chunk.isEntry) {
      exportsByEntry.set(chunk.name, chunk.exports);
    }
  }
  return exportsByEntry;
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

/** One wrapper per entry — a secondary entry point is unreachable from ESM without one. */
function generateEsmWrapper(pkg, recipe, exportsByEntry) {
  const s = performance.now();
  for (const [name, file] of Object.entries(recipe.entries)) {
    const valueExports = exportsByEntry.get(name) ?? [];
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

    // The `require` side gets its own copy: a `.d.cts` re-exporting the ESM `.d.ts` is a `require` of an ES module,
    // an error to a CJS consumer on `module: node16`.
    writeFileSync(resolve(pkg.distDir, "index.d.cts"), readFileSync(resolve(pkg.distDir, "index.d.ts"), "utf8"));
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

  // dist/ holds only what this build writes: a file a removed entry once wrote would otherwise ship, and be hashed.
  rmSync(pkg.distDir, { recursive: true, force: true });
  mkdirSync(pkg.distDir, { recursive: true });

  const exportsByEntry = await buildBundle(pkg, recipe);
  await buildStandaloneEsm(pkg, recipe);
  generateEsmWrapper(pkg, recipe, exportsByEntry);

  for (const file of recipe.copyFiles ?? []) {
    copyFileSync(resolve(pkg.srcDir, file), resolve(pkg.distDir, file));
  }

  await generateTypeDeclarations(pkg, recipe);
}
