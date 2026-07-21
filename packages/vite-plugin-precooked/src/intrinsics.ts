import { NON_REQUIRE_INTRINSIC_RE } from "./path-utils.ts";

/**
 * Define map for rolldown's AST-aware `transform.define`. Rewrites
 * `__dirname` / `__filename` / `import.meta.*` / `require.resolve` /
 * `require.cache` to property accesses on the per-file `__precook_m`
 * object. Bare `require(...)` is intentionally not in this map — define
 * rewrites property accesses, not call sites, so for ESM the banner
 * shadows the `require` identifier with a `var` declaration; for CJS
 * the original `require` survives so rolldown's CJS-to-ESM converter
 * can statically inline `require("./literal")` calls.
 */
export const INTRINSICS_DEFINE: Readonly<Record<string, string>> = {
  __dirname: "__precook_m.dirname",
  __filename: "__precook_m.filename",
  "import.meta.dirname": "__precook_m.dirname",
  "import.meta.filename": "__precook_m.filename",
  "import.meta.url": "__precook_m.url",
  "import.meta.resolve": "__precook_m.resolve",
  "import.meta": "__precook_m",
  "require.resolve": "__precook_m.require.resolve",
  "require.cache": "__precook_m.require.cache",
};

/**
 * Single-line banner declaring `__precook_m` for one source file,
 * or `null` if the rust filter let the file through on a comment-only
 * match. The banner stays on line 1 so source line numbers survive
 * verbatim in stack traces.
 *
 * Banner shapes:
 * - CJS:           `var __precook_m=__precook_d(path);`
 * - ESM:           `var __precook_m=__precook_d(path,1);`
 *   The `1` flag tells the factory to prototype-chain the per-file meta
 *   to the chunk's host `import.meta` so `env`/`hot`/`glob` etc. flow
 *   through. CJS source files don't get a host (their `import.meta`
 *   would be undefined anyway).
 * - ESM-with-require: appends `var require=__precook_m.require;` to
 *   shadow bare `require(...)` call sites (which define can't rewrite).
 */
export function buildIntrinsicsBanner(code: string, filePath: string, isCjs: boolean): string | null {
  // `require` covers ~91% of jsdom files; check it first and short-circuit.
  // The remaining three tokens are rare and folded into one regex test so
  // the no-require path is also a single scan.
  const hasRequireToken = code.includes("require");
  if (!hasRequireToken && !NON_REQUIRE_INTRINSIC_RE.test(code)) {
    return null;
  }

  let banner = "var __precook_m=__precook_d(";
  banner += JSON.stringify(filePath);
  if (isCjs) {
    banner += ");";
  } else if (hasRequireToken) {
    banner += ",1),require=__precook_m.require;";
  } else {
    banner += ",1);";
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
 * Only `__precook_d` lives at module scope (per-file banners
 * reference it); the chunk's `import.meta` and all helpers are closed
 * over inside the IIFE so 1-2 char names can't collide with module-scope
 * vars rolldown emits from bundled source.
 *
 * The factory takes `(f, wh)`: `f` is the source file path; `wh` is a
 * truthy flag indicating "prototype-chain to chunk's `import.meta`"
 * (used for ESM source files so `env`/`hot`/`glob` etc. flow through).
 * CJS source files pass no second arg and get a plain `{}`.
 */
export const intrinsicsRuntime: string =
  "var __precook_d=(()=>{" +
  // Single `var` chain. `h` is the chunk's host `import.meta` (captured
  // once, reused per file). `g` is `getBuiltinModule.bind(process)` (Node)
  // or `null` (browser); folded into the chain by initializing it from
  // `globalThis.process` in-place and reassigning to the bound form
  // before subsequent slots read it.
  "var h=import.meta," +
  'g=(g=globalThis.process)&&typeof g.getBuiltinModule==="function"?g.getBuiltinModule.bind(g):null,' +
  'cr=g&&g("node:module").createRequire,' +
  'pu=(g&&g("node:url").pathToFileURL)||(f=>{if(f.includes("://"))return{href:f};var p=f.replace(/\\\\/g,"/");if(p.length>2&&((p.charCodeAt(0)|32)-97)<26&&p.charCodeAt(1)===58&&p.charCodeAt(2)===47)p="/"+p;return{href:"file://"+encodeURI(p).replace(/[#?]/g,c=>c==="#"?"%23":"%3F")}}),' +
  'pd=(g&&g("node:path").dirname)||(p=>{var s=p.replace(/\\\\/g,"/"),i=s.lastIndexOf("/");return i<0?".":i===0?"/":s.slice(0,i)}),' +
  'be="vite-plugin-precooked: require/import.meta.resolve unavailable in browser runtime",' +
  "rc=new Map()," +
  "dp=Object.defineProperty," +
  "gr=u=>{var r=rc.get(u);if(!r){r=cr(u);rc.set(u,r)}return r};" +
  // defineMeta(f,wh): per-file object, prototype-chained to host
  // import.meta when `wh` is truthy. Eager data props; `require` is the
  // only lazy slot (self-overwriting getter, createRequire is ~10-50µs).
  "return (f,wh)=>{var o=wh?Object.create(h):{},u=pu(f).href;" +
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
