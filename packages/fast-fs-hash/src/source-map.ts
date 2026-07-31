/**
 * Source map reading, as a standalone entry point (`fast-fs-hash/source-map`).
 *
 * The package index bundles every export together, and parsing it costs ~2ms
 * more than loading the native addon does. That matters for the one caller that
 * must stay lazy: a `require` inside `Error.prepareStackTrace`, where the whole
 * point is that a process which never throws never pays.
 *
 * @module
 */

export type { SourceMapPosition } from "./SourceMap";
export { SourceMap } from "./SourceMap";
