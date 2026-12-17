/**
 * Names each repository extension, required index extension and index version in git's source that the native git
 * readers do not know. Only names are read from git's source (GPL-2.0): none of it is kept here.
 *
 * Usage: node scripts/check-git-formats.js [branch ...]  (default: master seen)
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { ROOT_DIR } from "./lib/utils.js";

const NATIVE_GIT = resolve(ROOT_DIR, "packages/fast-fs-hash/src/native/git");
const native = readdirSync(NATIVE_GIT)
  .map((name) => readFileSync(resolve(NATIVE_GIT, name), "utf8"))
  .join("\n");
const knownExtensions = new Set(Array.from(native.matchAll(/"extensions\.([a-z\d-]+)"/g), (match) => match[1]));
const knownVersion = Math.max(...Array.from(native.matchAll(/\bversion > (\d+)/g), (match) => Number(match[1])));

/** Every match's first group; a git source that no longer has any was reshaped, and the check would see nothing. */
function namesIn(text, pattern, what) {
  const names = Array.from(text.matchAll(pattern), (match) => match[1]);
  if (names.length === 0) {
    throw new Error(`git's source no longer gives ${what}: adapt this check`);
  }
  return names;
}

async function source(branch, file) {
  const response = await fetch(`https://raw.githubusercontent.com/git/git/${branch}/${file}`);
  if (!response.ok) {
    throw new Error(`${file} of git's ${branch}: HTTP ${response.status}`);
  }
  return response.text();
}

async function unknownIn(branch) {
  const [setup, index, indexHeader] = await Promise.all(
    ["setup.c", "read-cache.c", "read-cache-ll.h"].map((file) => source(branch, file)),
  );
  const extensions = namesIn(setup, /strcmp\(ext, "([^"]+)"\)/g, "its repository extensions");
  // One starting with a capital is optional (gitformat-index): a reader passes it over.
  const required = namesIn(index, /CACHE_EXT_\w+\s+0x[\da-f]+\s*\/\* "(\w{4})" \*\//gi, "its index extensions").filter(
    (name) => /^[^A-Z]/.test(name),
  );
  const version = Number(namesIn(indexHeader, /INDEX_FORMAT_UB (\d+)/g, "its latest index version")[0]);
  return [
    ...extensions.filter((name) => !knownExtensions.has(name)).map((name) => `repository extension ${name}`),
    ...required.filter((name) => !native.includes(`"${name}"`)).map((name) => `index extension ${name}`),
    ...(version > knownVersion ? [`index version ${version}`] : []),
  ];
}

const branches = process.argv.length > 2 ? process.argv.slice(2) : ["master", "seen"];
for (const branch of branches) {
  const unknown = await unknownIn(branch);
  console.log(`git ${branch}: ${unknown.length === 0 ? "nothing new" : unknown.join(", ")}`);
  if (unknown.length > 0) {
    process.exitCode = 1;
  }
}
