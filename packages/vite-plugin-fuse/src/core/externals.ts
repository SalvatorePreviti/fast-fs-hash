/**
 * Compiling internal and external patterns used by the bundler to decide
 * which import specifiers are **external** (not bundled) vs **internal**
 * (bundled).
 *
 * ### Internal patterns
 *
 * {@link compileExternalRegexFromInternal} compiles a list of **internal**
 * (bundled) patterns into a single `RegExp` that matches import specifiers
 * which should be treated as **external**.
 *
 * The compiled regex is consumed directly by rolldown (evaluated entirely
 * in Rust — zero JS↔Rust bridge overhead), rollup, and esbuild via
 * `regex.test(source)`.
 *
 * #### Default behaviour (no arguments)
 *
 * | Specifier kind | External? |
 * |---|---|
 * | Bare specifier (`react`, `lodash/merge`, `@scope/pkg`) | **yes** |
 * | Relative path (`./foo`, `../bar`) | no |
 * | Absolute path (`/opt/lib.js`) | no |
 * | Virtual ID (`\0vite:module`) | no |
 *
 * #### `internal` — packages to **bundle** (not externalise)
 *
 * Subtracts from the default bare-specifier externalisation.
 * **Only bare specifiers** (package names) are valid — strings starting
 * with `.`, `/`, or `\0` throw an error because relative/absolute paths
 * are never external by default so including them is a no-op.
 *
 * - **`string`** — package name. Matches the package itself **and** all
 *   subpath imports (e.g. `"date-fns"` also matches `"date-fns/addDays"`).
 * - **`RegExp`** — tested against the specifier from position 0.
 *   Must have **no flags** — flags cannot be safely merged into a single
 *   regex. Encode case-insensitivity in the pattern itself.
 * - **`Record<string, boolean>`** — `true` = internal, `false` = no-op.
 *
 * Arrays accept `null`, `false`, and `undefined` items which are silently
 * skipped, enabling conditional expressions like
 * `[useDateFns && "date-fns"]`.
 *
 * ### External patterns
 *
 * {@link flattenExternalPatterns} expands a {@link FuseFilterPattern} into
 * individual `RegExp` entries, deduplicating along the way.  Patterns are
 * added to the bundler's `external` array alongside the internal regex.
 *
 * - Strings are resolved against `root` when relative, then converted to
 *   `^escaped(?:\/|$)` for subpath matching.
 * - RegExps are validated (no `g` flag) and pushed as-is.
 * - Arrays / records are iterated recursively.
 *
 * @example
 * ```ts
 * const re = compileExternalRegexFromInternal(["date-fns"]);
 * re.test("react");        // true  — bare specifier, external
 * re.test("date-fns");     // false — internal
 * re.test("date-fns/add"); // false — subpath of internal package
 * re.test("./local");      // false — relative path
 * ```
 *
 * @module
 */

import path from "node:path";

// ── Public types ─────────────────────────────────────────────────────

/** A single item inside a {@link FuseFilterPattern} array. `null`, `false`, and `undefined` are silently ignored. */
export type FuseFilterPatternItem = string | RegExp | null | false | undefined;

/**
 * Filter pattern for internal / external configuration.
 *
 * - **`string`** — matches the name and all its subpaths.
 * - **`RegExp`** — tested against the specifier.
 * - **`(string | RegExp | null | false | undefined)[]`** — mixed array;
 *   falsy items are silently ignored.
 * - **`Record<string, boolean>`** — `true` entries are treated as strings;
 *   `false` entries are ignored.
 */
export type FuseFilterPattern = string | RegExp | readonly FuseFilterPatternItem[] | Readonly<Record<string, boolean>>;

// ── Shared helpers ───────────────────────────────────────────────────

/** Escapes special regex characters so a literal string can be embedded in a pattern. */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Returns a dedup key for a RegExp: `source + "\0" + flags`. */
function regexKey(regex: RegExp): string {
  return regex.source + "\0" + regex.flags;
}

// ── Validation ───────────────────────────────────────────────────────

/** Returns `true` if an item is a valid filter array entry (including nullable). */
function isValidFilterableItem(v: unknown): boolean {
  return v == null || v === false || typeof v === "string" || v instanceof RegExp;
}

/**
 * Returns `true` when `value` is a valid {@link FuseFilterPattern}.
 * Accepts strings, RegExp, arrays (with nullable items), and Record<string, boolean>.
 */
export function isValidFilterPattern(value: unknown): value is FuseFilterPattern | null | undefined {
  if (value == null) {
    return true;
  }
  if (typeof value === "string" || value instanceof RegExp) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isValidFilterableItem);
  }
  // Record<string, boolean>
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).every((v) => typeof v === "boolean");
  }
  return false;
}

/** Error message for invalid `internal` values (used by package-resolver). */
export const INTERNAL_TYPE_ERROR = `"internal" must be a string, RegExp, (string | RegExp)[], Record<string, boolean>, or omitted.`;

/** Error message for invalid `external` values (used by package-resolver). */
export const EXTERNAL_TYPE_ERROR = `"external" must be a string, RegExp, (string | RegExp)[], Record<string, boolean>, or omitted.`;

// ── Internal validation ──────────────────────────────────────────────

/** Throws if the regex has flags (cannot merge into a single regex). */
function validateInternalRegex(regex: RegExp): void {
  if (regex.flags) {
    throw new Error(
      `compileExternalRegexFromInternal: internal regex /${regex.source}/${regex.flags} has flags "${regex.flags}". ` +
        "RegExp flags cannot be safely merged into a single regex. " +
        "Encode case-insensitivity or other modifiers in the pattern itself."
    );
  }
}

/** Throws if the string is not a bare specifier (starts with `.`, `/`, or `\0`). */
function validateInternalString(str: string): void {
  const ch = str.charCodeAt(0);
  if (ch === 46 /* . */ || ch === 47 /* / */ || ch === 0 /* \0 */) {
    throw new Error(
      `compileExternalRegexFromInternal: internal "${str}" is not a bare specifier. ` +
        "Only package names are valid in internal — relative, absolute, and virtual " +
        "paths are never external by default."
    );
  }
}

// ── Internal collector (with dedup) ──────────────────────────────────

/**
 * Collects strings and regex sources from the internal pattern.
 * Validates that strings are bare specifiers and regexes have no flags.
 * Deduplicates strings (Set) and regexes (source-based key).
 */
function collectInternal(
  pattern: FuseFilterPattern | null | undefined,
  strings: Set<string>,
  regexSources: Set<string>
): void {
  if (pattern == null) {
    return;
  }

  if (typeof pattern === "string") {
    validateInternalString(pattern);
    strings.add(pattern);
    return;
  }
  if (pattern instanceof RegExp) {
    validateInternalRegex(pattern);
    regexSources.add(pattern.source);
    return;
  }
  if (Array.isArray(pattern)) {
    for (const item of pattern) {
      if (item == null || item === false) {
        continue;
      }
      if (typeof item === "string") {
        validateInternalString(item);
        strings.add(item);
      } else {
        validateInternalRegex(item);
        regexSources.add(item.source);
      }
    }
    return;
  }
  // Record<string, boolean>
  for (const [key, val] of Object.entries(pattern)) {
    if (val) {
      validateInternalString(key);
      strings.add(key);
    }
  }
}

// ── compileExternalRegexFromInternal ─────────────────────────────────

/**
 * Compiles internal patterns into a single `RegExp` that matches
 * specifiers to treat as **external**.
 *
 * Duplicate strings and duplicate regex sources are automatically
 * deduplicated so callers can merge multiple pattern sources (e.g.
 * self-specifiers + user config) without worrying about overlap.
 *
 * The returned regex can be used with:
 * - **rolldown / rollup**: `external: [regex]`
 * - **esbuild / general**: `regex.test(source)`
 *
 * @param internal Packages / patterns to **bundle** (not externalise).
 *   Only bare specifiers allowed — throws on relative/absolute/virtual paths.
 * @returns A compiled `RegExp` — `regex.test(specifier)` is `true` when external.
 */
export function compileExternalRegexFromInternal(internal?: FuseFilterPattern | null): RegExp {
  const strings = new Set<string>();
  const regexSources = new Set<string>();

  collectInternal(internal, strings, regexSources);

  // ── No internal patterns -> all bare specifiers are external ──────
  //
  //   ^[^./\0]
  //
  // Matches any specifier starting with a char other than `.`, `/`, `\0`.

  if (strings.size === 0 && regexSources.size === 0) {
    return /^[^./\0]/;
  }

  // ── Build negative lookahead for internal patterns ───────────────
  //
  //   ^(?!<lookahead>)[^./\0]
  //
  // Bare specifiers are external UNLESS they match an internal pattern.

  const parts: string[] = [];

  if (strings.size > 0) {
    // String internals: "pkg(?:\/|$)" — matches the package and subpaths.
    const escaped = [...strings].map(escapeRegex);
    const alt = escaped.length === 1 ? escaped[0] : `(?:${escaped.join("|")})`;
    parts.push(`${alt}(?:\\/|$)`);
  }

  if (regexSources.size > 0) {
    // Regex internals: merged into one alternation.
    const sources = [...regexSources];
    const merged = sources.length === 1 ? `(?:${sources[0]})` : `(?:${sources.join("|")})`;
    parts.push(merged);
  }

  const lookahead = parts.length === 1 ? parts[0] : `(?:${parts.join("|")})`;
  return new RegExp(`^(?!${lookahead})[^./\\0]`);
}

// ── External validation ──────────────────────────────────────────────

/** Throws if the regex has the `g` flag (stateful `.test()` is not supported). */
function validateExternalRegex(regex: RegExp): void {
  if (regex.flags.includes("g")) {
    throw new Error(
      `external regex /${regex.source}/${regex.flags} has the "g" flag. ` +
        "The global flag makes .test() stateful and is not supported."
    );
  }
}

/** Resolves relative paths against `root` and converts the string to `^escaped(?:\/|$)`. */
function externalStringToRegex(str: string, root: string | undefined): RegExp {
  if (str.startsWith("./") || str.startsWith("../")) {
    if (!root) {
      throw new Error(
        `external "${str}" is a relative path but no root was provided. ` +
          "Pass a root directory to resolve relative external paths."
      );
    }
    str = path.resolve(root, str);
  }
  return new RegExp("^" + escapeRegex(str) + "(?:\\/|$)");
}

// ── flattenExternalPatterns ──────────────────────────────────────────

/**
 * Flattens a {@link FuseFilterPattern} into individual `RegExp` entries
 * and appends them to `out`, deduplicating by `source + flags`.
 *
 * - **string** -> resolved against `root` if relative, then converted to
 *   `^escaped(?:\/|$)` for subpath matching.
 * - **RegExp** -> validated (no `g` flag) and pushed as-is.
 * - **array / record** -> iterated recursively.
 *
 * @param pattern  The external filter pattern to flatten.
 * @param root     Project root for resolving relative paths.
 * @param out      Output array to append regexes to.
 * @param seen     Dedup set tracking `source + "\0" + flags` keys.
 */
export function flattenExternalPatterns(
  pattern: FuseFilterPattern,
  root: string | undefined,
  out: RegExp[],
  seen?: Set<string>
): void {
  seen ??= new Set();

  if (typeof pattern === "string") {
    const re = externalStringToRegex(pattern, root);
    const key = regexKey(re);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(re);
    }
    return;
  }
  if (pattern instanceof RegExp) {
    validateExternalRegex(pattern);
    const key = regexKey(pattern);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(pattern);
    }
    return;
  }
  if (Array.isArray(pattern)) {
    for (const item of pattern) {
      if (item == null || item === false) {
        continue;
      }
      if (typeof item === "string") {
        const re = externalStringToRegex(item, root);
        const key = regexKey(re);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(re);
        }
      } else {
        validateExternalRegex(item);
        const key = regexKey(item);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(item);
        }
      }
    }
    return;
  }
  // Record<string, boolean>
  for (const [key, val] of Object.entries(pattern)) {
    if (val) {
      const re = externalStringToRegex(key, root);
      const reKey = regexKey(re);
      if (!seen.has(reKey)) {
        seen.add(reKey);
        out.push(re);
      }
    }
  }
}
