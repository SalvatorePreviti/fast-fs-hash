/** May begin an identifier. */
const START = 1;
/** May appear after the first code unit. */
const CONTINUE = 2;
/** A lowercase letter — the bit that makes the reserved-word lookup rare. See {@link isIdentifier}. */
const LOWER = 4;

/**
 * ASCII classification, one byte per code unit: {@link START} | {@link CONTINUE} | {@link LOWER}.
 * One load and one mask, measured ~17% faster than the four range compares it replaces — and it is
 * what carries {@link LOWER} out of the scan for free.
 */
const CHARS = new Uint8Array(128 /** one past the last ASCII code unit */);
for (let c = 0; c < 128; ++c) {
  const lower = c >= 97 /** a */ && c <= 122; /** z */
  const start = lower || (c >= 65 /** A */ && c <= 90) /** Z */ || c === 36 /** $ */ || c === 95; /** _ */
  const digit = c >= 48 /** 0 */ && c <= 57; /** 9 */
  CHARS[c] = (start ? START : 0) | (start || digit ? CONTINUE : 0) | (lower ? LOWER : 0);
}

/**
 * Every word rejected as an export name, all of them lowercase ASCII and 2..10 code units long —
 * which is the whole gate {@link isIdentifier} gets to skip this set with.
 *
 * The ECMAScript `ReservedWord` production in full, plus the strict-mode set, plus `async`. `async` is
 * NOT reserved by the grammar (`var async = 1` is legal) and neither are `get`, `set`, `of`, `from`
 * or `as`; it is here alone because it reads as a keyword to the tooling this conservatism is for.
 *
 * `default` is unreachable from this package — the merge plugin strips it out of an entry's export
 * names before slotting them, so it never gets one — but this function claims to answer for
 * identifiers in general, and `default` is not one.
 */
const RESERVED_WORDS = new Set<string>([
  // ReservedWord
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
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
  "yield",
  // Reserved in strict mode only, which module code always is
  "implements",
  "interface",
  "let",
  "package",
  "private",
  "protected",
  "public",
  "static",
  // Contextual — see above
  "async",
]);

/** Shortest and longest {@link RESERVED_WORDS} entry: `do` and `instanceof`/`implements`. */
const RESERVED_MIN_LENGTH = 2;
const RESERVED_MAX_LENGTH = 10;

/**
 * True if `name` can be emitted verbatim in `export { x as y }`. Reserved words are rejected (some
 * older tools miscompile `export { switch as foo }`), and so is every non-ASCII identifier: both are
 * legal in a re-export, and both fall back to the quoted form, which costs nothing but a few bytes.
 *
 * Runs per export name of every module a bundle exposes, so the scan carries the reserved-word gate
 * with it: `all` accumulates the class bits shared by every code unit, so one uppercase letter, one
 * digit or one `_` anywhere clears {@link LOWER} and the name cannot be a reserved word. That plus
 * the length bounds keeps the set lookup off all but a fraction of names — measured 19ns → 13ns
 * against a `/^[A-Za-z_$][A-Za-z0-9_$]*$/` test with an ungated lookup. Replacing the set with a
 * switch on length is measurably *slower* (17-20ns): the gate already made the lookup rare, and the
 * five-letter bucket alone is eleven string compares.
 */
export function isIdentifier(name: string): boolean {
  const len = name.length;
  if (len === 0) {
    return false;
  }
  let c = name.charCodeAt(0);
  if (c >= 128 /** non-ASCII: legal in a re-export, emitted quoted instead */) {
    return false;
  }
  let flags = CHARS[c] as number;
  if ((flags & START) === 0) {
    return false;
  }
  let all = flags;
  for (let i = 1; i < len; ++i) {
    c = name.charCodeAt(i);
    if (c >= 128 /** non-ASCII: legal in a re-export, emitted quoted instead */) {
      return false;
    }
    flags = CHARS[c] as number;
    if ((flags & CONTINUE) === 0) {
      return false;
    }
    all &= flags;
  }
  return !((all & LOWER) !== 0 && len >= RESERVED_MIN_LENGTH && len <= RESERVED_MAX_LENGTH && RESERVED_WORDS.has(name));
}
