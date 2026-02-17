/**
 * Builds both README.md files from docs/content.md.
 *
 * Each README has a <!-- CONTENT:START --> / <!-- CONTENT:END --> marker pair.
 * Everything between them is replaced with the shared content.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const CONTENT_FILE = resolve(rootDir, "docs/content.md");
const README_FILES = [resolve(rootDir, "README.md"), resolve(rootDir, "packages/vite-plugin-pre-bundle/README.md")];

const START_MARKER = "<!-- CONTENT:START -->";
const END_MARKER = "<!-- CONTENT:END -->";

const content = readFileSync(CONTENT_FILE, "utf8").trim();

let changed = false;

for (const readmePath of README_FILES) {
  const original = readFileSync(readmePath, "utf8");

  const startIdx = original.indexOf(START_MARKER);
  const endIdx = original.indexOf(END_MARKER);
  if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) {
    console.error(`Missing ${START_MARKER} / ${END_MARKER} markers in ${readmePath}`);
    process.exit(1);
  }

  const before = original.slice(0, startIdx + START_MARKER.length);
  const after = original.slice(endIdx);
  const updated = `${before}\n\n${content}\n\n${after}`;

  if (updated !== original) {
    writeFileSync(readmePath, updated, "utf8");
    console.log(`Updated ${readmePath}`);
    changed = true;
  } else {
    console.log(`No changes: ${readmePath}`);
  }
}

if (!changed) {
  console.log("All READMEs are up to date.");
}
