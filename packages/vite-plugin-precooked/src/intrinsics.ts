import { NON_REQUIRE_INTRINSIC_RE } from "./path-utils.ts";

/**
 * Define map for rolldown's AST-aware `transform.define`, rewriting the
 * __dirname/__filename/import.meta.x/require.resolve/require.cache
 * intrinsics to `__precook_m` accesses. Bare `require(...)` is excluded
 * on purpose — define rewrites property accesses, not call sites: ESM
 * shadows `require` via the banner, CJS keeps the original so rolldown's
 * CJS→ESM converter can inline `require("./literal")`.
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

/** `$`, `_`, a letter or a digit — the code units that continue a JS identifier. */
const isIdentPart = (c: number): boolean =>
  ((c | 32) - 97) >>> 0 < 26 || (c - 48) >>> 0 < 10 || c === 95 /** _ */ || c === 36; /** $ */

/** The file binds `require` itself, so nothing may shadow it. */
const REQUIRE_BOUND = 1;
/** The file uses `require` in a way rolldown cannot settle at build time — see {@link requireUsage}. */
const REQUIRE_RUNTIME = 2;

/** Index of the first code unit at or after `j` that is not whitespace. */
function skipSpace(code: string, j: number): number {
  for (;;) {
    const c = code.charCodeAt(j);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) {
      return j;
    }
    ++j;
  }
}

/**
 * How a source uses `require`, as {@link REQUIRE_BOUND} | {@link REQUIRE_COMPUTED}.
 *
 * Both answers decide whether the banner shadows `require`, and both come out of one vectorized
 * `indexOf` walk — the characters either side of each whole-word occurrence are the whole analysis.
 * Asking about the binding rather than matching declaration syntax is what makes it hard to fool:
 * `require$1 = x` is not a binding (rolldown's own rename, and `$` continues an identifier), while a
 * declarator list — `const x = 1, require = f()` — is caught for free, since nothing about the
 * `const` is consulted. `require("x")`, `require.resolve`, `const x = require` and `declare const
 * require: NodeRequire` are all uses, so they keep the shadow they need.
 *
 * Misses `function require(){}`, a binding followed by `(`. Bizarre, and it fails loudly at build
 * rather than silently at runtime.
 */
/** `import { createRequire as require }` binds it without ever assigning. */
function isAliasBinding(code: string, at: number): boolean {
  let k = at - 1;
  let c = 0;
  while (k >= 0 && ((c = code.charCodeAt(k)) === 32 || c === 9 || c === 10 || c === 13)) {
    --k;
  }
  return c === 115 /** s */ && code.charCodeAt(k - 1) === 97 /** a */ && !isIdentPart(code.charCodeAt(k - 2));
}

function requireUsage(code: string): number {
  let flags = 0;
  let i = code.indexOf("require");
  while (i >= 0) {
    const end = i + 7;
    // Whole word only, or `require$1` and `prequire` would answer for `require`.
    if (!isIdentPart(code.charCodeAt(end)) && !isIdentPart(code.charCodeAt(i - 1))) {
      const j = skipSpace(code, end);
      const c = code.charCodeAt(j);
      if (c === 61 /** = */ && code.charCodeAt(j + 1) !== 61 /** = */ && code.charCodeAt(j + 1) !== 62 /** > */) {
        return flags | REQUIRE_BOUND; // Bound: nothing later can change the answer.
      }
      if (c === 40 /** ( */) {
        // A quoted argument is a specifier rolldown resolves and INLINES at build time — leaving it
        // alone is what keeps the module in the graph at all. Anything else it cannot settle, and
        // this is the ONLY shape that earns a shadow: a bare value use (`const r = require`) does
        // not, because rolldown follows the alias into a literal call on its own, and counting it
        // would let the word `require` in a COMMENT cost a file every inline it had.
        const a = code.charCodeAt(skipSpace(code, j + 1));
        if (a !== 34 /** " */ && a !== 39 /** ' */ && a !== 96 /** ` */) {
          flags |= REQUIRE_RUNTIME;
        }
      } else if (c !== 46 /** . */ && isAliasBinding(code, i)) {
        return flags | REQUIRE_BOUND;
      }
    }
    i = code.indexOf("require", end);
  }
  return flags;
}

/**
 * Single-line banner declaring `__precook_m` for one source file, or
 * `null` when the rust filter matched only inside a comment. Kept on
 * line 1 so source line numbers survive in stack traces. The `,1` flag
 * prototype-chains ESM files' meta to the chunk's host `import.meta`
 * (env/hot/glob flow through); CJS files get none. ESM files that use
 * bare `require(...)` also shadow it with a `var` — define can't
 * rewrite call sites.
 */
export function buildIntrinsicsBanner(code: string, filePath: string, isCjs: boolean): string | null {
  // `require` covers ~91% of jsdom files, and its presence also decides the
  // banner shape — so it is scanned for anyway; the second scan only runs on the
  // ~9% without it.
  const hasRequireToken = code.includes("require");
  if (!hasRequireToken && !NON_REQUIRE_INTRINSIC_RE.test(code)) {
    return null;
  }

  let banner = "var __precook_m=__precook_d(";
  banner += JSON.stringify(filePath);
  banner += isCjs ? ")" : ",1)";
  // Shadowed exactly when rolldown cannot settle the call itself AND the file has no `require` of its
  // own to clobber. Otherwise rolldown's chunk-level polyfill answers — which still resolves, but from
  // the ARTIFACT, so a relative specifier fails and a bare one finds a second copy of the package.
  // Narrow on purpose: over-shadowing takes the literal calls rolldown would have INLINED and routes
  // them through the runtime loader, which is how a package stops being bundled at all.
  const usage = hasRequireToken ? requireUsage(code) : 0;
  if ((usage & REQUIRE_RUNTIME) !== 0 && (usage & REQUIRE_BOUND) === 0) {
    banner += ",require=__precook_m.require";
  }
  return banner + ";";
}

/**
 * Pre-minified runtime injected via rolldown's `intro` once per chunk.
 * Browser-safe: uses `process.getBuiltinModule` where present, else
 * lightweight JS fallbacks with `require` disabled.
 *
 * `require` is the only lazy slot (self-overwriting getter) since
 * `createRequire(url)` is ~10-50µs and most files never need it; the
 * rest are eager data props (keeps V8 monomorphic). Only `__precook_d`
 * is module-scope; helpers hide in the IIFE so 1-2 char names can't
 * collide with rolldown's bundled vars.
 */
export const intrinsicsRuntime: string =
  "var __precook_d=(()=>{" +
  // `h` = chunk's host import.meta (captured once); `g` =
  // getBuiltinModule bound to process (Node) or null (browser).
  "var h=import.meta," +
  'g=(g=globalThis.process)&&typeof g.getBuiltinModule==="function"?g.getBuiltinModule.bind(g):null,' +
  'cr=g&&g("node:module").createRequire,' +
  'pu=(g&&g("node:url").pathToFileURL)||(f=>{if(f.includes("://"))return{href:f};var p=f.replace(/\\\\/g,"/");if(p.length>2&&((p.charCodeAt(0)|32)-97)<26&&p.charCodeAt(1)===58&&p.charCodeAt(2)===47)p="/"+p;return{href:"file://"+encodeURI(p).replace(/[#?]/g,c=>c==="#"?"%23":"%3F")}}),' +
  'pd=(g&&g("node:path").dirname)||(p=>{var s=p.replace(/\\\\/g,"/"),i=s.lastIndexOf("/");return i<0?".":i===0?"/":s.slice(0,i)}),' +
  'be="vite-plugin-precooked: require/import.meta.resolve unavailable in browser runtime",' +
  "rc=new Map()," +
  "dp=Object.defineProperty," +
  "gr=u=>{var r=rc.get(u);if(!r){r=cr(u);rc.set(u,r)}return r};" +
  // Per-file meta; prototype-chained to host import.meta when wh is truthy.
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
