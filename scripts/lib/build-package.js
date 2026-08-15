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
import { resolve } from "node:path";
import { promisify } from "node:util";
import { elapsed, getPackage, logInfo, logOk } from "./utils.js";

const execAsync = promisify(exec);

const PRECOOKED_EXTERNAL = [/^vite$/, /^vitest$/, /^rolldown(\/|$)/, /^@parcel\/watcher$/, /^fast-fs-hash$/, /^node:/];

/** @type {Record<string, object>} */
export const BUILD_RECIPES = {
  "fast-fs-hash": {
    entries: { index: "index.ts", "source-map": "source-map.ts" },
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
    copyFiles: ["setup-source-maps.mjs"],
    extraDts: {
      // Fallbacks for optional peer deps, so the package type-checks without them.
      // An ambient `declare module` SHADOWS node resolution rather than merging with
      // it, so empty interfaces would make `RolldownConfigure` unusable — reading any
      // field off the defaults is an error. The index signature keeps it usable.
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
            .trim()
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
            .trim()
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
      sourcemap: true,
      comments: recipe.comments,
    },
    ...(recipe.optimization ? { optimization: recipe.optimization } : {}),
    treeshake: true,
  });

  logOk(`${pkg.name}: index.cjs bundle (${elapsed(s)})`);
}

function generateEsmWrapper(pkg, recipe) {
  const s = performance.now();
  const src = readFileSync(resolve(pkg.srcDir, recipe.entries.index), "utf8");
  const valueExports = collectValueExports(src);

  if (valueExports.length === 0) {
    throw new Error(`${pkg.name}: no value exports found in index.ts — ESM wrapper generation failed`);
  }

  const preamble =
    recipe.esmWrapper === "createRequire"
      ? [
          'import { createRequire } from "node:module";',
          "",
          'const _cjs = createRequire(import.meta.url)("./index.cjs");',
        ]
      : ['import _cjs from "./index.cjs";'];

  const lines = [
    "// Auto-generated ESM wrapper — re-exports from the CJS bundle to avoid dual instances.",
    "// Do not edit manually; regenerated by scripts/build-ts.js.",
    ...preamble,
    "",
    "export const {",
    ...valueExports.map((name) => `  ${name},`),
    "} = _cjs;",
    "",
  ];

  writeFileSync(resolve(pkg.distDir, "index.mjs"), lines.join("\n"));
  logInfo(`${pkg.name}: ${valueExports.length} ESM exports`);
  logOk(`${pkg.name}: ESM wrapper (${elapsed(s)})`);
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
  generateEsmWrapper(pkg, recipe);

  for (const file of recipe.copyFiles ?? []) {
    copyFileSync(resolve(pkg.srcDir, file), resolve(pkg.distDir, file));
  }

  await generateTypeDeclarations(pkg, recipe);
}
