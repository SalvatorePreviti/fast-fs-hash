/**
 * Source Map v3 reader backed by the native addon.
 *
 * @module
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { binding } from "./init-native";

const {
  sourceMapOpen: nativeOpen,
  sourceMapOpenSync: nativeOpenSync,
  sourceMapParse: nativeParse,
  sourceMapMeta: nativeMeta,
  sourceMapQuery: nativeQuery,
  sourceMapQueryMany: nativeQueryMany,
  sourceMapStringAt: nativeStringAt,
  sourceMapStrings: nativeStrings,
  sourceMapContentAt: nativeContentAt,
  sourceMapClose: nativeClose,
} = binding;

const KIND_SOURCE = 0;
const KIND_NAME = 1;

/**
 * Query out-slot, reused across calls. Safe as a module singleton: the native
 * query cannot re-enter JS, so no second query can observe a half-written slot.
 */
const OUT = new Int32Array(4);

/**
 * How much of a generated file's tail to scan for `//# sourceMappingURL=`.
 * The directive belongs on the last line; 64 KiB is far past any real one and
 * keeps a 15 MB bundle from being read to find a 40-byte comment.
 */
const SOURCE_MAP_URL_TAIL_BYTES = 64 * 1024;

/**
 * Ceiling for the retry below. An inline `data:` map puts the whole document on
 * the directive's line, so `tsc --inlineSourceMap` output routinely pushes the
 * marker past the first window; without a retry those maps are silently missed.
 */
const SOURCE_MAP_URL_TAIL_MAX = 64 * 1024 * 1024;

const URL_MARKER = "# sourceMappingURL=";

/** The `//# sourceMappingURL=` value from a generated file's tail, or `null`. */
function findSourceMappingUrl(tail: string): string | null {
  // Last one wins: a bundler that concatenates inputs can leave earlier
  // directives from its own dependencies in the middle of the output.
  const marker = tail.lastIndexOf(URL_MARKER);
  if (marker < 2) {
    return null;
  }
  const open = tail.slice(marker - 2, marker);
  if (open !== "//" && open !== "/*") {
    return null;
  }
  let end = tail.indexOf("\n", marker);
  if (end < 0) {
    end = tail.length;
  }
  let url = tail.slice(marker + URL_MARKER.length, end).trim();
  if (open === "/*" && url.endsWith("*/")) {
    url = url.slice(0, -2).trimEnd();
  }
  return url.length === 0 ? null : url;
}

/** Bytes of an inline `data:` map, or `null` when the URL points elsewhere. */
function decodeDataUrl(url: string): Uint8Array | null {
  if (!url.startsWith("data:")) {
    return null;
  }
  const comma = url.indexOf(",");
  if (comma < 0) {
    return null;
  }
  const payload = url.slice(comma + 1);
  // `;base64` must be the LAST parameter of the media type — `data:x;base64y,...`
  // is not base64, and reading it as such yields garbage.
  if (url.lastIndexOf(";base64") === comma - 7) {
    return Buffer.from(payload, "base64");
  }
  try {
    return Buffer.from(decodeURIComponent(payload), "utf8");
  } catch {
    return null; // malformed percent-encoding
  }
}

/** Absolute path a non-inline `sourceMappingURL` points at, or `null` if unreachable. */
function resolveMapUrl(sourcePath: string, url: string): string | null {
  if (url.startsWith("http:") || url.startsWith("https:")) {
    return null; // remote maps are not fetched
  }
  if (url.startsWith("file:")) {
    try {
      return fileURLToPath(url);
    } catch {
      return null;
    }
  }
  let relative = url;
  if (relative.includes("%")) {
    try {
      relative = decodeURIComponent(relative);
    } catch {
      // keep the raw form — a literal `%` in a filename is likelier than a bug here
    }
  }
  return resolve(dirname(toLocalPath(sourcePath)), relative);
}

/** `file://` URL → path. V8 reports ESM frames as URLs; everything else passes through. */
function toLocalPath(pathOrUrl: string): string {
  if (!pathOrUrl.startsWith("file://")) {
    return pathOrUrl;
  }
  try {
    return fileURLToPath(pathOrUrl);
  } catch {
    return pathOrUrl;
  }
}

/** Whether the directive could still be behind a window that found nothing: the
 *  window is full AND holds no line break, so we are inside one long last line —
 *  which is exactly the shape of an inline `data:` map. */
function truncatedLastLine(tail: string, want: number): boolean {
  return tail.length >= want && !tail.trimEnd().includes("\n");
}

/** Tail of `path` as latin1 text (the directive is ASCII), or `null` if unreadable. */
function readTailSync(path: string, want: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, want);
    const buffer = Buffer.allocUnsafe(length);
    const read = readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("latin1", 0, read);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

async function readTail(path: string, want: number): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof openFile>> | undefined;
  try {
    handle = await openFile(path, "r");
    const size = (await handle.stat()).size;
    const length = Math.min(size, want);
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return buffer.toString("latin1", 0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

/** Whether `n` can index an array without being silently coerced. The native
 *  side takes an `int32`, so `2 ** 32` would otherwise wrap to `0` and return
 *  entry zero where the contract promises `null`. */
function isIndex(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0 && n <= 0x7fffffff;
}

/** A generated position resolved back to its original location. */
export interface SourceMapPosition {
  /** Entry from {@link SourceMap.sources} — as written in the map, with `sourceRoot` applied. */
  source: string;
  /** 1-based line in the original source. */
  line: number;
  /** 0-based column in the original source. */
  column: number;
  /** Original identifier at this position, when the map records one. */
  name: string | null;
}

/**
 * A parsed source map, decoded and held in native memory.
 *
 * Reading a map this way exists for one reason: doing it in JavaScript is
 * expensive in exactly the moment you can least afford it. `JSON.parse` on a
 * multi-MB `.map` materializes the whole `mappings` string plus every
 * `sourcesContent` entry, and the usual VLQ decoders then allocate one array per
 * segment — for a 4.6 MB map that is ~49 ms and ~170 MB of JS heap, paid on the
 * first stack trace, in every worker. Here the decode happens in C++ into a flat
 * segment table that never enters the JS heap, and only the strings a query
 * actually resolves are marshalled.
 *
 * Coordinates follow the source-map spec (and `@jridgewell/trace-mapping`, so
 * results match frame for frame): **lines are 1-based, columns are 0-based**.
 *
 * The native memory is released when the instance is garbage collected. Call
 * {@link SourceMap.dispose} to release it immediately.
 *
 * @example
 * ```ts
 * const map = SourceMap.openSync("dist/bundle.js.map");
 * const pos = map?.originalPositionFor(1, 4213);
 * // → { source: "src/app.ts", line: 42, column: 7, name: "render" }
 * ```
 */
export class SourceMap {
  #handle: object | null;
  #dir: string | undefined;
  #sources: (string | undefined)[];
  #names: (string | undefined)[];
  #allSources: string[] | undefined;
  #allNames: string[] | undefined;

  /** The `file` field of the map — the generated file it describes (`""` if absent). */
  public readonly file: string;

  /** The `sourceRoot` field, already applied to {@link sources} (`""` if absent). */
  public readonly sourceRoot: string;

  /** Number of generated lines the map covers. */
  public readonly lineCount: number;

  /** Total decoded mapping segments — a rough measure of the map's size. */
  public readonly segmentCount: number;

  /** Number of entries in {@link sources}. */
  public readonly sourceCount: number;

  /** Whether the map ships the original sources (see {@link sourceContentFor}). */
  public readonly hasSourcesContent: boolean;

  /** Native bytes this map holds. Declared to V8 so its GC heuristics account for
   *  memory that is invisible from the JS heap — but not visible in
   *  `process.memoryUsage().external`, which only counts ArrayBuffer storage. */
  public readonly memoryBytes: number;

  private constructor(handle: object, mapPath?: string) {
    const meta = nativeMeta(handle);
    this.#handle = handle;
    this.#dir = mapPath === undefined ? undefined : dirname(toLocalPath(mapPath));
    this.file = meta[0];
    this.sourceRoot = meta[1];
    this.sourceCount = meta[2];
    this.lineCount = meta[4];
    this.segmentCount = meta[5];
    this.hasSourcesContent = meta[6];
    this.memoryBytes = meta[7];
    this.#sources = new Array<string | undefined>(meta[2]);
    this.#names = new Array<string | undefined>(meta[3]);
  }

  /**
   * Read and decode a `.map` file on the native thread pool.
   *
   * Resolves `null` when the file does not exist or cannot be read — a missing
   * map is an expected outcome, not an error. **Rejects** when the file exists
   * but is not a usable source map.
   *
   * @param mapPath Path to the `.map` file.
   */
  public static async open(mapPath: string): Promise<SourceMap | null> {
    const handle = await nativeOpen(mapPath);
    return handle === null ? null : new SourceMap(handle, mapPath);
  }

  /**
   * Synchronous variant of {@link SourceMap.open}. Blocks the JS thread for the
   * read and the decode — which is the right trade inside `Error.prepareStackTrace`
   * and other sync-only callers, where the alternative is no source map at all.
   * @param mapPath Path to the `.map` file.
   */
  public static openSync(mapPath: string): SourceMap | null {
    const handle = nativeOpenSync(mapPath);
    // Loose: the native side answers `undefined` for "no map here" and `null` for an allocation it
    // could not make, and neither is something a caller can act on differently.
    return handle == null ? null : new SourceMap(handle, mapPath);
  }

  /**
   * Find and load the map for a **generated** file: read its
   * `//# sourceMappingURL=` directive and follow it, falling back to the sibling
   * `<file>.map` when there is none.
   *
   * Handles inline `data:` maps (base64 or percent-encoded) without the bytes
   * ever becoming a JS string, and `file:` URLs. Returns `null` for a map that
   * cannot be reached — including `http(s):` URLs, which are never fetched.
   *
   * Prefer {@link SourceMap.openSync} when you already know the `.map` path:
   * this reads the tail of the generated file first, which that skips.
   *
   * @param sourcePath Path (or `file://` URL) of the generated file.
   */
  public static openForSync(sourcePath: string): SourceMap | null {
    const local = toLocalPath(sourcePath);
    let tail = readTailSync(local, SOURCE_MAP_URL_TAIL_BYTES);
    let url = tail === null ? null : findSourceMappingUrl(tail);
    if (url === null && tail !== null && truncatedLastLine(tail, SOURCE_MAP_URL_TAIL_BYTES)) {
      tail = readTailSync(local, SOURCE_MAP_URL_TAIL_MAX);
      url = tail === null ? null : findSourceMappingUrl(tail);
    }
    if (url === null) {
      return SourceMap.openSync(`${local}.map`);
    }
    const inline = decodeDataUrl(url);
    try {
      if (inline !== null) {
        return new SourceMap(nativeParse(inline), local);
      }
      const resolved = resolveMapUrl(local, url);
      return resolved === null ? null : SourceMap.openSync(resolved);
    } catch {
      // A directive can point at anything — a truncated map, or a file that is
      // not one at all. This is a discovery API and its caller is usually
      // `prepareStackTrace`, where throwing would turn an error into a worse
      // one. Naming a map path outright (`openSync`) still throws.
      return null;
    }
  }

  /** Asynchronous {@link SourceMap.openForSync} — the tail read and the decode
   *  both stay off the JS thread. */
  public static async openFor(sourcePath: string): Promise<SourceMap | null> {
    const local = toLocalPath(sourcePath);
    let tail = await readTail(local, SOURCE_MAP_URL_TAIL_BYTES);
    let url = tail === null ? null : findSourceMappingUrl(tail);
    if (url === null && tail !== null && truncatedLastLine(tail, SOURCE_MAP_URL_TAIL_BYTES)) {
      tail = await readTail(local, SOURCE_MAP_URL_TAIL_MAX);
      url = tail === null ? null : findSourceMappingUrl(tail);
    }
    if (url === null) {
      return SourceMap.open(`${local}.map`);
    }
    const inline = decodeDataUrl(url);
    try {
      if (inline !== null) {
        return new SourceMap(nativeParse(inline), local);
      }
      const resolved = resolveMapUrl(local, url);
      return resolved === null ? null : await SourceMap.open(resolved);
    } catch {
      return null; // see openForSync
    }
  }

  /**
   * Decode a source map already in memory. Throws if it is not a usable map.
   * @param json The map document, as JSON text or raw UTF-8 bytes. Bytes avoid
   *   the round-trip through a JS string entirely.
   */
  public static parse(json: string | Uint8Array): SourceMap {
    return new SourceMap(nativeParse(json));
  }

  /** Every source path in the map, resolved (see {@link sourceAt}). Built on first access. */
  public get sources(): readonly string[] {
    let all = this.#allSources;
    if (all === undefined) {
      all = nativeStrings(this.#live(), KIND_SOURCE);
      for (let i = 0; i < all.length; i++) {
        all[i] = this.#resolveSource(all[i]);
      }
      this.#sources = all;
      this.#allSources = all;
    }
    return all;
  }

  /** Every original identifier recorded by the map. Built on first access. */
  public get names(): readonly string[] {
    let all = this.#allNames;
    if (all === undefined) {
      all = nativeStrings(this.#live(), KIND_NAME);
      this.#names = all;
      this.#allNames = all;
    }
    return all;
  }

  /**
   * Resolve a generated position back to its original location, or `null` when
   * nothing maps there.
   *
   * Matches `@jridgewell/trace-mapping`'s greatest-lower-bound lookup: the
   * segment at or before `column` on that line wins, and a run of segments
   * sharing a column resolves to the first of them.
   *
   * @param line 1-based line in the generated file.
   * @param column 0-based column in the generated file. V8 call sites report
   *   1-based columns — subtract one.
   */
  public originalPositionFor(line: number, column: number): SourceMapPosition | null {
    if (line < 1) {
      throw new RangeError("`line` must be greater than 0 (lines start at line 1)");
    }
    if (column < 0) {
      throw new RangeError("`column` must be greater than or equal to 0 (columns start at column 0)");
    }
    if (!nativeQuery(this.#live(), line, column, OUT, 0)) {
      return null;
    }
    const nameIndex = OUT[3];
    return {
      source: this.sourceAt(OUT[0]) ?? "",
      line: OUT[1] + 1,
      column: OUT[2],
      name: nameIndex < 0 ? null : this.nameAt(nameIndex),
    };
  }

  /**
   * Allocation-free {@link originalPositionFor}: on a hit, writes
   * `[sourceIndex, sourceLine, sourceColumn, nameIndex]` into `out` and returns
   * `true`; on a miss returns `false` and leaves `out` untouched.
   *
   * Indices, not strings — resolve them with {@link sourceAt} / {@link nameAt}
   * only for the frames you actually keep. `sourceLine` is 0-based here (add 1),
   * matching the map's own encoding; `nameIndex` is `-1` when the segment has no
   * name. Use this when remapping a whole stack, where the per-frame result
   * object is pure garbage.
   *
   * @param line 1-based line in the generated file.
   * @param column 0-based column in the generated file.
   * @param out Destination, needing 4 elements from `outOffset`.
   * @param outOffset Element offset into `out`. Default 0.
   */
  public originalPositionForTo(line: number, column: number, out: Int32Array, outOffset = 0): boolean {
    return line >= 1 && column >= 0 && nativeQuery(this.#live(), line, column, out, outOffset);
  }

  /**
   * Resolve many generated positions in **one** native call — the fast way to
   * remap a whole stack trace.
   *
   * A per-position call spends more on the N-API boundary (~40ns of call floor
   * and argument marshalling) than on the lookup itself; batched, that cost is
   * paid once and the per-frame price is just the search. Semantics are
   * identical to {@link originalPositionForTo}, including the 0-based
   * `sourceLine` and the `-1` sentinels.
   *
   * @param positions `count` `[line, column]` pairs — 1-based line, 0-based column.
   * @param out Receives 4 ints per position: `[sourceIndex, sourceLine,
   *   sourceColumn, nameIndex]`. `sourceIndex` is `-1` where nothing mapped.
   * @param count Number of positions. Defaults to `positions.length / 2`.
   * @returns How many positions resolved.
   */
  public originalPositionsFor(positions: Int32Array, out: Int32Array, count = positions.length >>> 1): number {
    return nativeQueryMany(this.#live(), positions, out, count);
  }

  /**
   * One source path by index, with `sourceRoot` applied and — when the map's own
   * location is known (any of the `open*` factories) — resolved to an absolute
   * path against the directory holding it. Map `sources` are written relative to
   * the map, so unresolved they are of little use to a caller that wants to open
   * the file. URL-form sources are left alone.
   *
   * Cheaper than {@link sources} when only a handful are ever touched: the string
   * is created and resolved on first use and cached, so nothing crosses into JS
   * for the rest — and a stack trace touches a handful of sources at most.
   *
   * @param index Index into the map's `sources` array.
   */
  public sourceAt(index: number): string | null {
    if (!isIndex(index)) {
      return null;
    }
    const cache = this.#sources;
    const hit = cache[index];
    if (hit !== undefined) {
      return hit;
    }
    const raw = nativeStringAt(this.#live(), KIND_SOURCE, index);
    if (raw === null) {
      return null;
    }
    const resolved = this.#resolveSource(raw);
    cache[index] = resolved;
    return resolved;
  }

  /**
   * One original identifier by index, created on first use and cached.
   * @param index Index into the map's `names` array.
   */
  public nameAt(index: number): string | null {
    if (!isIndex(index)) {
      return null;
    }
    const cache = this.#names;
    const hit = cache[index];
    if (hit !== undefined) {
      return hit;
    }
    const name = nativeStringAt(this.#live(), KIND_NAME, index);
    if (name !== null) {
      cache[index] = name;
    }
    return name;
  }

  /**
   * The original text of a source, when the map embeds `sourcesContent`.
   * Returns `null` when the map has no content for it.
   *
   * The text is left as raw bytes natively until this is called, so a map that
   * ships megabytes of sources costs nothing until someone wants them.
   *
   * @param source A source path (as in {@link sources}) or its index.
   */
  public sourceContentFor(source: string | number): string | null {
    const index = typeof source === "number" ? source : this.sources.indexOf(source);
    return isIndex(index) ? nativeContentAt(this.#live(), index) : null;
  }

  /** Release the native memory now, instead of waiting for garbage collection.
   *  Idempotent; any later query throws. */
  public dispose(): void {
    const handle = this.#handle;
    if (handle !== null) {
      this.#handle = null;
      nativeClose(handle);
    }
  }

  /** Disposable protocol — delegates to {@link SourceMap.dispose}. */
  public [Symbol.dispose](): void {
    this.dispose();
  }

  /** `sourceRoot` + the map's own directory applied to one raw source entry. */
  #resolveSource(source: string): string {
    const rooted = this.sourceRoot.length === 0 ? source : joinSourceRoot(this.sourceRoot, source);
    if (this.#dir === undefined || rooted.length === 0 || rooted.includes("://")) {
      return rooted;
    }
    return resolve(this.#dir, rooted);
  }

  #live(): object {
    const handle = this.#handle;
    if (handle === null) {
      throw new Error("SourceMap: handle is disposed");
    }
    return handle;
  }
}

/** `sourceRoot` + `source`, without doubling or dropping the separator. */
function joinSourceRoot(sourceRoot: string, source: string): string {
  if (source.length === 0) {
    return sourceRoot;
  }
  return sourceRoot.endsWith("/") || source.startsWith("/") ? sourceRoot + source : `${sourceRoot}/${source}`;
}
