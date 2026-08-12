/**
 * Sync `README.md` and `CHANGELOG.md` from the repo root into the
 * package subtree (`packages/vite-plugin-precooked/`).
 *
 * The published package needs its own copies (both are listed in
 * `files` so they ship in the tarball, and npm reads README.md for
 * the package landing). We keep the canonical files at the repo root
 * so GitHub renders them as the project page + changelog, and copy
 * into the package subtree at build / benchmark-update time.
 *
 * Designed to be re-run safely: writes only when content actually
 * changes (so it doesn't churn mtime / git diffs).
 *
 * Usage:
 *   node scripts/build-readme.js
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const pkgDir = resolve(rootDir, "packages/vite-plugin-precooked");
const FILES = ["README.md", "CHANGELOG.md"];

for (const name of FILES) {
  const src = resolve(rootDir, name);
  const dst = resolve(pkgDir, name);

  if (!existsSync(src)) {
    console.error(`build-readme: source not found at ${src}`);
    process.exit(1);
  }

  const srcContent = readFileSync(src, "utf8");
  const dstContent = existsSync(dst) ? readFileSync(dst, "utf8") : "";
  if (dstContent === srcContent) {
    console.log(`build-readme: ${dst} already up-to-date`);
  } else {
    writeFileSync(dst, srcContent, "utf8");
    console.log(`build-readme: wrote ${dst}`);
  }
}
