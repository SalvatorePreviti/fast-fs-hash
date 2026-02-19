import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getSubDirname,
  getSubFilename,
  getSubImportMetaDirname,
  getSubImportMetaFilename,
  getSubMetaUrl,
  resolveFromSub,
  throwSubTestError,
} from "./lib/sub-helper.mjs";

/** Returns the raw import.meta.url of this root module. */
export function getMetaUrl() {
  return import.meta.url;
}

/** Returns import.meta.dirname (Node.js ≥ 21.2 / our shim). */
export function getImportMetaDirname() {
  return import.meta.dirname;
}

/** Returns import.meta.filename (Node.js ≥ 21.2 / our shim). */
export function getImportMetaFilename() {
  return import.meta.filename;
}

/** Returns import.meta.resolve('./foo.txt') — resolves relative to this module. */
export function getImportMetaResolve(specifier) {
  return import.meta.resolve(specifier);
}

/** Returns the whole import.meta object, testing standalone object caching. */
export function getImportMetaObject() {
  return import.meta;
}

/** Throws an error for stack-trace verification. */
export function throwTestError(msg) {
  throw new Error(msg || "esm-meta test error");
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

export {
  getSubMetaUrl,
  getSubDirname,
  getSubFilename,
  getSubImportMetaDirname,
  getSubImportMetaFilename,
  resolveFromSub,
  throwSubTestError,
};
