/**
 * Whether `name` is a JS identifier safe to emit verbatim as the
 * source side of an `export { x as y } from "..."` clause.
 *
 * ESM grammar accepts any IdentifierName (reserved words included) on
 * either side of `as`, but a few older tools / transformers miscompile
 * `export { switch as foo }`. Rejecting reserved words is conservative
 * and forces the JSON-quoted ESM string-name form, which is universally
 * understood.
 */

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const RESERVED_WORDS = new Set<string>([
  // Reserved
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  // Strict-mode reserved
  "implements",
  "interface",
  "let",
  "package",
  "private",
  "protected",
  "public",
  "static",
  "yield",
  // Future / contextual
  "await",
  "async",
]);

export function isIdentifier(name: string): boolean {
  return IDENTIFIER_RE.test(name) && !RESERVED_WORDS.has(name);
}
