/**
 * Vitest worker-boot setup file shipped with vite-plugin-precooked.
 * The plugin's `config` hook adds this file to `test.setupFiles`, so
 * vitest loads it once per worker before any test runs.
 *
 * What this fixes
 * ---------------
 * Vitest installs vite's `Error.prepareStackTrace` interceptor in
 * workers. That interceptor only knows about modules in vite's module
 * graph; our bundle artifacts (`<bundle>.<fp>.precook.mjs` files,
 * loaded natively by Node via the `server.deps.external` regex) are
 * outside the graph. Result: `error.stack` for a throw inside a
 * precooked package shows bundled coordinates instead of original
 * source coordinates.
 *
 * We turn on Node's native source-map support and wrap vite's
 * interceptor: for frames inside our `.precook.mjs` files we remap
 * via `module.findSourceMap(file).findEntry(...)`; other frames pass
 * through unchanged.
 *
 * When the plugin's `remapAllSourceMaps` option is enabled, vite's
 * `define` substitutes `__PRECOOKED_REMAP_ALL__` to `true` here at
 * transform time and we drop the filename filter — remapping any
 * frame whose file has a Node-known source map. Useful for third-
 * party packages that ship sibling `.map` files.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/**
 * Lazy holder for `@jridgewell/trace-mapping`. We don't `import` it at
 * the top because every vitest worker boot would pay the ~5ms require
 * + ~2ms V8 parse cost even when no test ever throws. Loading it on
 * first error keeps no-error runs free. Uses `createRequire` because
 * `prepareStackTrace` is synchronous and can't `await import()`.
 */
const _require = createRequire(import.meta.url);
let _TraceMap;
let _originalPositionFor;
function ensureTraceMapping() {
  if (_originalPositionFor === undefined) {
    const tm = _require("@jridgewell/trace-mapping");
    _TraceMap = tm.TraceMap;
    _originalPositionFor = tm.originalPositionFor;
  }
}

// Resolved at module load. The plugin's `config()` hook returns
// `define: { __PRECOOKED_REMAP_ALL__: "true" }` when ANY precooked()
// instance opts in; vite's transform inlines that literal here at
// build time. When no instance opts in, the identifier remains
// undefined — the `typeof` guard handles both cases. The hot path
// then checks against this boolean const, not against
// `globalThis`/`process.env` per call.
const REMAP_ALL = typeof __PRECOOKED_REMAP_ALL__ !== "undefined" && __PRECOOKED_REMAP_ALL__;

// Hoist function references to local consts. Saves a property lookup
// on the global object per call. `_previousPrepare` is vite's
// vitest-worker interceptor (always installed in v1's vitest 4 target).
const _fileURLToPath = fileURLToPath;
const _previousPrepare = Error.prepareStackTrace;

// We deliberately don't call `process.setSourceMapsEnabled(true)` —
// that would make Node parse every module's sourcemap at compile time
// (huge cost on big precooked bundles). Lazy load here means the cost
// is only paid when an error actually fires.
const _sourceMapCache = new Map();

function loadSourceMap(file) {
  let entry = _sourceMapCache.get(file);
  if (entry !== undefined) {
    return entry;
  }
  entry = null;
  try {
    ensureTraceMapping();
    entry = new _TraceMap(readFileSync(file + ".map", "utf8"));
  } catch {
    // Map file missing / unreadable / invalid JSON — fall through to null.
  }
  _sourceMapCache.set(file, entry);
  return entry;
}

/**
 * Pure-delegator method names — implementation is `return this.cs[name]()`
 * for each. Attached programmatically below.
 */
const DELEGATED_METHODS = [
  "getFunctionName",
  "getMethodName",
  "getTypeName",
  "getEvalOrigin",
  "isNative",
  "isToplevel",
  "isEval",
  "isConstructor",
  "isAsync",
  "isPromiseAll",
  "getPromiseIndex",
];

/**
 * CallSite-shaped object exposing remapped position getters and
 * delegating everything else to the original CallSite. Vite's
 * `cloneCallSite` walks `Object.getOwnPropertyNames(Object.getPrototypeOf(frame))`
 * to copy methods, so methods MUST live on the prototype — own
 * properties wouldn't be visible to it. Receiver-typed methods like
 * `isNative()` forward to the original so V8's runtime `this`-check
 * is satisfied.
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
for (let i = 0; i < DELEGATED_METHODS.length; i++) {
  const name = DELEGATED_METHODS[i];
  _proto[name] = function () {
    return this.cs[name]();
  };
}

/**
 * Convert a `file://...` URL to a path. The native `fileURLToPath`
 * handles edge cases (Windows drive letters, percent-encoding); we
 * only call it when the value actually starts with `file://` so
 * plain absolute paths (which V8 sometimes produces) skip the call.
 *
 * Hand-rolled startsWith via charCodeAt — `String.prototype.startsWith`
 * has prototype-lookup overhead; the 7-char prefix check is fixed and
 * trivial inline.
 */
const toPath = (s) => {
  // Cheap prefix check: 'f' 'i' 'l' 'e' ':' '/' '/'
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

// Tiny per-error source-map cache. Almost every real stack has ≤2
// distinct precooked files, so the inline 2-slot cache (`f0`, `f1`)
// services the entire stack with no Map allocation. Map is created
// only when a third distinct file appears.
function SmCache() {
  this.f0 = undefined;
  this.sm0 = undefined;
  this.f1 = undefined;
  this.sm1 = undefined;
  this.spill = undefined;
}
SmCache.prototype.get = function (file) {
  if (file === this.f0) {
    return this.sm0;
  }
  if (file === this.f1) {
    return this.sm1;
  }
  if (this.spill !== undefined) {
    const hit = this.spill.get(file);
    if (hit !== undefined) {
      return hit;
    }
  }
  const sm = loadSourceMap(toPath(file));
  if (this.f0 === undefined) {
    this.f0 = file;
    this.sm0 = sm;
  } else if (this.f1 === undefined) {
    this.f1 = file;
    this.sm1 = sm;
  } else {
    (this.spill ??= new Map()).set(file, sm);
  }
  return sm;
};

// Two prepareStackTrace bodies, picked once at module load. The
// candidate predicate (REMAP_ALL: `file !== null`; targeted: suffix
// check) is inlined per body so V8 specializes both. Per-error
// allocation is just one SmCache; the `stack` clone is deferred until
// the first frame is actually rewritten.
const remapAllPrepare = (err, callSites) => {
  const len = callSites.length;
  let firstMatch = -1;
  for (let i = 0; i < len; i++) {
    if (callSites[i].getFileName() !== null) {
      firstMatch = i;
      break;
    }
  }
  if (firstMatch === -1) {
    return _previousPrepare(err, callSites);
  }
  let stack = callSites;
  const smCache = new SmCache();
  ensureTraceMapping();
  for (let i = firstMatch; i < len; i++) {
    const cs = callSites[i];
    const file = cs.getFileName();
    if (file === null) {
      continue;
    }
    const sm = smCache.get(file);
    if (sm === null) {
      continue;
    }
    // V8 reports 1-based line/col; trace-mapping uses 1-based line, 0-based
    // column natively, so column needs -1 in and the result.column is
    // already 0-based — we +1 it for the CallSite.
    const entry = _originalPositionFor(sm, { line: cs.getLineNumber(), column: cs.getColumnNumber() - 1 });
    if (entry.source === null) {
      continue;
    }
    if (stack === callSites) {
      stack = callSites.slice();
    }
    stack[i] = new CallSiteRemap(cs, entry.source, entry.line, entry.column + 1);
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
  const smCache = new SmCache();
  ensureTraceMapping();
  for (let i = firstMatch; i < len; i++) {
    const cs = callSites[i];
    const file = cs.getFileName();
    if (!file?.endsWith(".precook.mjs")) {
      continue;
    }
    const sm = smCache.get(file);
    if (sm === null) {
      continue;
    }
    const entry = _originalPositionFor(sm, { line: cs.getLineNumber(), column: cs.getColumnNumber() - 1 });
    if (entry.source === null) {
      continue;
    }
    if (stack === callSites) {
      stack = callSites.slice();
    }
    stack[i] = new CallSiteRemap(cs, entry.source, entry.line, entry.column + 1);
  }
  return _previousPrepare(err, stack);
};

// Idempotency guard: vitest may load this setup file more than once
// per worker (test isolation, watch reload). Without this, each load
// captures the *previous* wrapper as `_previousPrepare`, so every
// error walks N layers of remapping after N loads.
const _INSTALL_KEY = Symbol.for("vite-plugin-precooked.setup-source-maps");
if (!(_INSTALL_KEY in globalThis)) {
  globalThis[_INSTALL_KEY] = true;
  // NOTE: deliberately NOT calling `process.setSourceMapsEnabled(true)`.
  // That flag makes Node read+parse every module's sibling `.map` at
  // compile time, which dominates worker startup for big bundles (jsdom
  // is 6MB source / 15MB map — ~50ms per worker × N workers). We read
  // our own sibling `.map` files lazily on first error via `loadSourceMap`
  // — same correctness for `.precook.mjs` frames, zero cost when no
  // errors are thrown.
  Error.prepareStackTrace = REMAP_ALL ? remapAllPrepare : targetedPrepare;
}
