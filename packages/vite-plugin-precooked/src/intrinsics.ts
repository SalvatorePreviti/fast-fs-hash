/**
 * Path-intrinsics preservation for fused bundles.
 *
 * When a package is bundled with `preservePaths: true`, every source file
 * that references `__dirname`, `__filename`, any `import.meta.*` form, or
 * bare `require` must behave as if it were still located at its original
 * on-disk path — not at the location of the output bundle. This module
 * implements that rewrite via three cooperating pieces:
 *
 *  1. **Define map** ({@link INTRINSICS_DEFINE}): handed to Rolldown's
 *     AST-aware `transform.define` pass so that every intrinsic reference
 *     becomes a property access on a per-file `__precook_meta` object.
 *     Rolldown's define pass is AST-aware, so strings, comments, and
 *     member accesses on unrelated objects are left alone. `require` is
 *     **not** in the define map — see step 3 below.
 *
 *  2. **Per-file banner** ({@link buildIntrinsicsBanner}): a single-line
 *     prefix prepended to each source file that declares `__precook_meta` by
 *     calling the runtime factory `__precook_defineMeta(<absolute-path>)`. The
 *     factory is injected once per output chunk via Rolldown's `intro`
 *     hook (see {@link intrinsicsRuntime}) — top-level function
 *     declarations are hoisted to the chunk scope, so the per-file banner
 *     can call it freely. The banner is one line with no newlines so
 *     every subsequent source line number is preserved literally in
 *     stack traces and sourcemaps.
 *
 *  3. **`require` shadowing**: ESM source files that reference `require`
 *     get an additional `var require=__precook_meta.require;` clause appended
 *     to the banner. This shadows the would-be-global `require` with a
 *     module-local binding for the rest of the file, so direct calls
 *     (`require("foo")`), property accesses (`require.resolve("foo")`),
 *     and dynamic uses (`const r = require; r("foo")`) all route through
 *     `__precook_meta.require` without any AST surgery. CJS source files keep
 *     their native `require` (Rolldown's CJS-to-ESM converter handles
 *     bundled `require("./sibling")` calls before this load hook runs;
 *     unbundled / dynamic calls fall through to the host's real `require`).
 *
 * `__precook_defineMeta` returns an object whose `dirname`, `url`, `resolve`,
 * and `require` members are lazy getters that swap themselves for data
 * properties on first access (`Object.defineProperty` self-overwrite).
 * Files that mention `__dirname` but never evaluate it at runtime (dead
 * code, tree-shaken branches) pay zero cost; files that do access an
 * intrinsic only pay the computation once per distinct source file URL.
 *
 * In ESM output the per-file object is `Object.create(import.meta)` so
 * that host-injected fields like `import.meta.env`, `import.meta.hot`,
 * and `import.meta.glob` transparently forward via the prototype chain.
 * `glob` is technically wrong here — it's a Vite compile-time macro
 * that would need to be rewritten at the caller's source location — but
 * forwarding it is the least-bad option: shadowing with a thrower would
 * break libraries that ship dead-code glob calls behind feature flags,
 * and a correct implementation would require Vite internals that are
 * not part of the public API. Fused packages should not use
 * `import.meta.glob`. In CJS output there is no host `import.meta`
 * analogue, so per-file objects are plain `{}` with own properties only.
 *
 * `resolve` falls back to `createRequire(url).resolve(spec)` for bare
 * specifiers that `new URL(spec, url)` cannot handle. `createRequire` is
 * cached in a chunk-level `Map` keyed by file URL, shared between
 * `resolve` and `require`, so each distinct source file pays at most one
 * `createRequire` call across the whole chunk lifetime.
 * @internal
 */

/**
 * Define map handed to Rolldown's AST-aware `transform.define` pass.
 *
 * The dotted `import.meta.*` entries and bare `import.meta` are both
 * listed so that direct uses (`import.meta.url` etc.) are rewritten to a
 * single property access rather than being routed through the rewritten
 * bare-meta path. Bare `import.meta` falls back to `__precook_meta` for any
 * usage that the dotted rules don't cover (destructuring, passing around
 * as a value, etc.).
 *
 * Bare `require` is deliberately **not** in this map for ESM source: the
 * define pass would rewrite every `require` identifier — including the
 * banner's own `var require=__precook_meta.require;` clause — creating
 * a self-referential `var __precook_meta.require=...` (syntax error).
 * For ESM source, the banner shadows `require` with a `var` declaration
 * (see {@link buildIntrinsicsBanner}).
 *
 * For CJS source we keep `require` bare (so rolldown's CJS-to-ESM static
 * resolution can still inline `require("./literal")` calls), but rewrite
 * the runtime-only forms (`require.resolve`, `require.cache`) here so
 * they anchor at the per-file URL via `__precook_require`. A previous
 * iteration shadowed `require` for any CJS file that used `require.resolve`,
 * which had the side effect of routing every `require("./literal")` in
 * that file through Node's runtime CJS loader — defeating rolldown's
 * static inlining and breaking jsdom's circular-CJS chain (see the
 * `cjs-runtime-require-shadow.test.ts` regression test).
 */
export const INTRINSICS_DEFINE: Readonly<Record<string, string>> = {
  __dirname: "__precook_meta.dirname",
  __filename: "__precook_meta.filename",
  "import.meta.dirname": "__precook_meta.dirname",
  "import.meta.filename": "__precook_meta.filename",
  "import.meta.url": "__precook_meta.url",
  "import.meta.resolve": "__precook_meta.resolve",
  "import.meta": "__precook_meta",
  "require.resolve": "__precook_require.resolve",
  "require.cache": "__precook_require.cache",
};

/**
 * Returns the single-line banner that declares `__precook_meta` for one
 * source file, or `null` if the file references no intrinsics.
 *
 * For ESM source (`.mjs` / `.mts` / `.js` with `"type":"module"`):
 *
 *     var __precook_meta=__precook_defineMeta("<absolute-file-path>",__precook_host_meta);
 *
 * `__precook_host_meta` is the chunk's own `import.meta`, captured once at
 * the top of the chunk by the runtime intro (see {@link intrinsicsRuntime}).
 * Forwarding it lets host-injected fields like `import.meta.env`,
 * `import.meta.hot`, and `import.meta.glob` flow through the prototype
 * chain into every per-file `__precook_meta` object. We deliberately do NOT
 * write `import.meta` directly in the banner: Rolldown's `transform.define`
 * pass would rewrite it to the placeholder identifier `__precook_meta` (the
 * same name we are declaring), creating a self-referential
 * `var __precook_meta=__precook_defineMeta(p,__precook_meta);` where the RHS is
 * `undefined` due to `var` hoisting.
 *
 * If the file also contains the identifier `require`, the banner appends
 * `var require=__precook_meta.require;` so that any subsequent `require(...)`
 * call (direct, dynamic, `require.resolve`, etc.) routes through the
 * per-file lazy `NodeRequire` instance without any AST rewriting. The
 * `var` declaration shadows any would-be-global `require` for the rest
 * of the module body — including `function`-scoped uses — and is hoisted
 * to the top of the module so the order of source lines doesn't matter.
 *
 * For CommonJS source (`.cjs` / `.cts` / `.js` without `"type":"module"`):
 *
 *     var __precook_meta=__precook_defineMeta("<absolute-file-path>");
 *
 * CJS source has no `import.meta` to pass, and CJS source keeps its
 * native `require` (Rolldown's CJS-to-ESM converter has already rewritten
 * bundled `require("./sibling")` calls to direct module references, so
 * only dynamic / unbundled `require` references remain — and those are
 * intentionally routed to the host environment's real `require`).
 *
 * Both forms concatenate to line 1 of the source with no newlines so
 * that all subsequent line numbers survive verbatim in stack traces and
 * sourcemaps. `__precook_defineMeta` itself is injected once per output chunk
 * via the bundler's `intro` hook (see {@link intrinsicsRuntime}),
 * so no `import` or `require` is needed to bring it into scope.
 *
 * Detection uses four native `String.prototype.includes` probes for
 * `__dirname`, `__filename`, `import.meta`, and `require`. Over-detection
 * in strings / comments is harmless: the banner is a function call whose
 * only effect is to construct a lazy meta object — unused, it costs one
 * `Object.create` at file evaluation time.
 */
export function buildIntrinsicsBanner(code: string, filePath: string, isCjs: boolean): string | null {
  // The runtime `require` forms (`require.resolve`, `require.cache`)
  // are substrings of `require` itself — short-circuit when no
  // `require` token is in the file. Same for `import.meta.*` etc:
  // detect the broader prefix first, then check the narrower variants
  // only when the prefix matched. Token order is by hit frequency (in
  // jsdom: `require` 91 % of files, others ~0 %), so the common file
  // exits as soon as we know we need a banner — no full re-scans for
  // the rare patterns.
  const hasRequireToken = code.includes("require");
  const hasImportMeta = code.includes("import.meta");
  const hasDirname = code.includes("__dirname");
  const hasFilename = code.includes("__filename");
  if (!hasRequireToken && !hasImportMeta && !hasDirname && !hasFilename) {
    return null;
  }

  // For ESM source, any `require` token needs the shadow because ESM
  // has no native `require`. (Already known from the broader probe.)
  const needsEsmRequireShadow = !isCjs && hasRequireToken;
  // Runtime forms (`.resolve` / `.cache`) need the per-file anchor
  // even in CJS — rolldown's CJS-to-ESM passes `__require` instead of
  // routing through our intrinsics. Only scan the narrower patterns
  // when `require` was found at all.
  const needsRuntimeRequire = hasRequireToken && (code.includes("require.resolve") || code.includes("require.cache"));

  const pathLit = JSON.stringify(filePath);
  let banner = "var __precook_meta=__precook_defineMeta(";
  banner += pathLit;
  banner += isCjs ? ");" : ",__precook_host_meta);";
  if (needsEsmRequireShadow) {
    banner += "var require=__precook_meta.require;";
  }
  if (needsRuntimeRequire) {
    banner += "var __precook_require=__precook_meta.require;";
  }
  return banner;
}

/**
 * Builds the runtime source injected at the top of every output chunk
 * via Rolldown's `intro` hook. Single string — one chunk, two runtimes
 * baked in (Node fast-path + browser fallbacks) chosen at runtime by
 * `globalThis.process.getBuiltinModule` presence.
 *
 * Design notes:
 *
 * - `dirname`, `url`, and `resolve` are **eager data properties** on
 *   the per-file meta object. Computing them is cheap (path.dirname,
 *   pathToFileURL, closure construction); a lazy-getter design saved
 *   nothing meaningful and would deopt every meta object as having
 *   accessors. Eager reads are plain data-prop loads, which V8 keeps
 *   fully monomorphic.
 *
 * - `require` is the **only lazy slot**. `createRequire(url)` is
 *   ~10-50 µs and a non-trivial allocation; files that never call
 *   require shouldn't pay it. Implemented inline as a self-overwriting
 *   getter — one site, no helper.
 *
 * - One module-scope `var` declaration with comma-separated
 *   initializers shaves the repeated `var` keyword. Intermediate
 *   `getBuiltinModule` lookups are inlined into the assignments that
 *   need them (each is used exactly once).
 *
 * - The single shared `__precook_browser_err` constant replaces two
 *   duplicate "feature unavailable in browser runtime" error messages.
 *
 * - Host-meta capture and the require cache: ESM chunks forward
 *   `import.meta` to per-file metas via prototype chain (preserves
 *   `import.meta.env`/`hot`/`glob`); the require cache keys
 *   NodeRequire instances by file URL.
 */
// Pre-minified ESM intrinsics runtime. Built once at module load —
// `intro` hook calls this string verbatim, no per-bundle branching,
// no closures. The runtime is browser-safe (no static `node:*`
// imports): in Node it picks up built-ins through
// `process.getBuiltinModule`, and in browser it falls back to
// lightweight path/url helpers while disabling `require`.
//
// Public-shape names (`__precook_*`) are deliberately kept intact so
// debug builds stay readable and per-file banners can refer to them.
// Internal locals (single chars) shave bytes from every chunk.
export const intrinsicsRuntime: string =
  // One `var` declaration. Each comma-separated assignment may read
  // earlier ones (left-to-right). Intermediate built-in module lookups
  // are inlined into the slot that uses them.
  "var __precook_gb=globalThis.process," +
  // __precook_gb collapses to either `process.getBuiltinModule` (in
  // Node, bound) or `null` (browser/older Node). Single function-vs-
  // null check below decides whether to use Node primitives or JS
  // fallbacks.
  '__precook_gb=__precook_gb&&typeof __precook_gb.getBuiltinModule==="function"?__precook_gb.getBuiltinModule.bind(__precook_gb):null,' +
  // node:module → createRequire (or undefined in browser).
  '__precook_createRequire=__precook_gb&&__precook_gb("node:module").createRequire,' +
  // node:url and node:path are read once each then inlined; the
  // intermediate locals would otherwise live for the chunk's lifetime
  // for zero benefit after init.
  '__precook_pathToFileURL=(__precook_gb&&__precook_gb("node:url").pathToFileURL)||(f=>{if(f.includes("://"))return{href:f};var p=f.replace(/\\\\/g,"/");if(p.length>2&&((p.charCodeAt(0)|32)-97)<26&&p.charCodeAt(1)===58&&p.charCodeAt(2)===47)p="/"+p;return{href:"file://"+encodeURI(p).replace(/[#?]/g,c=>c==="#"?"%23":"%3F")}}),' +
  '__precook_path_dirname=(__precook_gb&&__precook_gb("node:path").dirname)||(p=>{var s=p.replace(/\\\\/g,"/"),i=s.lastIndexOf("/");return i<0?".":i===0?"/":s.slice(0,i)}),' +
  // Host-meta capture: rolldown's `transform.define` doesn't reach
  // the `intro` string, so `import.meta` survives literally and per-
  // file banners forward this captured name.
  "__precook_host_meta=import.meta," +
  // Shared message for the two browser-unavailable throw sites below.
  '__precook_browser_err="vite-plugin-precooked: require/import.meta.resolve unavailable in browser runtime",' +
  // NodeRequire cache, keyed by file URL.
  "__precook_req_cache=new Map()," +
  "__precook_get_req=u=>{var r=__precook_req_cache.get(u);if(!r){r=__precook_createRequire(u);__precook_req_cache.set(u,r)}return r}," +
  // __precook_defineMeta(filePath f, hostMeta h):
  //   1. Per-file object whose prototype chains to the host meta.
  //   2. Eager data props (filename/url/dirname/resolve) — plain
  //      assignments keep V8 monomorphic.
  //   3. Single lazy slot: `require`. The getter self-overwrites to
  //      a plain data prop on first access.
  // `import.meta.glob`/`hot`/`env` flow through the prototype chain.
  "__precook_defineMeta=(f,h)=>{var o=h?Object.create(h):{},u=__precook_pathToFileURL(f).href;" +
  "o.filename=f;o.url=u;o.dirname=__precook_path_dirname(f);" +
  // resolve: try URL first, then createRequire fallback. Parameterless
  // `catch` shaves bytes. The result is a Node-style absolute path or
  // a bare `node:` specifier; the former is path→URL converted, the
  // latter passes through (matches `import.meta.resolve` semantics).
  "o.resolve=s=>{try{return new URL(s,u).href}catch{if(!__precook_createRequire)throw new Error(__precook_browser_err);" +
  'var r=__precook_get_req(u).resolve(s);return r.startsWith("node:")||r.includes("://")?r:__precook_pathToFileURL(r).href}};' +
  // require: lazy via self-overwriting getter. Method-shorthand `get(){…}`
  // (vs `get:function(){…}`) shaves 9 chars; needs a real method so
  // `this` binds dynamically to the meta object.
  // `configurable:1, enumerable:1` use the integer literal shorthand
  // (`1` minifies to one char; both are read by spec as truthy).
  'Object.defineProperty(o,"require",{configurable:1,enumerable:1,get(){if(!__precook_createRequire)throw new Error(__precook_browser_err);' +
  "var v=__precook_get_req(this.url);" +
  'Object.defineProperty(this,"require",{value:v,writable:1,configurable:1,enumerable:1});return v}});return o};';
