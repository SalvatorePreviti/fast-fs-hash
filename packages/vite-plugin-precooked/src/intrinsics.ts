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
 *     hook (see {@link buildIntrinsicsRuntime}) — top-level function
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
 * the top of the chunk by the runtime intro (see {@link buildIntrinsicsRuntime}).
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
 * via the bundler's `intro` hook (see {@link buildIntrinsicsRuntime}),
 * so no `import` or `require` is needed to bring it into scope.
 *
 * Detection uses four native `String.prototype.includes` probes for
 * `__dirname`, `__filename`, `import.meta`, and `require`. Over-detection
 * in strings / comments is harmless: the banner is a function call whose
 * only effect is to construct a lazy meta object — unused, it costs one
 * `Object.create` at file evaluation time.
 */
export function buildIntrinsicsBanner(code: string, filePath: string, isCjs: boolean): string | null {
  const hasDirname = code.includes("__dirname");
  const hasFilename = code.includes("__filename");
  const hasImportMeta = code.includes("import.meta");
  // For ESM source, shadow bare `require` if the file uses any `require`.
  // ESM has no native `require`, so a bare token must be routed through
  // `__precook_meta.require`.
  const needsEsmRequireShadow = !isCjs && code.includes("require");
  // For both CJS and ESM, the runtime forms of `require` (`require.resolve`,
  // `require.cache`) need to anchor at the per-file URL — and they are
  // rewritten via `transform.define` to `__precook_require.{resolve,cache}`.
  // The banner declares `__precook_require` on demand. Crucially, the name
  // is NOT `require` so it does not shadow the bare `require` token used
  // by static `require("./literal")` calls (which rolldown's CJS-to-ESM
  // statically inlines).
  const needsRuntimeRequire = code.includes("require.resolve") || code.includes("require.cache");
  if (!hasDirname && !hasFilename && !hasImportMeta && !needsEsmRequireShadow && !needsRuntimeRequire) {
    return null;
  }
  const pathLit = JSON.stringify(filePath);
  let banner = isCjs
    ? `var __precook_meta=__precook_defineMeta(${pathLit});`
    : `var __precook_meta=__precook_defineMeta(${pathLit},__precook_host_meta);`;
  if (needsEsmRequireShadow) {
    banner += `var require=__precook_meta.require;`;
  }
  if (needsRuntimeRequire) {
    banner += `var __precook_require=__precook_meta.require;`;
  }
  return banner;
}

/** Shared `__precook_lazy` helper source (identical across all runtime variants). */
const LAZY_HELPER = `function __precook_lazy(o,k,v){Object.defineProperty(o,k,{value:v,writable:true,configurable:true,enumerable:true});return v}`;

/**
 * Builds the runtime source for a given `(output format, target platform)`
 * combination, intended to be injected at the top of every output chunk
 * via Rolldown's `intro` hook. Four variants are possible:
 *
 *  - **Node + ESM output**: `import ... from "node:module"`. Note that
 *    when emitted via `intro`, this `import` declaration ends up inside
 *    the chunk body — that's allowed in modern engines as long as it's
 *    at the top level, which `intro`'s positioning guarantees.
 *  - **Node + CJS output**: `const ... = require("node:module")`.
 *  - **Browser + ESM output**: no `node:module`, `resolve` is URL-only.
 *  - **Browser + CJS output**: no `node:module`, `resolve` is URL-only.
 *
 * Every per-file object prototype-chains to the caller's own chunk
 * `import.meta` (passed as the second argument to `__precook_defineMeta`) so
 * host-injected fields like `import.meta.env`, `import.meta.hot`, and
 * `import.meta.glob` transparently forward — even across code-split
 * chunks where each chunk has its own `import.meta`. When no `hostMeta`
 * is passed (CJS source files), the per-file object is a plain `{}`.
 *
 * The generated source is a sequence of top-level declarations
 * (`import`s / `require`s, helpers, and a `function __precook_defineMeta`).
 * Function declarations are hoisted to the chunk scope, so the per-file
 * banners that call `__precook_defineMeta(...)` can appear anywhere in the
 * chunk body and still resolve correctly.
 */
export function buildIntrinsicsRuntime(options: { isCjsOutput: boolean; platform: "node" | "browser" }): string {
  const { isCjsOutput, platform } = options;
  const isNode = platform === "node";

  //  - Imports / requires
  // All bindings brought into the chunk by the runtime are namespaced
  // under `__precook_` so they cannot collide with bundle code that uses the
  // same identifier (e.g. a fused package that imports `createRequire`
  // for its own purposes). The runtime's own helpers / cache also use
  // the `__precook_` prefix.
  let header = "";
  if (isNode) {
    if (isCjsOutput) {
      header +=
        `const {createRequire:__precook_createRequire}=require("node:module");` +
        `const {pathToFileURL:__precook_pathToFileURL}=require("node:url");` +
        `const {dirname:__precook_path_dirname}=require("node:path");`;
    } else {
      header +=
        `import{createRequire as __precook_createRequire}from"node:module";` +
        `import{pathToFileURL as __precook_pathToFileURL}from"node:url";` +
        `import{dirname as __precook_path_dirname}from"node:path";`;
    }
  }

  //  - Host meta capture
  // ESM output has a chunk-level `import.meta` we want to forward to
  // every per-file `__precook_meta` (so `import.meta.env`, `hot`, `glob`
  // etc. propagate via the prototype chain). The runtime intro is NOT
  // subject to Rolldown's `transform.define` pass, so we can safely
  // mention `import.meta` here — it survives verbatim into the output.
  // Per-file banners then pass `__precook_host_meta` (a stable identifier
  // the define pass doesn't know about) to `__precook_defineMeta`. CJS
  // output has no `import.meta` analogue, so the banner omits the
  // second argument and the runtime falls back to `{}`.
  const hostMetaCapture = isCjsOutput ? "" : `var __precook_host_meta=import.meta;`;

  //  - Per-call instance creation
  // Callers always pass their own `import.meta` (ESM source) or omit it
  // (CJS source). When omitted, fall back to a plain `{}`.
  const createInstance = `var o=hostMeta?Object.create(hostMeta):{};`;

  //  - Node-only require cache (shared by resolve + require getters)
  const reqCache = isNode
    ? `var __precook_req_cache=new Map();` +
      `function __precook_get_req(u){var r=__precook_req_cache.get(u);if(r===undefined){r=__precook_createRequire(u);__precook_req_cache.set(u,r)}return r}`
    : "";

  //  - URL / dirname helpers
  // Node uses pathToFileURL + node:path. Browser does inline string work
  // because node:path is unavailable at browser runtime.
  const pathHelpers = isNode
    ? ""
    : `function __precook_to_url(f){if(f.length>=2&&f.charCodeAt(1)===58)return"file:///"+f.replace(/\\\\/g,"/");return"file://"+f}` +
      `function __precook_to_dirname(f){var i=f.lastIndexOf("/"),j=f.lastIndexOf("\\\\"),k=i>j?i:j;return k>0?f.slice(0,k):f}`;

  const dirnameExpr = isNode ? `__precook_path_dirname(filePath)` : `__precook_to_dirname(filePath)`;
  const urlExpr = isNode ? `__precook_pathToFileURL(filePath).href` : `__precook_to_url(filePath)`;

  //  - resolve getter body
  // Node: URL resolution with createRequire fallback for bare specifiers.
  // Browser: URL resolution only — bare specifiers throw the native TypeError.
  const resolveBody = isNode
    ? `var u=this.url;return __precook_lazy(this,"resolve",function(spec){` +
      `try{return new URL(spec,u).href}catch(_){` +
      `var r=__precook_get_req(u).resolve(spec);` +
      `if(r.startsWith("node:")||r.includes("://"))return r;` +
      `return __precook_pathToFileURL(r).href}})`
    : `var u=this.url;return __precook_lazy(this,"resolve",function(spec){return new URL(spec,u).href})`;

  //  - require getter
  // Node: returns the cached NodeRequire for this file URL.
  // Browser: returns a function that throws a clear error (bare `require`
  // in browser source produces a comprehensible runtime error instead of
  // ReferenceError).
  const requireGetter = isNode
    ? `Object.defineProperty(o,"require",{configurable:true,enumerable:true,` +
      `get:function(){return __precook_lazy(this,"require",__precook_get_req(this.url))}});`
    : `Object.defineProperty(o,"require",{configurable:true,enumerable:true,` +
      `get:function(){return __precook_lazy(this,"require",function(){throw new Error("require is not available in browser bundles")})}});`;

  //  - Body of __precook_defineMeta
  // `import.meta.glob` is deliberately NOT shadowed — it falls through
  // to the host chunk's `import.meta` via the prototype chain. This is
  // technically wrong (glob is a Vite compile-time macro that resolves
  // patterns relative to the caller's source file, not a runtime
  // function) but the alternatives are worse: throwing breaks libraries
  // that ship dead-code glob calls behind feature flags, and correctly
  // supporting it would require running Vite's internal
  // `transformGlobImport` on every source file, which is not part of
  // Vite's public API. Fused packages should not use `import.meta.glob`.
  const defineMetaBody =
    createInstance +
    `o.filename=filePath;` +
    `Object.defineProperty(o,"dirname",{configurable:true,enumerable:true,get:function(){return __precook_lazy(this,"dirname",${dirnameExpr})}});` +
    `Object.defineProperty(o,"url",{configurable:true,enumerable:true,get:function(){return __precook_lazy(this,"url",${urlExpr})}});` +
    `Object.defineProperty(o,"resolve",{configurable:true,enumerable:true,get:function(){${resolveBody}}});` +
    requireGetter +
    `return o`;

  // The function declaration is hoisted to the top of the chunk by the
  // engine, so the per-file banners can call it from anywhere in the
  // chunk body regardless of source order.
  const defineMetaDecl = `function __precook_defineMeta(filePath,hostMeta){${defineMetaBody}}`;

  return header + hostMetaCapture + reqCache + pathHelpers + LAZY_HELPER + defineMetaDecl;
}
