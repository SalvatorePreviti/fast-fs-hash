/**
 * Everything precooked runs INSIDE a worker: the stack-trace remap an artifact installs from its own
 * prologue, and the loader hooks a setup stub installs — see the `registerHooks` option.
 *
 * One module rather than two, because a worker that loads an artifact loads both halves anyway: one
 * resolve, read and compile instead of two, and a run that uses only one half pays a few KB of parse
 * for the other. Also published as `vite-plugin-precooked/runtime`, for code that loads an artifact
 * before setup files run — a custom vitest environment builds its window before them, so a stub cannot
 * get there first.
 *
 * Under vitest's isolation this is loaded once per TEST FILE, so its load cost is the design
 * constraint: no static imports (see below), nothing eager that a run may never need, and the native
 * addon reached only through a lazy `require` — a worker that throws nothing and loads no artifact
 * never pays the ~1.5ms to open it.
 */

/**
 * Builtins through `process.getBuiltinModule`, never `import`: an ESM import of a builtin still builds
 * and links a synthetic module record, which measured 83µs per load for the four this file needs,
 * against ~0 for a property read on a module node has already loaded. Node 22.3+, and this package's
 * floor is 22.21.
 *
 * The rest are read where they are used, so a worker that never reads a manifest never loads `node:fs`
 * at all — 1.35ms if it is the one to load it.
 */
const { fileURLToPath } = process.getBuiltinModule("node:url");

/**
 * Where the plugin publishes what a worker cannot be told any other way — see `publishWorkerManifest`.
 * Files, so a bundle built lazily mid-run can still appear in one; the environment carries only their
 * paths, which are fixed before the first worker spawns. Empty means the consumer left `registerHooks`
 * off, so nothing below installs.
 *
 * A JSON array, because a process can run several handles — and several vitest projects — at once, and
 * each worker must see exactly the ones its own project configured. The union is composed by the
 * plugin, where the project is known.
 *
 * JSON rather than a `PATH`-style list: `:` and `;` are both legal in a POSIX path, and the one
 * character that is not — NUL — cannot travel in an environment variable at all (node truncates it on
 * assignment and refuses to spawn with it). Enumerating one variable per handle instead cost 125µs of
 * every worker's boot, to read 87 keys and keep one.
 */
const MANIFESTS = parseManifests(process.env.__PRECOOKED_MANIFEST);

function parseManifests(raw) {
  try {
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Loader hooks: shared artifact text, and node's own resolution of a precooked specifier.
// ---------------------------------------------------------------------------

/**
 * Module-level, so it is per THREAD rather than per test file: vitest resets its module registry
 * between test files but node's is untouched, and this file is external to vite. Without that, a run
 * would chain one hook per test file and every module load would walk all of them.
 */
let _installed = false;

/**
 * The addon's loader caches — a file's text, and where a specifier resolved to — or `undefined` until
 * something has needed one. Lazy, so a worker that loads no artifact and resolves nothing bare never
 * pays the ~1.5ms to open the addon; one module for both, since a worker that needs either needs it
 * early and a second `require` would be paid on the same boot path.
 */
let _cache;
let _cacheLoading = false;

/**
 * `undefined` until it has been tried and while it is being tried, `null` when there is no addon to
 * open, the module otherwise — so every caller has one truthiness test and no path throws.
 *
 * The re-entrancy is not hypothetical: requiring this module resolves a bare specifier, which lands in
 * the resolve hook below, which asks for this module. The flag is what makes that inner ask answer
 * "not yet" instead of recursing until the stack ends.
 */
const loaderCache = () => {
  if (_cache === undefined && !_cacheLoading) {
    _cacheLoading = true;
    try {
      _cache = requirePrecooked("fast-fs-hash/loader-cache");
    } catch {
      // No addon, or unloadable: node doing the read and the resolve itself is the whole fallback.
      _cache = null;
    } finally {
      _cacheLoading = false;
    }
  }
  return _cache;
};

/**
 * Whether `node_modules` text is shared, and the extra `file://` prefixes that are — from the manifest,
 * so a consumer's `shareSourceText` reaches the worker. Defaults apply when no manifest names it, which
 * is the hook installed by hand with `registerHooks` off.
 */
let _shareNodeModules = true;
let _sharePaths = [];

/** V8 copies a string this short instead of sharing it, so the read would repeat with nothing to show. */
const SHARE_MIN_BYTES = 4096;
/** See `sharedSourceTextSync`: a file nothing has touched for this long cannot be racing its own mtime. */
const SHARE_MIN_AGE_MS = 2000;

/**
 * Is this file worth serving from the shared buffer? Only what node loads ITSELF gets here — anything
 * vite transforms is fetched over vitest's RPC and never meets a loader hook.
 *
 * `format` decides first: node has already worked out what this file is, and taking over the load
 * without it would mean guessing CJS-vs-ESM, which is the one thing that turns a slow load into a
 * broken one. A `.node` addon is `dlopen`ed rather than read, so it is never text.
 */
const isShareable = (url, format) => {
  if (format !== "module" && format !== "commonjs" && format !== "json") {
    return false;
  }
  if (url.endsWith(".node")) {
    return false;
  }
  if (_shareNodeModules && url.includes("/node_modules/")) {
    return true;
  }
  for (let i = 0; i < _sharePaths.length; i++) {
    const prefix = _sharePaths[i];
    // A directory prefix must stop at a separator, or `/pkg` would claim `/pkg-other`. Equality covers
    // a prefix naming one file.
    if (
      url.length === prefix.length ? url === prefix : url.charCodeAt(prefix.length) === 47 && url.startsWith(prefix)
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Node reads a module's text per worker and V8 keeps it for as long as the module lives, so a 2.9 MB
 * `.precook.mjs` costs 5.76 MB of heap in every one of them, and the ~1 MB of `node_modules` a vitest
 * worker loads before it runs a line of test costs ~1 ms and ~1.3 MB more. This serves both from one
 * process-wide buffer instead.
 */
const _load = (url, context, nextLoad) => {
  // Only a file has text to share: `node:`, `data:` and the rest go straight through.
  if (url.charCodeAt(0) !== 102 /* f */ || !url.startsWith("file:")) {
    return nextLoad(url, context);
  }
  // Vitest appends `?vitest=<timestamp>` to externalized URLs to bust node's ESM cache on reload, so
  // matching the raw URL would quietly never fire in the one environment this exists for.
  const q = url.indexOf("?", 7);
  const file = q === -1 ? url : url.slice(0, q);
  const artifact = file.endsWith(".precook.mjs");
  if (!artifact && !isShareable(file, context.format)) {
    return nextLoad(url, context);
  }
  let source;
  const cache = loaderCache();
  if (cache != null) {
    // No guards for an artifact: its NAME carries its content hash, so the cache key cannot go stale,
    // and the workers that start right after a build are exactly the ones this exists for.
    const shared = cache.sharedSourceTextSync;
    source = artifact ? shared(fileURLToPath(file)) : shared(fileURLToPath(file), SHARE_MIN_BYTES, SHARE_MIN_AGE_MS);
  }
  if (source === undefined) {
    return nextLoad(url, context);
  }
  // The format node had already decided, never one of ours — except for an artifact, which we emitted.
  return { format: artifact ? "module" : context.format, source, shortCircuit: true };
};

/**
 * `require` from this file, for the addon's worker-side subpaths. Built on demand and not kept: both
 * callers memoize what they took from it, so a second one only happens on a path that failed.
 */
const requirePrecooked = (specifier) =>
  process.getBuiltinModule("node:module").createRequire(import.meta.url)(specifier);

/** Specifier -> node-entry URL, and the package roots to watch, merged from {@link MANIFESTS}. */
let _entries;
let _roots = [];
/** Last text seen per manifest, which is also the change detector — see {@link readManifest}. */
const _texts = new Array(MANIFESTS.length);
/** Specifiers already known absent, and packages already reported — neither survives a reload. */
const _absent = new Set();
const _warned = new Set();

/**
 * A manifest's text. Through the shared buffer the artifacts already come from — one read per PROCESS
 * rather than per thread — but only once something else has opened the addon, which the first artifact
 * does: a 200-byte file is not worth a `dlopen` of its own, and this runs at install, before any.
 *
 * `undefined` means missing or unreadable: the first build has not finished, so there is nothing of it
 * to redirect or claim yet.
 */
function readManifest(file) {
  if (_cache != null) {
    return _cache.sharedSourceTextSync(file);
  }
  try {
    return process.getBuiltinModule("node:fs").readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Re-read the manifests if any changed, and report whether one did — so a specifier nothing precooks
 * costs one text lookup per resolution that missed, not a parse.
 *
 * Compared by text rather than by mtime: the read is shared and already done by the time we could have
 * asked, and identical bytes mean identical maps however the file got there.
 */
function loadManifest() {
  let changed = _entries === undefined;
  for (let i = 0; i < MANIFESTS.length; i++) {
    const text = readManifest(MANIFESTS[i]);
    if (text !== _texts[i]) {
      _texts[i] = text;
      changed = true;
    }
  }
  if (!changed) {
    return false;
  }
  const entries = new Map();
  // By directory, because two handles can claim the same package: a duplicate would warn once per copy
  // of the claim, and the whole contract is once per package.
  const roots = new Map();
  // Permissive across manifests, as the writer already is across handles: sharing text changes who owns
  // the bytes, not what they are, so there is nothing for a sibling to be harmed by.
  let shareNodeModules = false;
  // Restrictive where the text flags are permissive, as the writer already is across handles: `rc` is an
  // opt-out of a stale resolution surviving an install, and this worker gets one answer for every manifest.
  let shareResolutions = true;
  let sawShare = false;
  const sharePaths = new Set();
  for (let i = 0; i < MANIFESTS.length; i++) {
    if (_texts[i] === undefined) {
      continue;
    }
    try {
      const json = JSON.parse(_texts[i]);
      const share = json.share;
      if (share !== undefined) {
        sawShare = true;
        shareNodeModules ||= share.nm;
        shareResolutions &&= share.rc;
        for (const p of share.paths) {
          sharePaths.add(p);
        }
      }
      // Already `file://` URLs, like the roots beside them: the manifest is written per run and read
      // by one, so resolving them here would only buy `node:path` and `node:url` back.
      for (const [specifier, url] of Object.entries(json.entries)) {
        entries.set(specifier, url);
      }
      for (const [rootDir, specifier] of json.roots) {
        if (!_warned.has(specifier)) {
          roots.set(rootDir, specifier);
        }
      }
    } catch {
      // Half-written: skip it this round and pick it up when its text changes again.
    }
  }
  _entries = entries;
  _roots = [...roots];
  // Only when a manifest actually said, so a run whose manifests are all half-written keeps the
  // defaults rather than silently turning sharing off for the rest of the worker's life.
  if (sawShare) {
    _shareNodeModules = shareNodeModules;
    _shareResolutions = shareResolutions;
    _sharePaths = [...sharePaths];
  }
  _absent.clear();
  return true;
}

/**
 * The artifact's node entry for `specifier`, so a `require` from a module vite externalised lands on
 * the very file vite serves the rest of the graph — one instance, guaranteed by node's own module
 * cache rather than by matching two resolvers against each other.
 */
function lookupRedirect(specifier) {
  if (_absent.has(specifier)) {
    return undefined;
  }
  if (_entries === undefined) {
    loadManifest();
  }
  let hit = _entries.get(specifier);
  if (hit === undefined && loadManifest()) {
    hit = _entries.get(specifier);
  }
  if (hit === undefined) {
    _absent.add(specifier);
  }
  return hit;
}

/**
 * Bare, so worth asking about: a builtin, a path or a URL is never a precooked specifier. One `:`
 * test covers `node:` too — a prefix check in front of it only re-scanned what this already answers.
 */
function isBareSpecifier(s) {
  const c = s.charCodeAt(0);
  return c !== 46 /* . */ && c !== 47 /* / */ && c !== 35 /* # */ && !s.includes(":");
}

/** Whether resolutions are memoized process-wide — from the manifest, like the sharing above. */
let _shareResolutions = true;

/**
 * The name this plugin's resolutions live under, and the object that OWNS them: the entries are strong
 * — outliving the isolate that computed one is the whole point — so the namespace is what a worker
 * holds, and the map is freed once every worker that opened it has gone.
 *
 * The name is the key SCHEME, not this instance: two copies of this package compose keys identically
 * and should share, and anything that changes what a key means has to change this string with it.
 *
 * The PLUGIN opens the same name in the parent process, which is what keeps these entries alive between
 * workers — see `publishWorkerManifest`. Without that holder the last worker to exit frees them, and
 * every worker refills a cache nobody ever reads from.
 */
const RESOLUTIONS_NAME = "vite-plugin-precooked:node-resolve:1";
let _resolutions;

const resolutions = () => {
  if (_resolutions === undefined) {
    const cache = loaderCache();
    // `undefined` is "still opening", not "absent": the load hook opens the addon, and a resolve during
    // that require reaches here first — memoizing it would answer "no cache" for the thread's whole life.
    if (cache === undefined) {
      return null;
    }
    _resolutions = cache === null ? null : cache.sharedResolutions(RESOLUTIONS_NAME);
  }
  return _resolutions;
};

/**
 * The key a resolution is memoized under, or `undefined` when this one must not be.
 *
 * Everything the answer depends on has to be in it: node resolves from the importer's DIRECTORY (the
 * `node_modules` walk, `imports`, `browser`, self-reference all start there), so every file in a package
 * asks the same question and shares one entry — and the conditions decide which half of a dual package
 * it lands on.
 *
 * Skipped without a parent, which is an entry point resolved against the cwd and happens once, and
 * whenever import attributes are present: they change what the specifier means, and there is no reason
 * to model that for the handful of loads that carry one.
 */
const resolutionKey = (specifier, context) => {
  if (!_shareResolutions) {
    return undefined;
  }
  const parent = context.parentURL;
  if (parent === undefined) {
    return undefined;
  }
  const attributes = context.importAttributes;
  if (attributes !== undefined) {
    for (const _ in attributes) {
      return undefined;
    }
  }
  const conditions = context.conditions;
  return `${specifier}\0${parent.slice(0, parent.lastIndexOf("/") + 1)}\0${conditions === undefined ? "" : conditions.join(",")}`;
};

/**
 * Warn once per package when node resolves a module to a file *inside* a precooked package. That is a
 * second instance of it — the artifact is the first — and nothing else reports it: both copies work,
 * so only their module-level state diverges, silently and far from here.
 *
 * Only reached when a redirect was not available — {@link lookupRedirect} fixes the ones it can. The
 * residual case is a bundle whose first build has not finished when something outside vite's graph
 * requires it, since the manifest names an entry only once it exists.
 */
function checkSecondInstance(url, parentURL) {
  for (let i = 0; i < _roots.length; i++) {
    const [dir, specifier] = _roots[i];
    // A package reaching its own file is not a second instance of itself — that is `preservePaths`
    // working, a bundled `require("./sibling")` resolving from where the source really lives. Only an
    // OUTSIDER reaching in has two copies, and only there is "fix it where the importer resolves"
    // advice anyone can act on.
    if (!url.startsWith(dir) || parentURL?.startsWith(dir)) {
      continue;
    }
    // Dropped, not just reported: one warning names the problem, and an emptied list costs nothing.
    // `_warned` outlives the splice so a manifest reload cannot resurrect it.
    _roots.splice(i, 1);
    _warned.add(specifier);
    process.emitWarning(
      `node loaded ${url} directly, but ${specifier} is precooked — this graph has two instances of it,` +
        ` and any module-level state in it is now split.${parentURL ? `\n  Reached from: ${parentURL}` : ""}` +
        `\n  Fix it where the importer resolves: point it at an ESM build so vite owns it, or precook it too.`,
      "PrecookedTwoInstances",
    );
    return;
  }
}

/** Install the loader hooks for this thread — idempotent, and per thread because the hooks are. */
export function installPrecookedHooks() {
  if (_installed) {
    return;
  }
  _installed = true;
  const registerHooks = process.getBuiltinModule("node:module").registerHooks;
  if (MANIFESTS.length === 0) {
    registerHooks({ load: _load });
    return;
  }
  // Read once up front, not on first use: a module reached by PATH never asks for a redirect, and the
  // roots have to be in place before it — that path is precisely the second instance being reported.
  loadManifest();
  // `resolve`, not `load`: it is the hook that can redirect at all, and the only one carrying the
  // importer — which is what makes the fall-through warning actionable.
  registerHooks({
    load: _load,
    resolve: (specifier, context, nextResolve) => {
      let key;
      if (isBareSpecifier(specifier)) {
        const redirect = lookupRedirect(specifier);
        if (redirect !== undefined) {
          return { url: redirect, shortCircuit: true };
        }
        key = resolutionKey(specifier, context);
        const shared = key === undefined ? null : resolutions();
        if (shared != null) {
          const hit = shared.get(key);
          if (hit !== undefined) {
            // Still reported: a cache hit is the same resolution, so it can be the same second
            // instance — skipping the check would make the warning depend on which worker ran first.
            if (_roots.length > 0) {
              checkSecondInstance(hit, context.parentURL);
            }
            return { url: hit, shortCircuit: true };
          }
        }
      }
      const resolved = nextResolve(specifier, context);
      const url = resolved.url;
      // `file:` only: a builtin or a `data:` URL has nothing to stat, and validating the answer is the
      // whole reason this is safe to keep across isolates.
      if (key !== undefined && url.charCodeAt(0) === 102 /* f */ && url.startsWith("file:")) {
        const shared = resolutions();
        if (shared != null) {
          shared.set(key, url, fileURLToPath(url));
        }
      }
      if (_roots.length > 0) {
        checkSecondInstance(url, context.parentURL);
      }
      return resolved;
    },
  });
}

// ---------------------------------------------------------------------------
// Stack-trace remap. Vitest's `Error.prepareStackTrace` interceptor only remaps modules in vite's
// graph; our `.precook.mjs` bundles load natively (file:// URLs) outside it, so throws would show
// bundled coordinates. We wrap the interceptor to remap `.precook.mjs` frames (all frames in
// `all-external` mode).
// ---------------------------------------------------------------------------

/**
 * Lazy `fast-fs-hash` — reaching it at load would cost every worker even when nothing throws, and
 * `prepareStackTrace` is sync, so it has to be a `require` rather than an `import()`.
 *
 * The `/source-map` subpath, not the index: it exists precisely so this caller doesn't parse the whole
 * package (~2ms) on the first throw.
 */
let _SourceMap;

const reqSourceMap = () => {
  const result = requirePrecooked("fast-fs-hash/source-map").SourceMap;
  _SourceMap = result;
  return result;
};

/** Query out-slot: [sourceIndex, sourceLine, sourceColumn, nameIndex]. Allocated
 *  on the first remap and reused after — the native lookup can't re-enter JS, so
 *  nothing can observe a partial write. */
let _out;

// V8's default `Error.prepareStackTrace` output when no prior formatter exists.
function _defaultPrepare(err, callSites) {
  let out = `${err.name || "Error"}: ${err.message || ""}`;
  for (let i = 0, len = callSites.length; i < len; ++i) {
    out += `\n    at ${callSites[i]}`;
  }
  return out;
}

/**
 * vite's vitest-worker interceptor, captured at INSTALL rather than at load: this module is imported by
 * a setup stub as well as by an artifact, and the stub runs early enough that vitest may not have
 * installed its own formatter yet — capturing then would drop it and lose the remap of test-file
 * frames. `undefined` until installed, since the two halves of this file install independently.
 */
let _previousPrepare;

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
    return fileURLToPath(s);
  }
  return s;
};

/** node's CommonJS module table (`require.cache`), taken at the first frame that asks. */
let _cjsCache;

/** A frame worth probing for a map under `all-external`: a file node itself loaded, as a `file:` URL (native ESM),
 *  a path in `require.cache` (native CJS), or a CJS module's own top level, called by node's loader (one that throws
 *  there has left the cache by the time its stack is formatted). Any other plain path is code a runner evaluated
 *  under its file's name (vitest's `vm.runInThisContext`): its positions are the transformed text's, so the file's
 *  own map would misplace them, and the runner remaps them itself. `node:` internals are none of these. */
const isRemappable = (file, callSites, i) => {
  if (file == null) {
    return false;
  }
  if (file.charCodeAt(0) === 102 /* f */ && file.startsWith("file:")) {
    return true;
  }
  _cjsCache ??= process.getBuiltinModule("node:module").createRequire(import.meta.url).cache;
  return _cjsCache[file] !== undefined || callSites[i + 1]?.getFileName() === "node:internal/modules/cjs/loader";
};

/** The targeted mode's candidate: our own artifacts, which are the only frames that carry a map. */
const isArtifact = (file) => file?.endsWith(".precook.mjs");

/**
 * Which frames to probe, chosen once at install — one body rather than two specialized ones. The
 * duplicate cost bytes in every worker's parse to save a call on a path that only runs once a test
 * has already thrown.
 */
let _isCandidate = isArtifact;

/**
 * Remap the frames that carry a source map, then hand the stack to whoever formatted it before us.
 * The array is copied only once something actually remapped, so a stack with no candidate frame is
 * passed through untouched.
 */
const _prepare = (err, callSites) => {
  let stack = callSites;
  for (let i = 0, len = callSites.length; i < len; i++) {
    const cs = callSites[i];
    const file = cs.getFileName();
    if (!_isCandidate(file, callSites, i)) {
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
  if (remapAll) {
    _isCandidate = isRemappable;
  }
  _previousPrepare = Error.prepareStackTrace ?? _defaultPrepare;
  Error.prepareStackTrace = _prepare;
}

// On import, not from a call in the stub: vite's SSR transform hoists a stub's imports above its
// statements, so a call would run once the artifact had already been fetched. Gated, so an artifact's
// prologue importing this module for the remap alone installs no hooks the consumer did not ask for.
if (MANIFESTS.length > 0) {
  installPrecookedHooks();
  enableWorkerCompileCache();
}

/**
 * Node's compile cache for this process, in node's own folder, unless already on (`NODE_COMPILE_CACHE`) or off
 * (`NODE_DISABLE_COMPILE_CACHE`): every worker then reads the artifacts' compiled code instead of compiling them.
 */
function enableWorkerCompileCache() {
  const mod = process.getBuiltinModule("node:module");
  if (typeof mod.enableCompileCache === "function" && mod.getCompileCacheDir() === undefined) {
    mod.enableCompileCache();
  }
}

// ---------------------------------------------------------------------------
// Runtime sources: a module whose text is read and run when the artifact runs, not built into it.
// ---------------------------------------------------------------------------

/** A runtime source in TypeScript or JSX. */
const _TYPED_SOURCE_RE = /\.(?:[cm]?tsx?|jsx)$/;

/** rolldown's TypeScript and JSX compiler, loaded by the prologue for the CommonJS runtime sources, which run synchronously. */
let _transformSync;

/** Each prepared ES module's compiled body, by file. */
const _runtimeSources = new Map();

const _RUNNER_PARAMS = [
  "__vite_ssr_exports__",
  "__vite_ssr_import__",
  "__vite_ssr_dynamic_import__",
  "__vite_ssr_exportAll__",
  "__vite_ssr_import_meta__",
];

/**
 * Compile each ES module's current text, awaited by the artifact before any of its code runs: the
 * module-runner transform is asynchronous, and a module must then run synchronously where the bundle put it.
 * @internal
 */
export async function precookedPrepareRuntimeSources(files) {
  const { moduleRunnerTransform, transformSync } = await import("rolldown/experimental");
  _transformSync = transformSync;
  const { readFileSync } = process.getBuiltinModule("node:fs");
  const { compileFunction } = process.getBuiltinModule("node:vm");
  await Promise.all(
    files.map(async (file) => {
      const text = readFileSync(file, "utf8");
      // TypeScript and JSX compiled first, as the build did: the module-runner transform takes JavaScript only.
      const result = await moduleRunnerTransform(
        file,
        _TYPED_SOURCE_RE.test(file) ? transformSync(file, text).code : text,
      );
      // Static imports are handed over evaluated, so none waits: the module runs in one synchronous step.
      const code = result.code.replaceAll("await __vite_ssr_import__(", "__vite_ssr_import__(");
      _runtimeSources.set(file, compileFunction(code, _RUNNER_PARAMS, { filename: file }));
    }),
  );
}

/** Run a prepared ES module, its static imports `deps[specifier]()`; returns its exports, live. @internal */
export function precookedRunEsm(file, deps) {
  const exports = Object.defineProperty({}, "__esModule", { value: true });
  const exportAll = (ns) => {
    for (const key of Object.keys(ns)) {
      if (key !== "default" && !Object.hasOwn(exports, key)) {
        Object.defineProperty(exports, key, { enumerable: true, get: () => ns[key] });
      }
    }
  };
  const { pathToFileURL } = process.getBuiltinModule("node:url");
  const { dirname } = process.getBuiltinModule("node:path");
  const meta = { url: pathToFileURL(file).href, filename: file, dirname: dirname(file) };
  _runtimeSources.get(file)(
    exports,
    (spec) => deps[spec](),
    (spec) => import(/* @vite-ignore */ spec),
    exportAll,
    meta,
  );
  return exports;
}

/** Run a CommonJS file's current text into the bundle's own `module`, its requires `deps[specifier]()`. @internal */
export function precookedRunCjs(file, deps, module) {
  const { readFileSync } = process.getBuiltinModule("node:fs");
  const nativeRequire = process.getBuiltinModule("node:module").createRequire(file);
  const { compileFunction } = process.getBuiltinModule("node:vm");
  const { dirname } = process.getBuiltinModule("node:path");
  const text = readFileSync(file, "utf8");
  const code = _TYPED_SOURCE_RE.test(file) ? _transformSync(file, text).code : text;
  const fn = compileFunction(code, ["exports", "require", "module", "__filename", "__dirname"], {
    filename: file,
  });
  const require = (spec) => (Object.hasOwn(deps, spec) ? deps[spec]() : nativeRequire(spec));
  fn.call(module.exports, module.exports, require, module, file, dirname(file));
}
