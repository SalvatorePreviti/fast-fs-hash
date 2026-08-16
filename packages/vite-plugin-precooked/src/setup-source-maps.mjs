/**
 * Installed from a node artifact's own prologue — see `installPrecookedSourceMaps`.
 * Vitest's `Error.prepareStackTrace` interceptor only remaps modules in vite's
 * graph; our `.precook.mjs` bundles load natively (file:// URLs) outside it, so
 * throws would show bundled coordinates. We wrap the interceptor to remap
 * `.precook.mjs` frames (all frames in `all-external` mode).
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/**
 * Lazy `fast-fs-hash` — a top-level import costs every worker boot even when
 * nothing throws. `createRequire` because `prepareStackTrace` is sync and can't
 * `await import()`; the call itself is deferred too, so a worker whose tests all
 * pass never builds a require function.
 *
 * The `/source-map` subpath, not the index: it exists precisely so this caller
 * doesn't parse the whole package (~2ms) on the first throw.
 */
let _SourceMap;

const reqSourceMap = () => {
  const result = createRequire(import.meta.url)("fast-fs-hash/source-map").SourceMap;
  _SourceMap = result;
  return result;
};

/** Query out-slot: [sourceIndex, sourceLine, sourceColumn, nameIndex]. Allocated
 *  on the first remap and reused after — the native lookup can't re-enter JS, so
 *  nothing can observe a partial write. */
let _out;

// Hoisted to a local to skip a global lookup per error.
const _fileURLToPath = fileURLToPath;

// V8's default `Error.prepareStackTrace` output when no prior formatter exists.
function _defaultPrepare(err, callSites) {
  let out = `${err.name || "Error"}: ${err.message || ""}`;
  for (let i = 0, len = callSites.length; i < len; ++i) {
    out += `\n    at ${callSites[i]}`;
  }
  return out;
}

// vite's vitest-worker interceptor — `undefined` if our setup runs before that
// interceptor is installed (not guaranteed across the vitest 2.1.9→4.x matrix),
// so the fallback is resolved here, once, rather than tested per stack.
const _previousPrepare = Error.prepareStackTrace ?? _defaultPrepare;

/** Keyed on the RAW `getFileName()` string, not the converted path: our frames
 *  are natively-imported ESM, so V8 reports `file://` URLs, and `fileURLToPath`
 *  costs ~350ns — more than everything else a frame does put together. V8 uses
 *  one form per file, so the raw key never splits a file into two maps. */
const _sourceMapCache = new Map();

/**
 * The `SourceMap` for a bundle, or null when it has no usable one.
 *
 * `SourceMap` reads and decodes natively: the mappings never become a JS string
 * and the segments never become JS arrays, which is what makes this affordable
 * inside `prepareStackTrace` — a 4.6MB artifact map costs ~4ms and ~17MB of
 * native memory here, against ~23ms and ~170MB of JS heap for a JS reader, in
 * every worker, the first time a test throws. It also resolves its own `sources`
 * (relative to the map, hence unusable raw) against the map's directory, cached
 * per source index.
 *
 * We emit our artifacts with a sibling `.map` and no `sourceMappingURL`
 * directive, so the targeted mode names the map directly; only all-external, which
 * sees arbitrary files, pays a tail read to honour whatever directive is there.
 */
function loadSourceMap(file) {
  let map = _sourceMapCache.get(file);
  if (map !== undefined) {
    return map;
  }
  map = null;
  try {
    const SourceMap = _SourceMap ?? reqSourceMap();
    const path = toPath(file);
    map = _remapAll ? SourceMap.openForSync(path) : SourceMap.openSync(`${path}.map`);
  } catch {
    // Missing / unreadable / not a source map — fall through to null.
  }
  _sourceMapCache.set(file, map);
  return map;
}

/**
 * CallSite proxy with remapped positions. Methods MUST live on the prototype:
 * vite's `cloneCallSite` copies via `getOwnPropertyNames(getPrototypeOf(frame))`.
 * Receiver-typed methods (isNative…) forward to the original to satisfy V8's
 * `this`-check.
 */
function CallSiteRemap(cs, file, line, col) {
  this.cs = cs;
  this.file = file;
  this.line = line;
  this.col = col;
}
const _proto = CallSiteRemap.prototype;
_proto.getFileName = function () {
  return this.file;
};
_proto.getScriptNameOrSourceURL = function () {
  return this.file;
};
_proto.getLineNumber = function () {
  return this.line;
};
_proto.getColumnNumber = function () {
  return this.col;
};
_proto.toString = function () {
  const fn = this.cs.getFunctionName();
  const where = `${this.file}:${this.line}:${this.col}`;
  return fn ? `${fn} (${where})` : where;
};
/**
 * Forward every CallSite method we don't override, discovered from a real frame
 * rather than listed, so methods V8 adds later keep working. They must be OWN
 * properties of `_proto` because vite's `cloneCallSite` copies exactly those.
 * The position-adjacent ones (`getPosition`, `getEnclosing*`) forward unmapped —
 * generated coordinates beat a `TypeError` from a method that isn't there.
 */
let _delegated = false;

function delegateCallSiteMethods(cs) {
  _delegated = true;
  const origin = Object.getPrototypeOf(cs);
  for (const name of Object.getOwnPropertyNames(origin)) {
    if (Object.hasOwn(_proto, name)) {
      continue; // ours wins; also skips `constructor`
    }
    const fn = Object.getOwnPropertyDescriptor(origin, name).value;
    if (typeof fn === "function") {
      _proto[name] = function () {
        return fn.call(this.cs);
      };
    }
  }
}

/** `file://` URL → path, only when the prefix matches so the plain absolute
 * paths V8 sometimes emits skip the conversion. */
const toPath = (s) => {
  if (
    s.length > 7 &&
    s.charCodeAt(0) === 102 /* f */ &&
    s.charCodeAt(1) === 105 /* i */ &&
    s.charCodeAt(2) === 108 /* l */ &&
    s.charCodeAt(3) === 101 /* e */ &&
    s.charCodeAt(4) === 58 /* : */ &&
    s.charCodeAt(5) === 47 /* / */ &&
    s.charCodeAt(6) === 47 /* / */
  ) {
    return _fileURLToPath(s);
  }
  return s;
};

/** A frame worth probing for a map. `node:` internals never have one, and
 *  probing is what loads the native addon — so a stack that is entirely node
 *  internals must not pay for it. Real paths start `/` or `f`, so the first
 *  charCode rejects them in one comparison (out-of-range gives NaN, never a hit). */
const isRemappable = (file) =>
  file !== null &&
  (file.charCodeAt(0) !== 110 /* n */ ||
    file.charCodeAt(1) !== 111 /* o */ ||
    file.charCodeAt(2) !== 100 /* d */ ||
    file.charCodeAt(3) !== 101 /* e */ ||
    file.charCodeAt(4) !== 58); /* : */

// Two bodies chosen once at load so V8 specializes each; the candidate predicate
// (all-frames vs `.precook.mjs` suffix) is inlined per body.
const remapAllPrepare = (err, callSites) => {
  const len = callSites.length;
  let firstMatch = -1;
  for (let i = 0; i < len; i++) {
    if (isRemappable(callSites[i].getFileName())) {
      firstMatch = i;
      break;
    }
  }
  if (firstMatch === -1) {
    return _previousPrepare(err, callSites);
  }
  let stack = callSites;
  for (let i = firstMatch; i < len; i++) {
    const cs = callSites[i];
    const file = cs.getFileName();
    if (!isRemappable(file)) {
      continue;
    }
    const sm = loadSourceMap(file);
    if (sm === null) {
      continue;
    }
    // V8 reports 1-based line AND column; the source-map spec's generated
    // column is 0-based, so -1 going in. Coming back, `_out` holds indices and
    // a 0-based original line/column — hence the +1s.
    const out = (_out ??= new Int32Array(4));
    if (!sm.originalPositionForTo(cs.getLineNumber(), cs.getColumnNumber() - 1, out)) {
      continue;
    }
    if (stack === callSites) {
      stack = callSites.slice();
      if (!_delegated) {
        delegateCallSiteMethods(cs);
      }
    }
    stack[i] = new CallSiteRemap(cs, sm.sourceAt(out[0]) ?? "", out[1] + 1, out[2] + 1);
  }
  return _previousPrepare(err, stack);
};

const targetedPrepare = (err, callSites) => {
  const len = callSites.length;
  let firstMatch = -1;
  for (let i = 0; i < len; i++) {
    const f = callSites[i].getFileName();
    if (f?.endsWith(".precook.mjs")) {
      firstMatch = i;
      break;
    }
  }
  if (firstMatch === -1) {
    return _previousPrepare(err, callSites);
  }
  let stack = callSites;
  for (let i = firstMatch; i < len; i++) {
    const cs = callSites[i];
    const file = cs.getFileName();
    if (!file?.endsWith(".precook.mjs")) {
      continue;
    }
    const sm = loadSourceMap(file);
    if (sm === null) {
      continue;
    }
    const out = (_out ??= new Int32Array(4));
    if (!sm.originalPositionForTo(cs.getLineNumber(), cs.getColumnNumber() - 1, out)) {
      continue;
    }
    if (stack === callSites) {
      stack = callSites.slice();
      if (!_delegated) {
        delegateCallSiteMethods(cs);
      }
    }
    stack[i] = new CallSiteRemap(cs, sm.sourceAt(out[0]) ?? "", out[1] + 1, out[2] + 1);
  }
  return _previousPrepare(err, stack);
};

// Idempotency guard: several artifacts can each install this, and a watch-mode
// rebuild re-imports it; without it each install captures the prior wrapper and
// errors walk N remap layers. Kept on `Error` rather than `globalThis` — same
// reach, without mutating the object every global lookup goes through.
const _INSTALL_KEY = Symbol.for("vite-plugin-precooked.setup-source-maps");

/** Which mode was installed; `loadSourceMap` reads it to pick how to find the map. */
let _remapAll = false;

/**
 * Install the stack remap for this realm. Called from an artifact's own prologue
 * rather than a vitest setup file: vitest force-inlines setup files (`inlineFiles`
 * is checked before `server.deps.external`), so one would be fetched and
 * transformed by vite once per *test file*. An artifact is already external, is
 * loaded once per realm, and is loaded exactly when there is something to remap.
 *
 * Deliberately NOT `process.setSourceMapsEnabled(true)`: it parses every module's
 * sibling `.map` at compile time (~50ms/worker for big bundles like jsdom's 15MB
 * map). We read our own `.map` lazily on first error instead.
 */
export function installPrecookedSourceMaps(remapAll) {
  if (Error[_INSTALL_KEY]) {
    return;
  }
  Error[_INSTALL_KEY] = true;
  _remapAll = remapAll;
  Error.prepareStackTrace = remapAll ? remapAllPrepare : targetedPrepare;
}
