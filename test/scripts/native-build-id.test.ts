import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { expect, it } from "vite-plus/test";

// The native build id hashes each native source's compilerText: a change the compiler cannot see keeps the id (npm
// run lint:fix); a change to the tokens moves it, but for the pairs compilerText's JSDoc names.
const lib = pathToFileURL(path.resolve(import.meta.dirname, "../../scripts/lib/native-build-id.js")).href;
const buildIdLib = await import(lib);
const compilerText: (source: string) => string = buildIdLib.compilerText;
const nativeBuildId: (root: string) => string = buildIdLib.nativeBuildId;

const same = (a: string, b: string) => compilerText(a) === compilerText(b);

it("reads a source the same whatever its layout, comments and line endings", () => {
  expect({
    wrapped: same("int f(int a,\n      int b) {\n  return a + b;\n}\n", "int f(int a, int b) { return a + b; }\n"),
    pointer: same("char *p = q;", "char * p = q;"),
    brackets: same("f( (a) );", "f((a));"),
    operatorsThatNeverJoin: same("x =-1; y = *p; z = !q;", "x = -1; y =*p; z =!q;"),
    nonAsciiAfterOperator: same("x - ª;", "x -ª;"),
    comments: same("x = 1; // one\n/* two\n   three */ y = 2;\n", "x = 1;\ny = 2;\n"),
    directiveIndent: same('#if A\n#  include "a.h"\n#endif\n', '#if A\n#include "a.h"\n#endif\n'),
    macroRewrapped: same("#define M(a) \\\n  (a + 1)\nint y;\n", "#define M(a) (a + 1)\nint y;\n"),
    commentInDirective: same("#define X /*\n*/ 1\n", "#define X 1\n"),
    crlf: same("#if A\r\nint a;\r\n#endif\r\n", "#if A\nint a;\n#endif\n"),
  }).toEqual({
    wrapped: true,
    brackets: true,
    operatorsThatNeverJoin: true,
    nonAsciiAfterOperator: true,
    pointer: true,
    comments: true,
    directiveIndent: true,
    macroRewrapped: true,
    commentInDirective: true,
    crlf: true,
  });
});

it("tells apart sources whose tokens differ", () => {
  expect({
    stringSpaces: same('s = "a  b";', 's = "a b";'),
    commentMarkersInString: same('s = "a /* b */ c";', 's = "a c";'),
    charAfterDigitSeparator: same("x = 1'000 + ' ';", "x = 1'000 + '';"),
    twoPluses: same("a + +b;", "a ++b;"),
    twoNames: same("a b;", "ab;"),
    literalPrefix: same('u8 "x";', 'u8"x";'),
    directiveEnd: same("#define X\n1;\n", "#define X 1;\n"),
    commentInDirective: same("#define X /*\n*/ 1\n", "#define X\n1\n"),
    rawSpaces: same('s = R"(" a  b ")";', 's = R"(" a b ")";'),
    rawNewline: same('s = R"(a\n  b)";', 's = R"(a b)";'),
    rawComment: same('s = R"(a // x\n)";', 's = R"(a \n)";'),
    rawSplice: same('s = R"(a\\\nb)";', 's = R"(ab)";'),
    includeSlashes: same("#include <a//b.h>\n", "#include <a//c.h>\n"),
    unicodeName: same("int café x;", "int caféx;"),
    nonAsciiAfterName: same("int a ée;", "int aée;"),
    twoAmpersands: same("a & &b;", "a &&b;"),
    twoGreaters: same("a > > b;", "a >> b;"),
    spaceship: same("a <= > b;", "a <=> b;"),
    arrowStar: same("p -> *m;", "p ->*m;"),
    dotStar: same("a. *b;", "a.*b;"),
    dotDigit: same("x = 1 .5;", "x = 1.5;"),
    slashStar: same("a / *p;", "a /*p;"),
    digraphHashHash: same("%: %:", "%:%:"),
    spliceWithBlanks: same("// c \\  \nint x;\n", "// c\nint x;\n"),
  }).toEqual({
    stringSpaces: false,
    commentMarkersInString: false,
    charAfterDigitSeparator: false,
    twoPluses: false,
    twoNames: false,
    literalPrefix: false,
    directiveEnd: false,
    commentInDirective: false,
    rawSpaces: false,
    rawNewline: false,
    rawComment: false,
    rawSplice: false,
    includeSlashes: false,
    unicodeName: false,
    nonAsciiAfterName: false,
    twoAmpersands: false,
    twoGreaters: false,
    spaceship: false,
    arrowStar: false,
    dotStar: false,
    dotDigit: false,
    slashStar: false,
    digraphHashHash: false,
    spliceWithBlanks: false,
  });
});

it("moves with the vendored C sources and CMakeLists.txt, whatever their line endings", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ffh-build-id-"));
  try {
    const put = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    };
    put("packages/fast-fs-hash/src/native/a.h", "int a;\n");
    put("deps/lz/lz.c", "int b;\n");
    put("deps/lz/COPYING", "terms\n");
    put("CMakeLists.txt", "add_definitions(-DX=1)\n");
    const base = nativeBuildId(root);
    const after = (rel: string, text: string, original: string) => {
      put(rel, text);
      const id = nativeBuildId(root);
      put(rel, original);
      return id === base;
    };
    expect({
      nativeLayout: after("packages/fast-fs-hash/src/native/a.h", "int  a; // a\n", "int a;\n"),
      depsSource: after("deps/lz/lz.c", "int c;\n", "int b;\n"),
      depsLineEndings: after("deps/lz/lz.c", "int b;\r\n", "int b;\n"),
      depsOtherFile: after("deps/lz/COPYING", "other terms\n", "terms\n"),
      cmakeDefine: after("CMakeLists.txt", "add_definitions(-DX=2)\n", "add_definitions(-DX=1)\n"),
    }).toEqual({
      nativeLayout: true,
      depsSource: false,
      depsLineEndings: true,
      depsOtherFile: true,
      cmakeDefine: false,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
