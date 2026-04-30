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
 * When `process.env.PRECOOKED_REMAP_ALL` is set (the plugin's
 * `remapAllSourceMaps` option), we drop the filename filter and
 * remap any frame whose file has a Node-known source map — useful
 * for third-party packages that ship sibling `.map` files.
 */
import { findSourceMap } from "node:module";
import { fileURLToPath } from "node:url";

// Vitest's regular worker path doesn't toggle Node's source-map
// support; vite installs its own `Error.prepareStackTrace` interceptor
// instead. We need Node's machinery active so `findSourceMap()` returns
// real entries for our externalized `.precook.mjs` files.
process.setSourceMapsEnabled?.(true);

// Mirrors PRECOOK_BUNDLE_FILE_RE_TAIL in src/index.ts.
const PRECOOK_FILE_RE = /\.[0-9a-f]{10}\.precook\.mjs$/;

// Read the opt-in env var ONCE at module load. Hot-path checks are
// against the boolean, not against process.env (~30× faster).
const REMAP_ALL = process.env.PRECOOKED_REMAP_ALL === "1";

// Hoist function references to local consts. Saves a property lookup
// on the global object per call.
const _findSourceMap = findSourceMap;
const _fileURLToPath = fileURLToPath;
const _previousPrepare = Error.prepareStackTrace;
const _hasPrevious = typeof _previousPrepare === "function";

/** Whether a frame's file IS one of ours (or, in REMAP_ALL mode, anything). */
const isCandidate = REMAP_ALL ? (file) => file !== null : (file) => file !== null && PRECOOK_FILE_RE.test(file);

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

/** Default-V8 fallback path. Hit only when no `previousPrepare` exists (vite always installs one in vitest workers, so this is dead code in practice — kept for robustness). */
const formatCallSite = (cs) => {
  const fn = cs.getFunctionName();
  const file = cs.getFileName() ?? "<anonymous>";
  const line = cs.getLineNumber() ?? 0;
  const col = cs.getColumnNumber() ?? 0;
  const where = `${file}:${line}:${col}`;
  return fn ? `    at ${fn} (${where})` : `    at ${where}`;
};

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

Error.prepareStackTrace = (err, callSites) => {
  const len = callSites.length;
  // Indexed for-loop instead of for…of (no iterator allocation).
  // Single pass: scan for the first matching frame, fall through to
  // pass-through if none found. Two-pass design (pre-scan + .map) is
  // slightly faster ONLY when the average match position is near the
  // end; for typical short stacks they're equivalent. Single-pass is
  // simpler and avoids the second .length read.
  let firstMatch = -1;
  for (let i = 0; i < len; i++) {
    const f = callSites[i].getFileName();
    if (isCandidate(f)) {
      firstMatch = i;
      break;
    }
  }

  let stack;
  if (firstMatch === -1) {
    // Common case: no precooked frames. Pass through unchanged.
    stack = callSites;
  } else {
    // Slow path: at least one matching frame. Allocate the new array
    // exactly once (.slice copies references, no per-element work),
    // then walk from `firstMatch` forward — earlier frames already
    // checked-and-rejected, no need to re-test.
    stack = callSites.slice();
    // Per-stack source-map cache: deep stacks often have the same
    // bundle file in multiple frames.
    const smCache = new Map();
    // First match: we already have its file (need to re-getFileName
    // because we didn't store it; that's one extra V8 call we accept
    // to keep the pre-scan loop tight).
    for (let i = firstMatch; i < len; i++) {
      const cs = callSites[i];
      const file = cs.getFileName();
      if (!isCandidate(file)) {
        continue;
      }
      let sm = smCache.get(file);
      if (sm === undefined) {
        sm = _findSourceMap(toPath(file)) ?? null;
        smCache.set(file, sm);
      }
      if (sm === null) {
        continue;
      }
      // V8 reports 1-based line/col; SourceMap.findEntry expects 0-based.
      const entry = sm.findEntry(cs.getLineNumber() - 1, cs.getColumnNumber() - 1);
      if (entry === undefined || entry.originalSource === undefined) {
        continue;
      }
      stack[i] = new CallSiteRemap(cs, entry.originalSource, entry.originalLine + 1, entry.originalColumn + 1);
    }
  }

  if (_hasPrevious) {
    return _previousPrepare(err, stack);
  }
  // No previous interceptor — fall back to default V8 formatting.
  const header = `${err.name || "Error"}: ${err.message || ""}`;
  let out = header;
  for (let i = 0; i < len; i++) {
    out += `\n${formatCallSite(stack[i])}`;
  }
  return out;
};
