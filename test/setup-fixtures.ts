/**
 * Generates test fixture packages dynamically.
 * Called by vitest globalSetup to create fixture packages before any test runs.
 * Uses a version stamp to skip regeneration when fixtures are already current.
 *
 * Generated files go into test/fixtures/ which is gitignored.
 *
 * Also pre-builds simple-pkg via the plugin so that DOM environment tests
 * (jsdom, happy-dom) can import the bundle directly without loading
 * vite/esbuild, which would crash in jsdom's patched global context.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Bump to force fixture regeneration when structure changes. */
const FIXTURE_VERSION = "13";

export const FIXTURES_DIR = path.resolve(import.meta.dirname, "fixtures");
export const SIMPLE_PKG_DIR = path.join(FIXTURES_DIR, "simple-pkg");
export const CHUNKY_PKG_DIR = path.join(FIXTURES_DIR, "chunky-pkg");
export const CHUNKY_MODULE_COUNT = 2000;
export const CJS_PKG_A_DIR = path.join(FIXTURES_DIR, "cjs-pkg-a");
export const CJS_PKG_B_DIR = path.join(FIXTURES_DIR, "cjs-pkg-b");

/** Path to the pre-built chunky-pkg bundle for benchmark comparison. */
export const CHUNKY_PKG_BUNDLE = path.join(FIXTURES_DIR, "chunky-pkg-bundle", "chunky-pkg.mjs");

/** Directory containing benchmark test files that import the raw 2000-module source. */
export const BENCH_RAW_DIR = path.join(FIXTURES_DIR, "bench-raw");

/** Directory containing benchmark test files that import the pre-built bundle. */
export const BENCH_BUNDLE_DIR = path.join(FIXTURES_DIR, "bench-bundle");

/** Number of test files generated for the multi-file benchmark. */
export const BENCH_TEST_FILE_COUNT = 100;

function fixturesAreValid(): boolean {
  const versionFile = path.join(FIXTURES_DIR, ".version");
  if (!existsSync(versionFile)) {
    return false;
  }
  try {
    return readFileSync(versionFile, "utf8").trim() === FIXTURE_VERSION;
  } catch {
    return false;
  }
}

function generateSimplePkg(): void {
  const src = path.join(SIMPLE_PKG_DIR, "src");
  mkdirSync(src, { recursive: true });

  writeFileSync(
    path.join(SIMPLE_PKG_DIR, "package.json"),
    JSON.stringify(
      {
        name: "simple-pkg",
        version: "1.0.0",
        type: "module",
        main: "./src/index.js",
        module: "./src/index.js",
        exports: {
          ".": "./src/index.js",
          "./utils": "./src/utils.js",
          "./data": "./src/data.json",
          "./math": "./src/math.js",
          "./dynamic": "./src/dynamic-entry.js",
          "./text": "./src/text.js",
          "./mutable": "./src/mutable.js",
        },
      },
      null,
      2
    ),
    "utf8"
  );

  // Main entry — barrel re-exports including renames
  writeFileSync(
    path.join(src, "index.js"),
    `import { add, multiply } from "./math.js";
import { greet } from "./greet.js";
import { capitalize, lowercase, UTILS_SINGLETON } from "./utils.js";
import { secret } from "./renamed.js";
import { GREETING_TEXT } from "./text.js";

export { add, multiply, greet, capitalize, lowercase, UTILS_SINGLETON, GREETING_TEXT };
export { secret as renamedSecret };
export const VERSION = "1.0.0";
export default { add, greet, VERSION };
`,
    "utf8"
  );

  writeFileSync(
    path.join(src, "math.js"),
    `export function add(a, b) { return a + b; }
export function multiply(a, b) { return a * b; }
`,
    "utf8"
  );

  writeFileSync(
    path.join(src, "greet.js"),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: fixture template literal
    "export function greet(name) { return `Hello, ${name}!`; }\n",
    "utf8"
  );

  writeFileSync(
    path.join(src, "utils.js"),
    `export function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
export function lowercase(s) { return s.toLowerCase(); }

/** Singleton object — used to verify instance identity across subpath imports. */
export const UTILS_SINGLETON = Object.freeze({ id: "utils-singleton" });
`,
    "utf8"
  );

  // Renamed exports for testing export-as handling
  writeFileSync(path.join(src, "renamed.js"), 'export const secret = "hidden-value";\n', "utf8");

  // Dynamic import target
  writeFileSync(
    path.join(src, "dynamic-entry.js"),
    `export async function loadMath() { return import("./math.js"); }
export const DYNAMIC_FLAG = true;
`,
    "utf8"
  );

  // JSON data for JSON import tests
  writeFileSync(
    path.join(src, "data.json"),
    JSON.stringify({ items: [1, 2, 3], label: "test-data", nested: { a: true } }, null, 2),
    "utf8"
  );

  // Plain text file used to test text/raw imports via subpath
  writeFileSync(path.join(src, "hello.txt"), "Hello from a text file!\n", "utf8");

  // Text module that exports the text file content as a string
  writeFileSync(
    path.join(src, "text.js"),
    `export const GREETING_TEXT = "Hello from a text file!";
export const TEXT_LENGTH = 24;
`,
    "utf8"
  );

  // CSS file for CSS import tests
  writeFileSync(
    path.join(src, "styles.css"),
    `.container { display: flex; }
.title { font-size: 2rem; color: #333; }
`,
    "utf8"
  );

  // Entry that imports a node builtin (for external tests)
  writeFileSync(
    path.join(src, "node-builtin-entry.js"),
    `import { join } from "node:path";
export function buildPath(...segments) { return join(...segments); }
`,
    "utf8"
  );

  // Entry that imports a fictional external package (for external tests)
  writeFileSync(
    path.join(src, "with-external.js"),
    `import { something } from "some-external";
export function useSomething() { return typeof something; }
`,
    "utf8"
  );

  // Self-referencing barrel file: exports a class and re-exports itself as default and custom namespaces.
  // Used to test that instanceof identity is preserved across namespace re-exports.
  writeFileSync(
    path.join(src, "barrel-entry.js"),
    `export class X {
  value = 42;
}

export function createX() {
  return new X();
}

export * as default from "./barrel-entry.js";
export * as custom from "./barrel-entry.js";
`,
    "utf8"
  );

  // TypeScript entry point — tests that the plugin handles .ts files natively via Vite/esbuild.
  writeFileSync(
    path.join(src, "ts-entry.ts"),
    `export interface Config {
  name: string;
  value: number;
}

export function createConfig(name: string, value: number): Config {
  return { name, value };
}

export const DEFAULT_CONFIG: Config = { name: "default", value: 0 };

export class TypedService {
  private readonly prefix: string;
  constructor(prefix: string) {
    this.prefix = prefix;
  }
  format(input: string): string {
    return \`\${this.prefix}: \${input}\`;
  }
}
`,
    "utf8"
  );

  // TSX React component — tests JSX/TSX handling via Vite's esbuild transform.
  writeFileSync(
    path.join(src, "react-component.tsx"),
    `import React from "react";

export function Greeting({ name }: { name: string }) {
  return React.createElement("h1", { "data-testid": "greeting" }, "Hello, " + name + "!");
}

export function Counter({ initial = 0 }: { initial?: number }) {
  const [count, setCount] = React.useState(initial);
  return React.createElement(
    "button",
    { "data-testid": "counter", onClick: () => setCount((c: number) => c + 1) },
    "Count: " + count,
  );
}

export const COMPONENT_VERSION = "1.0.0";
`,
    "utf8"
  );

  // Self-contained React app — bundles react + react-dom + component into one file for jsdom tests.
  writeFileSync(
    path.join(src, "react-app.tsx"),
    `import React from "react";
import { createRoot } from "react-dom/client";

export function Greeting({ name }: { name: string }) {
  return React.createElement("h1", { "data-testid": "greeting" }, "Hello, " + name + "!");
}

export function renderGreeting(container: HTMLElement, name: string): { unmount: () => void } {
  const root = createRoot(container);
  root.render(React.createElement(Greeting, { name }));
  return { unmount: () => root.unmount() };
}

export { React };
`,
    "utf8"
  );

  // Circular dependency pair — tests that the plugin handles circular imports correctly.
  writeFileSync(
    path.join(src, "circular-a.js"),
    `import { getB } from "./circular-b.js";
export const A_VALUE = "from-a";
export function getA() { return A_VALUE; }
export function getAB() { return getA() + "-" + getB(); }
`,
    "utf8"
  );
  writeFileSync(
    path.join(src, "circular-b.js"),
    `import { getA } from "./circular-a.js";
export const B_VALUE = "from-b";
export function getB() { return B_VALUE; }
export function getBA() { return getB() + "-" + getA(); }
`,
    "utf8"
  );

  // Mutable binding — tests live ESM binding support through proxy re-exports.
  writeFileSync(
    path.join(src, "mutable.js"),
    `export let counter = 0;
export function increment() { counter++; }
export function resetCounter() { counter = 0; }
export function getCounter() { return counter; }
`,
    "utf8"
  );
}

/** Generates CJS fixture packages used by integration tests (jsdom/happy-dom). */
function generateCjsFixtures(): void {
  // cjs-pkg-a: CJS package using __filename, __dirname, and require
  mkdirSync(CJS_PKG_A_DIR, { recursive: true });
  writeFileSync(
    path.join(CJS_PKG_A_DIR, "package.json"),
    JSON.stringify({ name: "cjs-pkg-a", version: "1.0.0", main: "./index.cjs" }, null, 2),
    "utf8"
  );
  writeFileSync(
    path.join(CJS_PKG_A_DIR, "index.cjs"),
    `const path = require("path");

function add(a, b) { return a + b; }
function getBasename() { return path.basename(__filename); }
function getDirname() { return __dirname; }

module.exports = { add, getBasename, getDirname };
`,
    "utf8"
  );

  // cjs-pkg-b: CJS package using __dirname and require
  mkdirSync(CJS_PKG_B_DIR, { recursive: true });
  writeFileSync(
    path.join(CJS_PKG_B_DIR, "package.json"),
    JSON.stringify({ name: "cjs-pkg-b", version: "1.0.0", main: "./index.cjs" }, null, 2),
    "utf8"
  );
  writeFileSync(
    path.join(CJS_PKG_B_DIR, "index.cjs"),
    `const path = require("path");

function multiply(a, b) { return a * b; }
function dirnameExists() { return typeof __dirname === "string" && __dirname.length > 0; }
function resolveFromDir(filename) { return path.join(__dirname, filename); }

module.exports = { multiply, dirnameExists, resolveFromDir };
`,
    "utf8"
  );
}

/** Computes unique dependency indices for module `i` using a fan-out pattern (÷2, ÷3, ÷5). */
function computeModuleDeps(i: number): number[] {
  const deps: number[] = [];
  for (const divisor of [2, 3, 5]) {
    const dep = Math.floor(i / divisor);
    if (dep < i && dep >= 0) {
      let seen = false;
      for (let d = 0, dlen = deps.length; d < dlen; ++d) {
        if (deps[d] === dep) {
          seen = true;
          break;
        }
      }
      if (!seen) {
        deps.push(dep);
      }
    }
  }
  return deps;
}

/** Generates the source code for a single chunky module file. */
function generateChunkyModuleSource(i: number, deps: number[]): string {
  let content = "";
  for (let d = 0, dlen = deps.length; d < dlen; ++d) {
    content += `import { compute_${deps[d]} } from "./mod_${deps[d]}.js";\n`;
  }
  content += `\nexport function compute_${i}(x) {\n  let result = x + ${i};\n`;
  for (let d = 0, dlen = deps.length; d < dlen; ++d) {
    content += `  result += compute_${deps[d]}(x);\n`;
  }
  content += "  return result;\n}\n\n";
  content += `export const DATA_${i} = Array.from({ length: 50 }, (_, j) => ({ index: j, value: Math.sin(j + ${i}) }));\n`;
  return content;
}

function generateChunkyPkg(): void {
  const src = path.join(CHUNKY_PKG_DIR, "src");
  mkdirSync(src, { recursive: true });

  // Generate N modules using a fan-out dependency pattern to avoid stack overflow.
  // Each module imports from floor(i/2), floor(i/3), floor(i/5) — tree depth ≈ log2(N) ≈ 11.
  for (let i = 0, len = CHUNKY_MODULE_COUNT; i < len; ++i) {
    const deps = computeModuleDeps(i);
    writeFileSync(path.join(src, `mod_${i}.js`), generateChunkyModuleSource(i, deps), "utf8");
  }

  // index.js re-exports everything
  let indexContent = "";
  for (let i = 0, len = CHUNKY_MODULE_COUNT; i < len; ++i) {
    indexContent += `export { compute_${i}, DATA_${i} } from "./mod_${i}.js";\n`;
  }
  writeFileSync(path.join(src, "index.js"), indexContent, "utf8");

  writeFileSync(
    path.join(CHUNKY_PKG_DIR, "package.json"),
    JSON.stringify(
      {
        name: "chunky-pkg",
        version: "1.0.0",
        type: "module",
        main: "./src/index.js",
        module: "./src/index.js",
        exports: { ".": "./src/index.js" },
      },
      null,
      2
    ),
    "utf8"
  );
}

/**
 * Generates N test files for benchmark comparison.
 * Each test file imports from either the raw source (2000 modules) or the pre-built bundle (1 file).
 * The benchmark dynamically imports all N files and compares total elapsed time.
 */
function generateBenchTestFiles(): void {
  mkdirSync(BENCH_RAW_DIR, { recursive: true });
  mkdirSync(BENCH_BUNDLE_DIR, { recursive: true });

  const rawEntry = path.join(CHUNKY_PKG_DIR, "src", "index.js");

  // Use relative paths so fixtures survive workspace renames/moves.
  const rawRelative = path.relative(BENCH_RAW_DIR, rawEntry);
  const bundleRelative = path.relative(BENCH_BUNDLE_DIR, CHUNKY_PKG_BUNDLE);

  for (let i = 0, len = BENCH_TEST_FILE_COUNT; i < len; ++i) {
    const modIdx = i % CHUNKY_MODULE_COUNT;
    const importNames = `compute_${modIdx}, DATA_${modIdx}`;
    const body = `export const result_${i} = compute_${modIdx}(${i});\nexport const data_${i} = DATA_${modIdx};\n`;

    writeFileSync(
      path.join(BENCH_RAW_DIR, `test_${i}.mjs`),
      `import { ${importNames} } from ${JSON.stringify(`./${rawRelative}`)};\n${body}`,
      "utf8"
    );

    writeFileSync(
      path.join(BENCH_BUNDLE_DIR, `test_${i}.mjs`),
      `import { ${importNames} } from ${JSON.stringify(`./${bundleRelative}`)};\n${body}`,
      "utf8"
    );
  }
}

/**
 * Pre-builds chunky-pkg into a single ESM bundle for benchmark comparison.
 * The bundle serves as the "fused" baseline that test files import.
 */
async function buildChunkyPkgBundle(): Promise<void> {
  const vite = await import("vite");
  const outDir = path.dirname(CHUNKY_PKG_BUNDLE);
  const fileName = path.basename(CHUNKY_PKG_BUNDLE);

  await vite.build({
    root: FIXTURES_DIR,
    logLevel: "warn",
    plugins: [],
    build: {
      lib: {
        entry: path.join(CHUNKY_PKG_DIR, "src", "index.js"),
        formats: ["es"],
        fileName: () => fileName,
      },
      outDir,
      emptyOutDir: false,
      sourcemap: false,
      minify: false,
      rollupOptions: {
        output: { entryFileNames: fileName },
      },
      watch: null,
    },
  });
}

export async function setup(): Promise<void> {
  if (fixturesAreValid()) {
    return;
  }
  rmSync(FIXTURES_DIR, { recursive: true, force: true });
  generateSimplePkg();
  generateCjsFixtures();
  generateChunkyPkg();
  await buildChunkyPkgBundle();
  generateBenchTestFiles();
  writeFileSync(path.join(FIXTURES_DIR, ".version"), FIXTURE_VERSION, "utf8");
}
