import { exec } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const execAsync = promisify(exec);
const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const packageDir = resolve(__dirname, "../packages/vite-plugin-fuse");
const distDir = resolve(packageDir, "dist");

mkdirSync(distDir, { recursive: true });

async function buildJavaScriptBundle() {
  console.time("Building JavaScript bundle...");
  await build({
    entryPoints: [resolve(packageDir, "src/index.ts")],
    bundle: true,
    outfile: resolve(distDir, "index.mjs"),
    format: "esm",
    platform: "node",
    target: "node22",
    external: ["vite", "esbuild", "rolldown"],
    sourcemap: false,
    minify: false,
    treeShaking: true,
  });
  console.timeEnd("Building JavaScript bundle...");
}

async function buildCjsBundle() {
  console.time("Building CJS bundle...");
  await build({
    entryPoints: [resolve(packageDir, "src/cjs.cts")],
    bundle: true,
    outfile: resolve(distDir, "cjs.cjs"),
    format: "cjs",
    platform: "node",
    target: "node22",
    external: ["vite"],
    sourcemap: false,
    plugins: [
      {
        name: "rewrite-index-to-mjs",
        setup(build) {
          // Rewrite "./index" imports to "./index.mjs" and mark as external
          build.onResolve({ filter: /^\.\/index$/ }, () => ({
            path: "./index.mjs",
            external: true,
          }));
        },
      },
    ],
  });
  console.timeEnd("Building CJS bundle...");
}

async function generateTypeDeclarations() {
  console.time("Generating type declarations...");

  // Step 1: Emit .d.ts files from tsc into a temp directory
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
    // This properly resolves the public API from src/index.ts and inlines
    // all local type declarations while keeping external imports (vite) intact.
    const { rollup } = await import("rollup");
    const { dts } = await import("rollup-plugin-dts");

    const bundle = await rollup({
      input: resolve(tmpDir, "index.d.ts"),
      plugins: [dts({ respectExternal: true })],
      external: ["vite"],
    });
    await bundle.write({
      file: resolve(distDir, "index.d.ts"),
      format: "es",
    });
    await bundle.close();

    // Step 3: Rewrite cjs.d.cts — replace local module references with ./index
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
