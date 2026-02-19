import path from "node:path";
import { fileURLToPath } from "node:url";

/** Returns the raw import.meta.url of this subfolder module. */
export function getSubMetaUrl() {
  return import.meta.url;
}

/** Returns __dirname derived from this subfolder module's import.meta.url. */
export function getSubDirname() {
  return path.dirname(fileURLToPath(import.meta.url));
}

/** Returns __filename derived from this subfolder module's import.meta.url. */
export function getSubFilename() {
  return fileURLToPath(import.meta.url);
}

/** Returns import.meta.dirname for the subfolder module. */
export function getSubImportMetaDirname() {
  return import.meta.dirname;
}

/** Returns import.meta.filename for the subfolder module. */
export function getSubImportMetaFilename() {
  return import.meta.filename;
}

/** Throws an error from the subfolder for stack-trace verification. */
export function throwSubTestError(msg) {
  throw new Error(msg || "sub-helper test error");
}

/** Resolves a filename relative to this subfolder module's directory. */
export function resolveFromSub(filename) {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), filename);
}
