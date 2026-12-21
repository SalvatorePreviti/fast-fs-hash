import path from "node:path";
import { pathToFileURL } from "node:url";

import { expect, it } from "vite-plus/test";

// The native build id hashes each source's compilerText: a change the compiler cannot see keeps the id, so a build
// stays current after npm run lint:fix; any other change moves it.
const lib = pathToFileURL(path.resolve(import.meta.dirname, "../../scripts/lib/native-build-id.js")).href;
const buildIdLib = await import(lib);
const compilerText: (source: string) => string = buildIdLib.compilerText;

const same = (a: string, b: string) => compilerText(a) === compilerText(b);

it("reads a source the same whatever its layout, comments and line endings", () => {
  expect({
    wrapped: same("int f(int a,\n      int b) {\n  return a + b;\n}\n", "int f(int a, int b) { return a + b; }\n"),
    pointer: same("char *p = q;", "char * p = q;"),
    comments: same("x = 1; // one\n/* two\n   three */ y = 2;\n", "x = 1;\ny = 2;\n"),
    directiveIndent: same('#if A\n#  include "a.h"\n#endif\n', '#if A\n#include "a.h"\n#endif\n'),
    macroRewrapped: same("#define M(a) \\\n  (a + 1)\nint y;\n", "#define M(a) (a + 1)\nint y;\n"),
    commentInDirective: same("#define X /*\n*/ 1\n", "#define X 1\n"),
    crlf: same("#if A\r\nint a;\r\n#endif\r\n", "#if A\nint a;\n#endif\n"),
  }).toEqual({
    wrapped: true,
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
  }).toEqual({
    stringSpaces: false,
    commentMarkersInString: false,
    charAfterDigitSeparator: false,
    twoPluses: false,
    twoNames: false,
    literalPrefix: false,
    directiveEnd: false,
    commentInDirective: false,
  });
});
