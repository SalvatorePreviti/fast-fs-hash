/**
 * Builds README.md files.
 *
 * 1. Extracts the ViteFuseOptions and FusePackageConfig interfaces from types.ts
 *    and writes them as TypeScript code blocks into README.md between
 *    <!-- API:START --> / <!-- API:END -->.
 * 2. Copies everything before <!-- PACKAGE:END --> to the package README.md.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import prettier from "prettier";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const TYPES_FILE = resolve(rootDir, "packages/vite-plugin-fuse/src/types.ts");
const ROOT_README = resolve(rootDir, "README.md");
const PKG_README = resolve(rootDir, "packages/vite-plugin-fuse/README.md");

const API_START = "<!-- API:START -->";
const API_END = "<!-- API:END -->";
const PACKAGE_END = "<!-- PACKAGE:END -->";

/** Replaces text between `startMarker` and `endMarker` with `body`. Returns null if unchanged. */
function injectBetweenMarkers(text, startMarker, endMarker, body) {
  const startIdx = text.indexOf(startMarker);
  const endIdx = text.indexOf(endMarker);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    return null;
  }
  const before = text.slice(0, startIdx + startMarker.length);
  const after = text.slice(endIdx);
  return `${before}\n\n${body}\n\n${after}`;
}

/** Formats markdown content using Prettier. */
async function formatMarkdown(text, filePath) {
  const options = await prettier.resolveConfig(filePath);
  return prettier.format(text, { ...options, filepath: filePath, parser: "markdown" });
}

/**
 * Extracts a named `export interface` block (including its leading JSDoc)
 * from a TypeScript source string. Returns the full text from the JSDoc
 * start through the closing `}`.
 */
function extractInterface(source, name) {
  // Find the interface declaration
  const declPattern = new RegExp(`export\\s+interface\\s+${name}(?:\\s+extends\\s+[^{]+)?\\s*\\{`);
  const declMatch = source.match(declPattern);
  if (!declMatch) {
    throw new Error(`Interface "${name}" not found in types.ts`);
  }

  // Walk backwards from the declaration to find the immediately preceding JSDoc
  let start = declMatch.index;
  const beforeDecl = source.slice(0, start).trimEnd();
  if (beforeDecl.endsWith("*/")) {
    const jsDocStart = beforeDecl.lastIndexOf("/**");
    if (jsDocStart >= 0) {
      start = source.lastIndexOf("/**", start);
    }
  }

  // Walk forward from the opening `{` to find the matching closing `}`
  let depth = 0;
  let i = source.indexOf("{", declMatch.index + declMatch[0].length - 1);
  for (; i < source.length; i++) {
    if (source[i] === "{") {
      depth++;
    } else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        break;
      }
    }
  }
  return source.slice(start, i + 1).trim();
}

// ── Step 1: Extract interfaces from types.ts ───────────────

const source = readFileSync(TYPES_FILE, "utf8");

const fuseSharedOptions = extractInterface(source, "FuseSharedOptions");
const viteFuseOptions = extractInterface(source, "ViteFuseOptions");
const fusePackageConfig = extractInterface(source, "FusePackageConfig");

const apiMarkdown = [
  "## API Reference",
  "",
  "### `FuseSharedOptions`",
  "",
  "Options shared between `ViteFuseOptions` (global defaults) and `FusePackageConfig` (per-package overrides).",
  "",
  "```ts",
  fuseSharedOptions,
  "```",
  "",
  "### `ViteFuseOptions`",
  "",
  "```ts",
  viteFuseOptions,
  "```",
  "",
  "### `FusePackageConfig`",
  "",
  "```ts",
  fusePackageConfig,
  "```",
].join("\n");

// ── Step 2: Inject API reference into root README.md ─────────────────────

const originalReadme = readFileSync(ROOT_README, "utf8");
const updatedReadme = injectBetweenMarkers(originalReadme, API_START, API_END, apiMarkdown);

if (updatedReadme && updatedReadme !== originalReadme) {
  const formatted = await formatMarkdown(updatedReadme, ROOT_README);
  writeFileSync(ROOT_README, formatted, "utf8");
  console.log(`Updated ${ROOT_README}`);
} else {
  console.log(`No changes: ${ROOT_README}`);
}

// ── Step 3: Copy to package README (everything before PACKAGE:END) ───────

const readmeContent = readFileSync(ROOT_README, "utf8");
const pkgEndIdx = readmeContent.indexOf(PACKAGE_END);
const pkgContent = pkgEndIdx >= 0 ? `${readmeContent.slice(0, pkgEndIdx).trimEnd()}\n` : readmeContent;
const formatted = await formatMarkdown(pkgContent, PKG_README);

const originalPkg = readFileSync(PKG_README, "utf8");
if (formatted !== originalPkg) {
  writeFileSync(PKG_README, formatted, "utf8");
  console.log(`Updated ${PKG_README}`);
} else {
  console.log(`No changes: ${PKG_README}`);
}
