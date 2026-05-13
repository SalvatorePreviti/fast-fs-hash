import { RUNTIME_REQUIRE_RE } from "./path-utils.ts";

/**
 * Define map for rolldown's AST-aware `transform.define`. Rewrites
 * `__dirname` / `__filename` / `import.meta.*` to property accesses on
 * a per-file `__precook_meta` object. Bare `require` is intentionally
 * absent — for ESM the banner shadows it with a `var` declaration; for
 * CJS only the runtime forms `require.resolve` / `require.cache` are
 * rewritten (to `__precook_require`) so rolldown's static
 * `require("./literal")` inlining still fires.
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
 * Single-line banner declaring `__precook_meta` for one source file,
 * or `null` if no intrinsic tokens are present.
 *
 * ESM emits `var __precook_meta=__precook_defineMeta(path,__precook_host_meta)`,
 * plus `var require=__precook_meta.require` when the file references
 * `require`. CJS emits `var __precook_meta=__precook_defineMeta(path)`
 * and keeps its native `require` so rolldown's CJS-to-ESM converter can
 * inline `require("./literal")` statically. Both forms stay on line 1
 * so source line numbers survive verbatim in stack traces.
 */
export function buildIntrinsicsBanner(code: string, filePath: string, isCjs: boolean): string | null {
  // Hit-frequency order: in jsdom, `require` is in ~91% of files; the
  // others are ~0%. Short-circuiting on the first hit saves three full
  // string scans on the common file.
  const hasRequireToken = code.includes("require");
  if (
    !hasRequireToken &&
    !code.includes("import.meta") &&
    !code.includes("__dirname") &&
    !code.includes("__filename")
  ) {
    return null;
  }

  const needsEsmRequireShadow = !isCjs && hasRequireToken;
  // CJS files: rolldown's CJS-to-ESM emits `__require(...)` for static
  // bundled calls, but `require.resolve` / `require.cache` survive and
  // need our per-file anchor. One regex test beats two `includes` scans
  // on hot files.
  const needsRuntimeRequire = hasRequireToken && RUNTIME_REQUIRE_RE.test(code);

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
 * Pre-minified runtime injected via rolldown's `intro` once per output
 * chunk. Browser-safe: picks up Node built-ins via
 * `process.getBuiltinModule` and falls back to lightweight JS helpers
 * (with `require` disabled) when those built-ins aren't available.
 *
 * `dirname` / `url` / `resolve` are eager data props (keeps V8 monomorphic);
 * `require` is the only lazy slot via a self-overwriting getter, since
 * `createRequire(url)` is ~10-50 µs and most files never need it.
 *
 * Only `__precook_defineMeta` + `__precook_host_meta` live at module
 * scope (per-file banners reference them); all helpers are scoped
 * inside the IIFE so 1-2 char names can't collide with module-scope
 * vars rolldown emits from bundled source.
 */
export const intrinsicsRuntime: string =
  "var __precook_host_meta=import.meta,__precook_defineMeta=(()=>{" +
  // Single `var` chain. `g` is `getBuiltinModule.bind(process)` (Node)
  // or `null` (browser); folded into the chain by initializing it from
  // `globalThis.process` in-place and reassigning to the bound form
  // before subsequent slots read it.
  'var g=(g=globalThis.process)&&typeof g.getBuiltinModule==="function"?g.getBuiltinModule.bind(g):null,' +
  'cr=g&&g("node:module").createRequire,' +
  'pu=(g&&g("node:url").pathToFileURL)||(f=>{if(f.includes("://"))return{href:f};var p=f.replace(/\\\\/g,"/");if(p.length>2&&((p.charCodeAt(0)|32)-97)<26&&p.charCodeAt(1)===58&&p.charCodeAt(2)===47)p="/"+p;return{href:"file://"+encodeURI(p).replace(/[#?]/g,c=>c==="#"?"%23":"%3F")}}),' +
  'pd=(g&&g("node:path").dirname)||(p=>{var s=p.replace(/\\\\/g,"/"),i=s.lastIndexOf("/");return i<0?".":i===0?"/":s.slice(0,i)}),' +
  'be="vite-plugin-precooked: require/import.meta.resolve unavailable in browser runtime",' +
  "rc=new Map()," +
  "dp=Object.defineProperty," +
  "gr=u=>{var r=rc.get(u);if(!r){r=cr(u);rc.set(u,r)}return r};" +
  // defineMeta(f,h): per-file object prototype-chained to host import.meta
  // (so env/hot/glob flow through). Eager data props; `require` is the
  // only lazy slot (self-overwriting getter, createRequire is ~10-50µs).
  "return (f,h)=>{var o=h?Object.create(h):{},u=pu(f).href;" +
  "o.filename=f;o.url=u;o.dirname=pd(f);" +
  // resolve: URL ctor first (handles `./relative`, `file:`, `node:` literals),
  // then createRequire fallback for bare specifiers. Returns URLs except
  // for `node:` schemes — matches `import.meta.resolve` semantics.
  "o.resolve=s=>{try{return new URL(s,u).href}catch{if(!cr)throw new Error(be);" +
  'var r=gr(u).resolve(s);return r.startsWith("node:")||r.includes("://")?r:pu(r).href}};' +
  'dp(o,"require",{configurable:1,enumerable:1,get(){if(!cr)throw new Error(be);' +
  "var v=gr(this.url);" +
  'dp(this,"require",{value:v,writable:1,configurable:1,enumerable:1});return v}});return o};' +
  "})();";
