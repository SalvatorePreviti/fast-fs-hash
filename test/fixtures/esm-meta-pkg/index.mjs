import path from "node:path";
import { fileURLToPath } from "node:url";
import { getSubDirname, getSubFilename, getSubMetaUrl, resolveFromSub } from "./lib/sub-helper.mjs";

/** Returns the raw import.meta.url of this root module. */
export function getMetaUrl() {
  return import.meta.url;
}

/** Returns __dirname derived from this module's import.meta.url. */
export function getDirname() {
  return path.dirname(fileURLToPath(import.meta.url));
}

/** Returns __filename derived from this module's import.meta.url. */
export function getFilename() {
  return fileURLToPath(import.meta.url);
}

/** Returns path.basename of this module's filename. */
export function getBasename() {
  return path.basename(fileURLToPath(import.meta.url));
}

export function add(a, b) {
  return a + b;
}

export { getSubMetaUrl, getSubDirname, getSubFilename, resolveFromSub };
