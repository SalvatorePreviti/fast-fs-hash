import { NON_REQUIRE_INTRINSIC_RE } from "./path-utils.ts";

/**
 * Define map for rolldown's AST-aware `transform.define`, rewriting the
 * __dirname/__filename/import.meta.x/require.resolve/require.cache
 * intrinsics to `__precook_m` accesses. Bare `require(...)` is excluded
 * on purpose — define rewrites property accesses, not call sites: a
 * computed call is pointed at the file's own `require` by
 * {@link requireRewrites}, a literal one is left for rolldown to inline.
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
 * Whether the text holds `require(` with an argument that is not a quoted string (a template may hold expressions):
 * the only shape that can need edits. Text, so a comment or string matches too: {@link requireSites} confirms a
 * match on the AST.
 */
function mentionsComputedRequire(code: string): boolean {
  let i = code.indexOf("require");
  while (i >= 0) {
    const end = i + 7;
    // Whole word only, or `require$1` and `prequire` would answer for `require`.
    if (!isIdentPart(code.charCodeAt(end)) && !isIdentPart(code.charCodeAt(i - 1))) {
      const j = skipSpace(code, end);
      if (code.charCodeAt(j) === 40 /** ( */) {
        const a = code.charCodeAt(skipSpace(code, j + 1));
        if (a !== 34 /** " */ && a !== 39 /** ' */) {
          return true;
        }
      }
    }
    i = code.indexOf("require", end);
  }
  return false;
}

/** An ESTree node of rolldown's parser, read by its `type` and fields. */
export interface AstNode {
  type: string;
  [key: string]: unknown;
}

function isRequireIdentifier(node: unknown): boolean {
  return (node as AstNode | null)?.type === "Identifier" && (node as { name?: unknown }).name === "require";
}

/** Whether a binding pattern (`x`, `{ a: x }`, `[x]`, `x = 1`, `...x`, a parameter property) binds `require`. */
function bindsRequire(pattern: unknown): boolean {
  const node = pattern as AstNode | null;
  switch (node?.type) {
    case "Identifier":
      return node.name === "require";
    case "TSParameterProperty":
      return bindsRequire(node.parameter);
    case "ObjectPattern":
      return (node.properties as AstNode[]).some((p) => bindsRequire(p.type === "RestElement" ? p.argument : p.value));
    case "ArrayPattern":
      return (node.elements as unknown[]).some(bindsRequire);
    case "AssignmentPattern":
      return bindsRequire(node.left);
    case "RestElement":
      return bindsRequire(node.argument);
    default:
      return false;
  }
}

/** Whether a statement declares `require` in the scope it sits in (a `var` too when `withVar`); a TypeScript
 *  `declare` binds nothing at run time. */
function declaresRequire(statement: AstNode, withVar: boolean): boolean {
  const node =
    statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
      ? (statement.declaration as AstNode | null)
      : statement;
  if (node?.declare === true) {
    return false;
  }
  switch (node?.type) {
    case "VariableDeclaration":
      return (withVar || node.kind !== "var") && (node.declarations as AstNode[]).some((d) => bindsRequire(d.id));
    case "FunctionDeclaration":
    case "ClassDeclaration":
      return bindsRequire(node.id);
    case "ImportDeclaration":
      return (node.specifiers as AstNode[]).some((sp) => bindsRequire(sp.local));
    default:
      return false;
  }
}

function listDeclaresRequire(statements: readonly AstNode[], withVar: boolean): boolean {
  for (let i = 0; i < statements.length; ++i) {
    if (declaresRequire(statements[i], withVar)) {
      return true;
    }
  }
  return false;
}

/** A node opening the scope its `var`s hoist to: a function, a class's static block, a namespace's body. */
const opensVarScope = (type: string): boolean =>
  type === "FunctionDeclaration" ||
  type === "FunctionExpression" ||
  type === "ArrowFunctionExpression" ||
  type === "StaticBlock" ||
  type === "TSModuleBlock";

/** Whether a `var require` hoists to the scope `root` opens: one anywhere in it, nested blocks included, nested var
 *  scopes not. */
function varDeclaresRequire(root: AstNode): boolean {
  const stack: AstNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as AstNode;
    if (node.type === "VariableDeclaration" && node.kind === "var" && declaresRequire(node, true)) {
      return true;
    }
    for (const key in node) {
      const value = node[key];
      if (value !== null && typeof value === "object") {
        for (const child of Array.isArray(value) ? (value as unknown[]) : [value]) {
          if (child !== null && typeof child === "object" && !opensVarScope((child as AstNode).type)) {
            stack.push(child as AstNode);
          }
        }
      }
    }
  }
  return false;
}

/** Whether a scope a node opens binds `require`: a function's name (an expression's), params, hoisted and body
 *  declarations; a class expression's name; a block's own declarations, a static block's and a namespace's `var`s
 *  too; a catch parameter; a `for` loop's `let` or `const`. */
function scopeBindsRequire(node: AstNode): boolean {
  switch (node.type) {
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression": {
      if (node.type === "FunctionExpression" && bindsRequire(node.id)) {
        return true;
      }
      if ((node.params as unknown[]).some(bindsRequire)) {
        return true;
      }
      const body = node.body as AstNode;
      return body.type === "BlockStatement" && varDeclaresRequire(body);
    }
    case "ClassExpression":
      return bindsRequire(node.id);
    case "BlockStatement":
      return listDeclaresRequire(node.body as AstNode[], false);
    case "StaticBlock":
    case "TSModuleBlock":
      return listDeclaresRequire(node.body as AstNode[], false) || varDeclaresRequire(node);
    case "SwitchStatement":
      return (node.cases as AstNode[]).some((c) => listDeclaresRequire(c.consequent as AstNode[], false));
    case "CatchClause":
      return bindsRequire(node.param);
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement": {
      const head = (node.type === "ForStatement" ? node.init : node.left) as AstNode | null;
      return head?.type === "VariableDeclaration" && declaresRequire(head, false);
    }
    default:
      return false;
  }
}

/** Whether a call's first argument is one rolldown resolves at build time: a string, or a template with no expression. */
function isSettledSpecifier(arg: AstNode | undefined): boolean {
  return (
    arg !== undefined &&
    (typeof arg.value === "string" || (arg.type === "TemplateLiteral" && (arg.expressions as unknown[]).length === 0))
  );
}

/** The file's own `require`, a local the banner declares in a file with {@link requireRewrites} edits. */
const REQUIRE_LOCAL = "__precook_r";

/** Banner tail declaring {@link REQUIRE_LOCAL}, for a file {@link requireRewrites} edits. */
export const REQUIRE_LOCAL_BANNER = `var ${REQUIRE_LOCAL}=__precook_m.require;`;

/**
 * Edits renaming the file's free `require` to {@link REQUIRE_LOCAL}, or `null` without a call rolldown cannot settle
 * (it inlines literal calls; computed ones and value uses go to a polyfill resolving from the artifact). A file or
 * nested scope binding its own `require` keeps it.
 */
function requireSites(program: AstNode): [number, number, string][] | null {
  if (listDeclaresRequire(program.body as AstNode[], false) || varDeclaresRequire(program)) {
    return null;
  }
  const sites: [number, number, string][] = [];
  let computed = false;
  const nodes: AstNode[] = [program];
  const push = (value: unknown): void => {
    if (value !== null && typeof value === "object") {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; ++i) {
          const item: unknown = value[i];
          if (item !== null && typeof item === "object") {
            nodes.push(item as AstNode);
          }
        }
      } else {
        nodes.push(value as AstNode);
      }
    }
  };
  while (nodes.length > 0) {
    const node = nodes.pop() as AstNode;
    // A TypeScript `declare` is types only (renamed, it would redeclare the banner's local); a scope binding
    // `require` holds no reference to the module's.
    if (node.declare === true || scopeBindsRequire(node)) {
      continue;
    }
    switch (node.type) {
      case "Identifier":
        if (node.name === "require") {
          sites.push([node.start as number, node.end as number, REQUIRE_LOCAL]);
        }
        continue;
      case "CallExpression":
        if (isRequireIdentifier(node.callee)) {
          const args = node.arguments as AstNode[];
          if (!isSettledSpecifier(args[0])) {
            computed = true;
            push(node.callee);
          }
          push(args);
          continue;
        }
        break;
      case "MemberExpression":
        push(node.object);
        if (node.computed === true) {
          push(node.property);
        }
        continue;
      case "Property": {
        // `{ require }` and `{ require = x }` name the property too: it keeps its name.
        const value = node.value as AstNode;
        const local = value.type === "AssignmentPattern" ? (value.left as AstNode) : value;
        if (node.shorthand === true && isRequireIdentifier(local)) {
          sites.push([local.start as number, local.end as number, `require: ${REQUIRE_LOCAL}`]);
          push(value.right); // a default's, absent on a plain shorthand
          continue;
        }
        break;
      }
      case "ImportDeclaration":
      case "ExportSpecifier":
      case "ExportAllDeclaration":
        continue; // names of modules' bindings, not references
    }
    for (const key in node) {
      // A non-computed key, a declaration's own name, a label: names, not references.
      if (
        (key === "key" && node.computed !== true) ||
        (key === "id" && node.type !== "VariableDeclarator") ||
        key === "label"
      ) {
        continue;
      }
      push(node[key]);
    }
  }
  return computed ? sites.sort((a, b) => a[0] - b[0]) : null;
}

/** What {@link requireRewrites} parses with: rolldown's transform context (`this.parse`). */
export interface IntrinsicsParser {
  parse(code: string, options: { lang: "js" | "jsx" | "ts" | "tsx"; sourceType: "unambiguous" | "commonjs" }): AstNode;
}

/** The file's AST: as a module or script by its syntax, else as CommonJS (a top-level `return` parses only so). */
function parseSource(parser: IntrinsicsParser, code: string, moduleType: string): AstNode {
  const lang = moduleType === "jsx" || moduleType === "ts" || moduleType === "tsx" ? moduleType : "js";
  try {
    return parser.parse(code, { lang, sourceType: "unambiguous" });
  } catch {
    return parser.parse(code, { lang, sourceType: "commonjs" });
  }
}

/**
 * `[start, end, replacement]` edits renaming a file's free `require` to the local {@link REQUIRE_LOCAL_BANNER}
 * declares, in start order, or `null` for none. The text match is cheap; a match, which a comment or string makes
 * too, is confirmed on the AST.
 */
export function requireRewrites(
  code: string,
  parser: IntrinsicsParser,
  moduleType: string,
): [number, number, string][] | null {
  return mentionsComputedRequire(code) ? requireSites(parseSource(parser, code, moduleType)) : null;
}

/**
 * Single-line banner declaring `__precook_m` for one source file, or `null` when it names no intrinsic. Kept on line
 * 1 so source line numbers survive in stack traces. The `,1` flag prototype-chains ESM files' meta to the chunk's
 * host `import.meta` (env/hot/glob flow through); CJS files get none.
 */
export function buildIntrinsicsBanner(code: string, filePath: string, isCjs: boolean): string | null {
  if (!code.includes("require") && !NON_REQUIRE_INTRINSIC_RE.test(code)) {
    return null;
  }
  return `var __precook_m=__precook_d(${JSON.stringify(filePath)}${isCjs ? ")" : ",1)"};`;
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
