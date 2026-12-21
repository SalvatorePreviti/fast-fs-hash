/**
 * The native build id: a hash of what the compiler reads for the addon, compiled into it (build-native.js) and the dist
 * (build-package.js): the loader refuses a pair whose ids differ, and building either half alone rebuilds the other.
 */

import crypto from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ROOT_DIR } from "./utils.js";

// A line splice (GCC and clang take blanks between the backslash and the newline; MSVC does not), or a raw string
// literal, inside which a splice is text. R" after a name's other letters is kept whole too: the id only moves more.
const RAW_OR_SPLICE = /\\[ \t]*\r?\n|R"([^()\\\s]{0,16})\([\s\S]*?\)\1"/g;

// A run of whitespace and comments (group 1), or a piece kept whole: a raw, string or character literal, an #include's
// header name, a digit-separated number.
const PIECE =
  /((?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+)|R"([^()\\\s]{0,16})\([\s\S]*?\)\2"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|<(?<=#[ \t]*include(?:_next)?[ \t]*<)[^>\n]*>|(?<![\w.])\d[\w.]*'(?:[eEpP][+-]|[\w.'])*/g;

// Characters of a name, number or literal (any code point from 128 on too): a blank between two of them is kept.
const NAME = new Uint8Array(128);
for (const c of "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$\"'") {
  NAME[c.charCodeAt(0)] = 1;
}
// Pairs of punctuator characters that maximal munch would join into one token or a comment ([lex.operators],
// [lex.digraph]), and a digit beside a dot (a pp-number): a blank between them is kept. ( ) [ ] { } ; , ? never join.
const JOINS = new Uint8Array(128 * 128);
for (const pair of [
  ..."::,->,++,--,<<,>>,<=,>=,==,!=,&&,||,+=,-=,*=,/=,%=,^=,&=,|=,##,<:,:>,<%,%>,%:,..,.*,//,/*".split(","),
  ..."0123456789".split("").flatMap((d) => [d + ".", "." + d]),
]) {
  JOINS[pair.charCodeAt(0) * 128 + pair.charCodeAt(1)] = 1;
}

/** Whether the blank between `text[at - 1]` and `text[end]` keeps two tokens apart: dropping it would join them. */
function separates(text, at, end) {
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(end);
  if ((before >= 128 || NAME[before] === 1) && (after >= 128 || NAME[after] === 1)) {
    return true;
  }
  if (before >= 128 || after >= 128) {
    return false;
  }
  // The three-character tokens <=> and ->* past their first two, and the %:%: digraph.
  const last2 = text.charCodeAt(at - 2) * 128 + before;
  return (
    JOINS[before * 128 + after] === 1 ||
    (after === 62 && last2 === 60 * 128 + 61) ||
    (after === 42 && last2 === 45 * 128 + 62) ||
    (after === 37 && last2 === 37 * 128 + 58)
  );
}

/** `source` as the compiler reads it: splices joined, blanks and comments dropped or one space, a directive's end kept,
 *  literals and header names whole. `0x1e + 5` reads as `0x1e+5`, one pp-number that does not compile. */
export function compilerText(source) {
  const text = "\n" + source.replace(RAW_OR_SPLICE, (piece) => (piece.charCodeAt(0) === 92 ? "" : piece));
  let directive = false;
  return text.replace(PIECE, (piece, blank, _delimiter, at) => {
    if (blank === undefined) {
      return piece;
    }
    const after = text.charCodeAt(at + piece.length);
    // A newline inside a block comment does not end a directive.
    if (
      piece.includes("\n") &&
      (directive || after === 35) &&
      (!piece.includes("/*") || piece.replace(/\/\*[\s\S]*?\*\//g, "").includes("\n"))
    ) {
      directive = after === 35;
      return "\n";
    }
    return separates(text, at, at + piece.length) ? " " : "";
  });
}

/** The relative paths, `/`-separated and sorted, of the files under `dir` whose names end in one of `extensions`. */
function sourcesIn(dir, extensions) {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((rel) => rel.replaceAll("\\", "/"))
    .filter((rel) => extensions.some((ext) => rel.endsWith(ext)))
    .sort();
}

/** The first 16 hex digits of SHA-256 over the build's inputs under `root`, each by its path: the native sources'
 *  compiler text, then deps/'s C sources and headers and CMakeLists.txt as written, line endings normalized. */
export function nativeBuildId(root = ROOT_DIR) {
  const hash = crypto.createHash("sha256");
  const add = (rel, text) => hash.update(rel).update("\0").update(text).update("\0");
  const nativeDir = join(root, "packages", "fast-fs-hash", "src", "native");
  for (const rel of sourcesIn(nativeDir, [".h", ".cpp"])) {
    add(rel, compilerText(readFileSync(join(nativeDir, rel), "utf8")));
  }
  // A checkout's line endings (autocrlf on Windows) must not change the id the other platforms' builds compute.
  const asWritten = (rel) => add(rel, readFileSync(join(root, rel), "utf8").replaceAll("\r", ""));
  for (const rel of sourcesIn(join(root, "deps"), [".h", ".c"])) {
    asWritten(`deps/${rel}`);
  }
  asWritten("CMakeLists.txt");
  return hash.digest("hex").slice(0, 16);
}

/** Whether the built half `file` (the dist bundle or the addon) exists and was built from other sources than `id`:
 *  each holds its id's 16 hex digits as written, the bundle in a string literal, the addon in its data. */
export function holdsOtherBuildId(file, id) {
  return existsSync(file) && !readFileSync(file).includes(id);
}
