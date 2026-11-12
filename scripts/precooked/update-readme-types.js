/**
 * Extract exported types/interfaces from the package's public type files
 * and inject them into README.md between <!-- TYPES:START --> and
 * <!-- TYPES:END --> markers.
 *
 * Uses the TypeScript Compiler API to parse the source files, then walks
 * the AST to find exported declarations. Returns the original source text
 * for each declaration (with its leading JSDoc), then transforms it:
 *
 *   - Drops members tagged `@internal`
 *   - Strips `| undefined` from optional `?:` fields (signal noise — the
 *     `?` already says optional; the `| undefined` is only there for
 *     `exactOptionalPropertyTypes: true`)
 *
 * Run:  node scripts/update-readme-types.js
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import ts from "typescript";

import { formatFileContent, ROOT_DIR as rootDir } from "../lib/utils.js";

const README = resolve(rootDir, "packages/vite-plugin-precooked/README.md");

const TYPE_FILES = [
  resolve(rootDir, "packages/vite-plugin-precooked/src/precooked-plugin-types.ts"),
  resolve(rootDir, "packages/vite-plugin-precooked/src/define-bundles-types.ts"),
  resolve(rootDir, "packages/vite-plugin-precooked/src/merge-plugin.ts"),
];

const START_MARKER = "<!-- TYPES:START -->";
const END_MARKER = "<!-- TYPES:END -->";

/**
 * Order in which types appear in the README. Group user-facing options
 * first, results second, callbacks last.
 */
const EMIT_ORDER = [
  // Plugin entry point.
  "PrecookedOptions",
  "VitePluginPrecooked",
  // Bundle definitions.
  "PrecookedBundleConfig",
  "DefinePrecookedBundlesOptions",
  // Result shape + handle.
  "BuiltBundle",
  "SubpathMap",
  "SubpathInfo",
  "SubpathExport",
  "PrecookedBundlesHandle",
  // Reusable option types.
  "PrecookedTarget",
  "PrecookedAlias",
  "SourceMapsOption",
  "SourceMapsObject",
  "ConditionsOption",
  "ConditionsObject",
  "SubpathsOption",
  "TransitivePackagesOption",
  "TransitivePackagesDecision",
  "TransitivePackagesResolver",
  "PrecookedImportPlacement",
  "PrecookedImport",
  "PrecookedImportOverride",
  "PrecookedImportHook",
  "ExtraFingerprint",
  "RolldownConfigure",
  // Callbacks + context.
  "PrecookedBundleListener",
  "PrecookedLogger",
  "PrecookedBuildContext",
  "PrecookedErrorContext",
  "InvalidateByFile",
];

/**
 * Parse `filePath` and return a Map of every top-level exported
 * type/interface, keyed by name. The value is the original source text
 * for the declaration including its leading JSDoc.
 */
function extractExports(filePath) {
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.ESNext, /* setParentNodes */ true);
  const out = new Map();

  for (const stmt of sf.statements) {
    const hasExport = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (!hasExport) {
      continue;
    }
    if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) {
      continue;
    }
    const name = stmt.name.text;
    // `getFullStart` includes leading trivia (whitespace, comments, JSDoc).
    // We trim leading blank lines below.
    const startWithTrivia = stmt.getFullStart();
    const end = stmt.getEnd();
    const text = source.slice(startWithTrivia, end).replace(/^\s*\n/, "");
    out.set(name, { name, kind: ts.isInterfaceDeclaration(stmt) ? "interface" : "type", node: stmt, text });
  }

  return out;
}

/**
 * Drop members whose JSDoc contains `@internal`. AST-based — walks each
 * interface member, checks its leading JSDoc, and removes the member's
 * source range (JSDoc included) when tagged.
 */
function stripInternalMembers(info, source) {
  if (info.kind !== "interface") {
    return info.text;
  }
  const node = info.node;
  const fileStart = node.getFullStart();
  // Build a list of [start, end] ranges to remove from the local text.
  const removeRanges = [];
  for (const member of node.members) {
    const memberFullStart = member.getFullStart();
    const memberEnd = member.getEnd();
    const memberText = source.slice(memberFullStart, memberEnd);
    if (/@internal\b/.test(memberText) && /\/\*\*[\s\S]*?@internal[\s\S]*?\*\//.test(memberText)) {
      removeRanges.push([memberFullStart - fileStart, memberEnd - fileStart]);
    }
  }
  if (removeRanges.length === 0) {
    return info.text;
  }
  // The text we hold is `source.slice(node.getFullStart(), node.getEnd())`
  // possibly with leading blanks trimmed. Recompute against the raw slice
  // so offsets line up.
  const rawText = source.slice(node.getFullStart(), node.getEnd());
  let out = "";
  let cursor = 0;
  for (const [s, e] of removeRanges) {
    out += rawText.slice(cursor, s);
    cursor = e;
  }
  out += rawText.slice(cursor);
  return out.replace(/^\s*\n/, "");
}

/**
 * Drop ` | undefined` from optional `?:` fields. TS source doesn't allow
 * `?:` outside property signatures, so a literal regex over the
 * declaration text is safe and avoids a second AST walk.
 */
function stripUndefinedOnOptional(decl) {
  return decl.replace(/(\?:\s*[^;]*?)\s*\|\s*undefined(\s*[;)])/g, "$1$2");
}

/**
 * Collapse 3+ consecutive blank lines into 1 — keeps the output tidy
 * when @internal members are removed from the middle of an interface.
 */
function tidyBlanks(s) {
  return s.replace(/\n{3,}/g, "\n\n");
}

function main() {
  // Walk every input file, fail fast on duplicate names (they'd collide
  // in the output map).
  const declsByName = new Map();
  const sourceByFile = new Map();
  for (const file of TYPE_FILES) {
    const decls = extractExports(file);
    sourceByFile.set(file, readFileSync(file, "utf8"));
    for (const [name, info] of decls) {
      if (declsByName.has(name)) {
        console.error(`Duplicate exported name across files: ${name}`);
        process.exit(1);
      }
      declsByName.set(name, { ...info, file });
    }
  }

  for (const name of EMIT_ORDER) {
    if (!declsByName.has(name)) {
      console.error(`Missing export in source: ${name}`);
      process.exit(1);
    }
  }

  for (const name of declsByName.keys()) {
    if (!EMIT_ORDER.includes(name)) {
      console.warn(`Note: exported type "${name}" is not listed in EMIT_ORDER — skipping.`);
    }
  }

  const blocks = EMIT_ORDER.map((name) => {
    const info = declsByName.get(name);
    const source = sourceByFile.get(info.file);
    let decl = stripInternalMembers(info, source);
    decl = stripUndefinedOnOptional(decl);
    decl = tidyBlanks(decl).trim();
    return "```ts\n" + decl + "\n```";
  });

  const body = blocks.join("\n\n");

  const readme = readFileSync(README, "utf8");
  const startIdx = readme.indexOf(START_MARKER);
  const endIdx = readme.indexOf(END_MARKER);
  if (startIdx < 0 || endIdx < 0) {
    console.error(`README is missing ${START_MARKER} / ${END_MARKER} markers.`);
    process.exit(1);
  }
  const before = readme.slice(0, startIdx + START_MARKER.length);
  const after = readme.slice(endIdx);
  const next = formatFileContent(README, before + "\n\n" + body + "\n\n" + after);
  if (next === readme) {
    console.log("README types section unchanged.");
    return;
  }
  writeFileSync(README, next);
  console.log(`Updated ${EMIT_ORDER.length} types in README.md.`);
}

main();
