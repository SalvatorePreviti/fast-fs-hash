import { exec } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build as rolldownBuild } from "rolldown";

const execAsync = promisify(exec);
const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const packageDir = resolve(__dirname, "../packages/vite-plugin-fuse");
const distDir = resolve(packageDir, "dist");

mkdirSync(distDir, { recursive: true });

async function buildJavaScriptBundle() {
  console.time("Building JavaScript bundle...");
  await rolldownBuild({
    input: resolve(packageDir, "src/index.ts"),
    external: [/^vite$/, /^esbuild$/, /^rolldown$/],
    platform: "node",
    resolve: {
      conditionNames: ["node", "import"],
      extensions: [".mts", ".ts", ".tsx", ".mjs", ".js", ".jsx", ".json"],
    },
    output: {
      file: resolve(distDir, "index.mjs"),
      format: "esm",
      sourcemap: false,
      // Preserve all JSDoc / annotation / legal comments in the output
      // so downstream consumers and generated docs retain the original
      // documentation without needing source maps.
      comments: { jsdoc: true, annotation: true, legal: true },
      minify: false,
    },
  });
  console.timeEnd("Building JavaScript bundle...");
}

async function buildCjsBundle() {
  console.time("Building CJS bundle...");
  await rolldownBuild({
    input: resolve(packageDir, "src/cjs.cts"),
    external: [/^vite$/],
    platform: "node",
    resolve: {
      conditionNames: ["node", "require"],
      extensions: [".cts", ".ts", ".tsx", ".cjs", ".js", ".jsx", ".json"],
    },
    plugins: [
      {
        name: "rewrite-index-to-mjs",
        resolveId(source) {
          // Rewrite "./index" imports to "./index.mjs" and mark as external
          if (source === "./index" || source === "./index.js" || source === "./index.ts") {
            return { id: "./index.mjs", external: true };
          }
          return null;
        },
      },
    ],
    output: {
      file: resolve(distDir, "cjs.cjs"),
      format: "cjs",
      sourcemap: false,
      minify: false,
    },
  });
  console.timeEnd("Building CJS bundle...");
}

async function generateTypeDeclarations() {
  console.time("Generating type declarations...");

  // Step 1: Emit .d.ts files from tsc into a temp directory.
  // tsc is required because our code uses inferred return types
  // which rolldown's isolatedDeclaration (oxc) cannot handle.
  const tmpDir = resolve(packageDir, "dist-types-tmp");
  rmSync(tmpDir, { recursive: true, force: true });
  try {
    await execAsync(
      `npx tsc -p packages/vite-plugin-fuse/tsconfig.json --emitDeclarationOnly --declarationMap false --outDir "${tmpDir}"`,
      { cwd: rootDir }
    ).catch((err) => {
      const msg = (err.stdout || err.stderr || err.message || "").trim();
      if (msg) {
        console.error(msg);
      }
      throw err;
    });

    // Step 2: Bundle index.d.ts using rollup + rollup-plugin-dts.
    // rollup-plugin-dts resolves the public API from src/index.ts and inlines
    // all local type declarations while keeping external imports (vite) intact.
    // Note: rollup-plugin-dts depends on Rollup internals so we use rollup here.
    const { rollup } = await import("rollup");
    const { dts } = await import("rollup-plugin-dts");

    const bundle = await rollup({
      input: resolve(tmpDir, "index.d.ts"),
      plugins: [dts({ respectExternal: true })],
      external: ["vite", "rolldown", "esbuild"],
    });
    await bundle.write({
      file: resolve(distDir, "index.d.ts"),
      format: "es",
    });
    await bundle.close();

    // Step 3: Ship fallback type declarations for optional peer deps.
    // When rolldown/esbuild are installed, TypeScript uses their real types
    // (the empty interfaces merge non-destructively via declaration merging).
    // When they are NOT installed, these empty declarations prevent import
    // resolution errors — and `rolldownOptions`/`esbuildOptions` become
    // unusable due to excess property checking (correct: the bundler isn't
    // available either).
    writeFileSync(
      resolve(distDir, "optional-peer-deps.d.ts"),
      [
        "// Fallback type declarations for optional peer dependencies.",
        "// When rolldown/esbuild are installed, TypeScript resolves their real types.",
        "// When they are not, these empty declarations prevent import resolution errors.",
        "",
        'declare module "rolldown" {',
        "  export interface InputOptions {}",
        "  export interface OutputOptions {}",
        "}",
        "",
        'declare module "esbuild" {',
        "  export interface BuildOptions {}",
        "}",
        "",
      ].join("\n")
    );

    // Prepend a /// reference directive so TypeScript loads the fallback
    // declarations whenever our package is imported.
    const indexDtsPath = resolve(distDir, "index.d.ts");
    const indexDtsContent = readFileSync(indexDtsPath, "utf8");
    writeFileSync(
      indexDtsPath,
      '/// <reference path="./optional-peer-deps.d.ts" />\n' + indexDtsContent
    );

    // Step 4: Rewrite cjs.d.cts — replace local module references with ./index
    const cjsContent = readFileSync(resolve(tmpDir, "cjs.d.cts"), "utf8");
    writeFileSync(
      resolve(distDir, "cjs.d.cts"),
      cjsContent
        .replaceAll('"./plugin"', '"./index"')
        .replaceAll('"./core/ViteFuse"', '"./index"')
        .replaceAll('"./types"', '"./index"')
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.timeEnd("Generating type declarations...");
}

async function buildReadmes() {
  console.time("Building READMEs...");
  const { pathToFileURL } = await import("node:url");
  await import(pathToFileURL(resolve(rootDir, "scripts/build-readme.js")).href);
  console.timeEnd("Building READMEs...");
}

// Run all build steps
console.time("Build completed");
await Promise.all([buildJavaScriptBundle(), buildCjsBundle(), buildReadmes()]);
await generateTypeDeclarations();
console.timeEnd("Build completed");
