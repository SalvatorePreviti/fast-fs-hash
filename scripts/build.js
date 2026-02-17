import { exec } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const execAsync = promisify(exec);
const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const packageDir = resolve(__dirname, "../packages/vite-plugin-pre-bundle");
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
    external: ["vite"],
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

  // Emit tsc into a temporary directory, then cherry-pick and bundle into dist
  const tmpDir = resolve(packageDir, "dist-types-tmp");
  rmSync(tmpDir, { recursive: true, force: true });
  try {
    await execAsync(
      `npx tsc -p packages/vite-plugin-pre-bundle/tsconfig.json --emitDeclarationOnly --declarationMap false --outDir "${tmpDir}"`,
      { cwd: rootDir }
    );

    // Strip import/export lines referencing local modules (they get inlined)
    const stripLocalImports = (src) =>
      src
        .split("\n")
        .filter((line) => !line.match(/^(?:import|export)\s.*from\s+["']\.\//))
        .join("\n");

    // Collect all .d.ts files (except index.d.ts and cjs.d.cts) and bundle into index.d.ts
    const dtsFiles = readdirSync(tmpDir)
      .filter((f) => f.endsWith(".d.ts") && f !== "index.d.ts")
      .sort();
    const bundledTypes = dtsFiles.map((f) => stripLocalImports(readFileSync(resolve(tmpDir, f), "utf8"))).join("\n");
    writeFileSync(resolve(distDir, "index.d.ts"), bundledTypes);

    // Rewrite cjs.d.cts: replace local module references with ./index
    const cjsContent = readFileSync(resolve(tmpDir, "cjs.d.cts"), "utf8");
    writeFileSync(
      resolve(distDir, "cjs.d.cts"),
      cjsContent
        .replaceAll('"./plugin"', '"./index"')
        .replaceAll('"./vite-pre-bundle"', '"./index"')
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
