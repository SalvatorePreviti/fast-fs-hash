/**
 * Path-intrinsics preservation for fused bundles.
 *
 * When a package is bundled with `preservePaths: true`, every source file
 * that references `__dirname`, `__filename`, any `import.meta.*` form, or
 * bare `require` must behave as if it were still located at its original
 * on-disk path — not at the location of the output bundle. This module
 * implements that rewrite via two cooperating pieces:
 *
 *  1. **Define map** ({@link INTRINSICS_DEFINE}): handed to Rolldown's
 *     AST-aware `transform.define` pass so that every intrinsic reference
 *     becomes a property access on a per-file `__vf_meta` object.
 *     Rolldown's define pass is AST-aware, so strings, comments, and
 *     member accesses on unrelated objects are left alone.
 *
 *  2. **Per-file banner** ({@link buildIntrinsicsBanner}): a single-line
 *     prefix prepended to each source file that declares `__vf_meta` by
 *     calling the shared runtime factory `__vf_defineMeta(<absolute-path>)`.
 *     The factory lives once per bundle in a virtual module served by
 *     {@link buildIntrinsicsRuntime}. The banner is one line with no
 *     newlines so every subsequent source line number is preserved
 *     literally in stack traces and sourcemaps.
 *
 * `__vf_defineMeta` returns an object whose `dirname`, `url`, `resolve`,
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
 * cached in a module-level `Map` keyed by file URL, shared between
 * `resolve` and `require`, so each distinct source file pays at most one
 * `createRequire` call across the whole bundle lifetime.
 *
 * Bare `require` in `.mjs` / `.mts` source is rewritten to
 * `__vf_meta.require`, giving ESM files a working Node-style `require()`
 * (including `require.resolve`, `require.cache`, etc.). For `.cjs` /
 * `.cts` source, Rolldown's CJS-to-ESM converter handles bundled
 * `require("./sibling")` calls before this define pass runs, so only
 * dynamic / unbundled `require` references are affected.
 * @internal
 */

/** Virtual module id for the per-bundle runtime. Kept short — it is emitted once per file that uses intrinsics. */
export const INTRINSICS_RUNTIME_ID = "virtual:vf-meta";

/**
 * Define map handed to Rolldown's AST-aware `transform.define` pass.
 *
 * The dotted `import.meta.*` entries and bare `import.meta` are both
 * listed so that direct uses (`import.meta.url` etc.) are rewritten to a
 * single property access rather than being routed through the rewritten
 * bare-meta path. Bare `import.meta` falls back to `__vf_meta` for any
 * usage that the dotted rules don't cover (destructuring, passing around
 * as a value, etc.).
 */
export const INTRINSICS_DEFINE: Readonly<Record<string, string>> = {
  __dirname: "__vf_meta.dirname",
  __filename: "__vf_meta.filename",
  require: "__vf_meta.require",
  "import.meta.dirname": "__vf_meta.dirname",
  "import.meta.filename": "__vf_meta.filename",
  "import.meta.url": "__vf_meta.url",
  "import.meta.resolve": "__vf_meta.resolve",
  "import.meta": "__vf_meta",
};

/**
 * Returns the single-line banner that declares `__vf_meta` for one
 * source file, or `null` if the file references no intrinsics.
 *
 * For ESM source (`.mjs` / `.mts` / `.js` with `"type":"module"`):
 *
 *     import{__vf_defineMeta}from"virtual:vf-meta";
 *     var __vf_meta=__vf_defineMeta("<absolute-file-path>",import.meta);
 *
 * The `import.meta` passed as the second argument is the **caller's
 * chunk** `import.meta` — not the runtime virtual module's. In a
 * single-chunk bundle they are identical, but with code-splitting each
 * chunk has its own `import.meta` with potentially different host-injected
 * fields (`env`, `hot`, `glob`), so forwarding the caller's chunk gives
 * correct behavior in every chunk.
 *
 * For CommonJS source (`.cjs` / `.cts` / `.js` without `"type":"module"`):
 *
 *     var __vf_meta=require("virtual:vf-meta").__vf_defineMeta("<absolute-file-path>");
 *
 * CJS source has no `import.meta` to pass, so the runtime falls back to
 * its own `__vf_host_meta` (ESM-output runtime) or to a plain object
 * (CJS-output runtime, where `import.meta` does not exist at all).
 *
 * Both forms concatenate to line 1 of the source with no newlines so
 * that all subsequent line numbers survive verbatim in stack traces and
 * sourcemaps. Rolldown's CJS-to-ESM converter routes the `require(...)`
 * call through the same plugin pipeline as `import`, so the virtual
 * runtime module is emitted exactly once per bundle.
 *
 * Detection uses four native `String.prototype.includes` probes for
 * `__dirname`, `__filename`, `import.meta`, and `require`. Over-detection
 * in strings / comments is harmless: the banner is a function call whose
 * only effect is to construct a lazy meta object — unused, it costs one
 * `Object.create` at file evaluation time.
 */
export function buildIntrinsicsBanner(code: string, filePath: string, isCjs: boolean): string | null {
  if (
    !code.includes("__dirname") &&
    !code.includes("__filename") &&
    !code.includes("import.meta") &&
    !code.includes("require")
  ) {
    return null;
  }
  const pathLit = JSON.stringify(filePath);
  if (isCjs) {
    return `var __vf_meta=require(${JSON.stringify(INTRINSICS_RUNTIME_ID)}).__vf_defineMeta(${pathLit});`;
  }
  return (
    `import{__vf_defineMeta}from${JSON.stringify(INTRINSICS_RUNTIME_ID)};` +
    `var __vf_meta=__vf_defineMeta(${pathLit},import.meta);`
  );
}

/** Shared `__vf_lazy` helper source (identical across all runtime variants). */
const LAZY_HELPER =
  `function __vf_lazy(o,k,v){Object.defineProperty(o,k,{value:v,writable:true,configurable:true,enumerable:true});return v}`;

/**
 * Builds the runtime source for a given `(output format, target platform)`
 * combination. Four variants are possible:
 *
 *  - **Node + ESM output**: `import ... from "node:module"`, captures
 *    the runtime module's own `import.meta` as `__vf_host_meta` (used
 *    as a fallback when the caller doesn't pass its own).
 *  - **Node + CJS output**: `const ... = require("node:module")`, no
 *    runtime-level `import.meta` fallback (CJS has no `import.meta`).
 *  - **Browser + ESM output**: no `node:module`, `resolve` is URL-only,
 *    runtime-level `__vf_host_meta` fallback as above.
 *  - **Browser + CJS output**: no `node:module`, `resolve` is URL-only,
 *    no runtime-level fallback.
 *
 * Every per-file object prototype-chains to the caller's own chunk
 * `import.meta` (passed as the second argument to `__vf_defineMeta`) so
 * host-injected fields like `import.meta.env`, `import.meta.hot`, and
 * `import.meta.glob` transparently forward — even across code-split
 * chunks where each chunk has its own `import.meta`. When no `hostMeta`
 * is passed (CJS source files, or a CJS-output bundle where the caller
 * has no `import.meta` to forward), the runtime falls back to its own
 * `__vf_host_meta` (ESM output) or to a plain object (CJS output).
 *
 * The generated module always exposes a single function
 * `__vf_defineMeta(filePath, hostMeta?)` as either a named export (ESM)
 * or as `exports.__vf_defineMeta` (CJS).
 */
export function buildIntrinsicsRuntime(options: { isCjsOutput: boolean; platform: "node" | "browser" }): string {
  const { isCjsOutput, platform } = options;
  const isNode = platform === "node";

  // ── Imports / requires ────────────────────────────────────────────────
  let header = "";
  if (isNode) {
    if (isCjsOutput) {
      header +=
        `const {createRequire}=require("node:module");` +
        `const {pathToFileURL}=require("node:url");` +
        `const {dirname:__vf_path_dirname}=require("node:path");`;
    } else {
      header +=
        `import{createRequire}from"node:module";` +
        `import{pathToFileURL}from"node:url";` +
        `import{dirname as __vf_path_dirname}from"node:path";`;
    }
  }

  // ── Host meta capture (only in ESM output; CJS has no import.meta) ────
  // ESM output also captures the runtime module's own `import.meta` as a
  // fallback for callers that don't pass one (e.g., CJS source files
  // inside an ESM bundle, where Rolldown's CJS-to-ESM converter rewrites
  // the banner's `require(...)` to an `import`, but the CJS source has
  // no `import.meta` of its own to forward).
  const hostMetaDecl = isCjsOutput ? "" : `const __vf_host_meta=import.meta;`;
  const createInstance = isCjsOutput
    ? `const o=hostMeta?Object.create(hostMeta):{};`
    : `const o=Object.create(hostMeta||__vf_host_meta);`;

  // ── Node-only require cache (shared by resolve + require getters) ─────
  const reqCache = isNode
    ? `const __vf_req_cache=new Map();` +
      `function __vf_get_req(u){let r=__vf_req_cache.get(u);if(r===undefined){r=createRequire(u);__vf_req_cache.set(u,r)}return r}`
    : "";

  // ── URL / dirname helpers ─────────────────────────────────────────────
  // Node uses pathToFileURL + node:path. Browser does inline string work
  // because node:path is unavailable at browser runtime.
  const pathHelpers = isNode
    ? ""
    : `function __vf_to_url(f){if(f.length>=2&&f.charCodeAt(1)===58)return"file:///"+f.replace(/\\\\/g,"/");return"file://"+f}` +
      `function __vf_to_dirname(f){const i=f.lastIndexOf("/"),j=f.lastIndexOf("\\\\"),k=i>j?i:j;return k>0?f.slice(0,k):f}`;

  const dirnameExpr = isNode ? `__vf_path_dirname(filePath)` : `__vf_to_dirname(filePath)`;
  const urlExpr = isNode ? `pathToFileURL(filePath).href` : `__vf_to_url(filePath)`;

  // ── resolve getter body ───────────────────────────────────────────────
  // Node: URL resolution with createRequire fallback for bare specifiers.
  // Browser: URL resolution only — bare specifiers throw the native TypeError.
  const resolveBody = isNode
    ? `const u=this.url;return __vf_lazy(this,"resolve",function(spec){` +
      `try{return new URL(spec,u).href}catch(_){` +
      `const r=__vf_get_req(u).resolve(spec);` +
      `if(r.startsWith("node:")||r.includes("://"))return r;` +
      `return pathToFileURL(r).href}})`
    : `const u=this.url;return __vf_lazy(this,"resolve",function(spec){return new URL(spec,u).href})`;

  // ── require getter ────────────────────────────────────────────────────
  // Node: returns the cached NodeRequire for this file URL.
  // Browser: returns a function that throws a clear error (bare `require`
  // in browser source produces a comprehensible runtime error instead of
  // ReferenceError).
  const requireGetter = isNode
    ? `Object.defineProperty(o,"require",{configurable:true,enumerable:true,` +
      `get(){return __vf_lazy(this,"require",__vf_get_req(this.url))}});`
    : `Object.defineProperty(o,"require",{configurable:true,enumerable:true,` +
      `get(){return __vf_lazy(this,"require",function(){throw new Error("require is not available in browser bundles")})}});`;

  // ── Body of __vf_defineMeta ───────────────────────────────────────────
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
    `Object.defineProperty(o,"dirname",{configurable:true,enumerable:true,get(){return __vf_lazy(this,"dirname",${dirnameExpr})}});` +
    `Object.defineProperty(o,"url",{configurable:true,enumerable:true,get(){return __vf_lazy(this,"url",${urlExpr})}});` +
    `Object.defineProperty(o,"resolve",{configurable:true,enumerable:true,get(){${resolveBody}}});` +
    requireGetter +
    `return o`;

  // ── Export ────────────────────────────────────────────────────────────
  // `hostMeta` is the caller's chunk `import.meta`, passed by the per-file
  // banner so that each chunk's own host-injected fields (env, hot, glob)
  // forward via the prototype chain. Optional — falls back to the runtime
  // module's own `import.meta` (ESM output) or a plain object (CJS output).
  const exportDecl = isCjsOutput
    ? `function __vf_defineMeta(filePath,hostMeta){${defineMetaBody}}exports.__vf_defineMeta=__vf_defineMeta;`
    : `export function __vf_defineMeta(filePath,hostMeta){${defineMetaBody}}`;

  return header + hostMetaDecl + reqCache + pathHelpers + LAZY_HELPER + exportDecl;
}
