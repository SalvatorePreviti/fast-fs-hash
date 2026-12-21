/**
 * The native build id: a hash of the addon's C++ sources as the compiler reads them, compiled into the addon
 * (build-native.js) and the dist (build-package.js): the loader refuses a pair whose ids differ, and building either
 * half alone rebuilds the other. Comments and layout (npm run lint:fix) leave the id as it was.
 */

import crypto from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { getPackage } from "./utils.js";

// A run of whitespace and comments, or a piece kept whole: a string or character literal, a digit-separated number.
const PIECE =
  /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|(?<![\w.])\d[\w.]*'(?:[eEpP][+-]|[\w.'])*/g;

// 1: a character of a name, number or literal; 2: of an operator. A blank run between two of a kind keeps one space,
// since dropping it would join two tokens into one ("a b", "+ +", u8 "x").
const KIND = new Uint8Array(128);
for (const c of "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.$\"'") {
  KIND[c.charCodeAt(0)] = 1;
}
for (const c of "-+*/%^&|<>=!:#?~") {
  KIND[c.charCodeAt(0)] = 2;
}

/** `source` as the compiler reads it: line splices joined, each comment and whitespace run dropped or one space, a
 *  newline only where a preprocessor directive ends or starts, literals untouched. */
export function compilerText(source) {
  const text = "\n" + source.replace(/\\\r?\n/g, "");
  let directive = false;
  return text.replace(PIECE, (piece, at) => {
    const first = piece.charCodeAt(0);
    if (first === 34 || first === 39 || (first >= 48 && first <= 57)) {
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
    const kind = KIND[text.charCodeAt(at - 1)];
    return kind !== 0 && kind === KIND[after] ? " " : "";
  });
}

/** The first 16 hex digits of SHA-256 over each native source's path and compiler text. */
export function nativeBuildId() {
  const nativeDir = join(getPackage("fast-fs-hash").srcDir, "native");
  const files = readdirSync(nativeDir, { recursive: true, encoding: "utf8" })
    .filter((rel) => rel.endsWith(".h") || rel.endsWith(".cpp"))
    .map((rel) => relative(nativeDir, join(nativeDir, rel)).replaceAll("\\", "/"))
    .sort();
  const hash = crypto.createHash("sha256");
  for (const rel of files) {
    // A checkout's line endings (autocrlf on Windows) are whitespace to compilerText: every platform computes one id.
    hash
      .update(rel)
      .update("\0")
      .update(compilerText(readFileSync(join(nativeDir, rel), "utf8")))
      .update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/** Whether the built half `file` (the dist bundle or the addon) exists and was built from other sources than `id`:
 *  each holds its id's 16 hex digits as written, the bundle in a string literal, the addon in its data. */
export function holdsOtherBuildId(file, id) {
  return existsSync(file) && !readFileSync(file).includes(id);
}
