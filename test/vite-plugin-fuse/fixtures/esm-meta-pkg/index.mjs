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

//  - Dynamic `require` from ESM source
//
// These functions exist to verify that the per-file intrinsics banner
// shadows the global `require` with a module-local binding pointing at
// `__vf_meta.require`. The plugin's `var require=__vf_meta.require;`
// declaration must satisfy all three of:
//   1. direct calls — `require("node:path")`
//   2. property access — `require.resolve("node:fs")`
//   3. capture into a local variable — `const r = require; r("node:os")`
// without any AST-aware rewriting (the previous design used a brittle
// regex; the current design relies on plain JavaScript variable
// shadowing, which Just Works for any expression that evaluates `require`).

/** Direct `require(...)` call from ESM source. */
export function dynamicRequireDirect(specifier) {
  return require(specifier);
}

/** `require.resolve(...)` from ESM source — exercises the `.resolve` field
 *  on the lazy NodeRequire returned by `__vf_meta.require`. */
export function dynamicRequireResolve(specifier) {
  return require.resolve(specifier);
}

/** Captures `require` into a local variable, then calls it. This is the
 *  case the previous regex-based rewrite could not handle. */
export function dynamicRequireCaptured(specifier) {
  const r = require;
  return r(specifier);
}

export {
  getSubDirname,
  getSubFilename,
  getSubImportMetaDirname,
  getSubImportMetaFilename,
  getSubMetaUrl,
  resolveFromSub,
  throwSubTestError,
};
