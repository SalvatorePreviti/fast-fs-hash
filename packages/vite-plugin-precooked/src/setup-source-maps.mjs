/**
 * Vitest worker setup, added to `test.setupFiles` by the plugin's `config` hook.
 * Vitest's `Error.prepareStackTrace` interceptor only remaps modules in vite's
 * graph; our `.precook.mjs` bundles load natively (file:// URLs) outside it, so
 * throws would show bundled coordinates. We wrap the interceptor to remap
 * `.precook.mjs` frames (all frames when `__PRECOOKED_REMAP_ALL__`).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Lazy `@jridgewell/trace-mapping` — a top-level import costs every worker boot
 * ~7ms even when nothing throws. `createRequire` because `prepareStackTrace` is
 * sync and can't `await import()`.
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

// Inlined by vite's `define` when any precooked() instance opts in; the `typeof`
// guard handles the unset case. Checked once here, not per call.
const REMAP_ALL = typeof __PRECOOKED_REMAP_ALL__ !== "undefined" && __PRECOOKED_REMAP_ALL__;

// Hoisted to locals to skip a global lookup per error. `_previousPrepare` is
// vite's vitest-worker interceptor — but it is `undefined` if our setup runs
// before that interceptor is installed (not guaranteed across the vitest
// 2.1.9→4.x matrix), so calling it unguarded would TypeError on every stack.
const _fileURLToPath = fileURLToPath;
const _previousPrepare = Error.prepareStackTrace;

// V8's default `Error.prepareStackTrace` output when no prior formatter exists.
function _defaultPrepare(err, callSites) {
  let out = `${err.name || "Error"}: ${err.message || ""}`;
  for (let i = 0, len = callSites.length; i < len; ++i) {
    out += `\n    at ${callSites[i]}`;
  }
  return out;
}

function _callPrevious(err, callSites) {
  return (_previousPrepare ?? _defaultPrepare)(err, callSites);
}

// Map `sources` are emitted RELATIVE to the bundle/.map directory, so across
// filesystem branches they read as `../../../../Users/...`. Resolve them back to
// an absolute path against the bundle dir so tools (vitest, devtools) show a
// clean location; URL-form sources are left untouched.
function resolveSource(bundleFile, source) {
  if (source.length === 0 || source.includes("://")) {
    return source;
  }
  return resolvePath(dirname(toPath(bundleFile)), source);
}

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

/** CallSite methods with no position remap — forwarded to the original. */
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
for (let i = 0; i < DELEGATED_METHODS.length; i++) {
  const name = DELEGATED_METHODS[i];
  _proto[name] = function () {
    return this.cs[name]();
  };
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

// Per-error 2-slot inline cache — real stacks touch ≤2 precooked files; the Map
// spill is allocated only when a third appears.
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

// Two bodies chosen once at load so V8 specializes each; the candidate predicate
// (REMAP_ALL vs `.precook.mjs` suffix) is inlined per body.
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
    return _callPrevious(err, callSites);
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
    stack[i] = new CallSiteRemap(cs, resolveSource(file, entry.source), entry.line, entry.column + 1);
  }
  return _callPrevious(err, stack);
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
    return _callPrevious(err, callSites);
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
    stack[i] = new CallSiteRemap(cs, resolveSource(file, entry.source), entry.line, entry.column + 1);
  }
  return _callPrevious(err, stack);
};

// Idempotency guard: vitest may load this setup >1× per worker (isolation, watch
// reload); without it each load captures the prior wrapper and errors walk N
// remap layers.
const _INSTALL_KEY = Symbol.for("vite-plugin-precooked.setup-source-maps");
if (!(_INSTALL_KEY in globalThis)) {
  globalThis[_INSTALL_KEY] = true;
  // Deliberately NOT `process.setSourceMapsEnabled(true)`: it parses every
  // module's sibling `.map` at compile time (~50ms/worker for big bundles like
  // jsdom's 15MB map). We read our own `.map` lazily on first error instead.
  Error.prepareStackTrace = REMAP_ALL ? remapAllPrepare : targetedPrepare;
}
