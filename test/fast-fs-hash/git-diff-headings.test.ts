/** The heading of a hunk in a file whose `diff` attribute names a language git knows: by that language's rule. */

import type { GitDiffFile } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { text, treesIn } from "./_git-trees";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-diff-headings");

afterAll(() => cases.clean());

/** Of a language: lines that head a hunk, whole but for the blanks around them, or with what is shown of them; and
 *  lines that head none. */
interface Rule {
  readonly heads: readonly (string | readonly [line: string, shown: string])[];
  readonly not: readonly string[];
}

const LANGUAGES: Record<string, Rule> = {
  bash: {
    heads: ["f() {", "  f ( ) (", "f1()x", "function f {", "function f() {", "function  _f [[ x", "function() {"],
    not: ["function f", "function f{", "f {", "f-b() {", "function 1f {", "x f() {", "1f() {", "f(x) {"],
  },
  cpp: {
    heads: ["int f()", "a", "_a: b", "a::", ":: a", "::f()", "case 1:", "a:/ /", "public slots:"],
    not: ["  int f()", "public:", "a1: // b", "a:\t/* b */", "a:\v", "~A()", "::1", "#define A", "{", "// a"],
  },
  csharp: {
    heads: [
      "  public class A : B, C",
      "class ;",
      "static unsafe partial record struct A: B",
      "namespace A.B;",
      "  public void F()",
      "public A()",
      "Map<A, List<B>> F<T>(int a = 1)",
      "a<b> <c> d(",
      "int F",
      "public int F {",
      "a b<c",
      "[A] int[] @f (",
      "a b(new)",
      "a b{ }",
      "a new[] b",
      "a b new{",
    ],
    not: [
      "  F()",
      "int f();",
      "int f = 1",
      "public int A { get; set; }",
      "a b, c",
      "a b(c, new d)",
      "return a b(",
      "a b(c) while (d)",
      "else a b",
      "a class b:",
      "static namespace a;",
      "(a, b) c(",
      "a<b.c> d(",
      "a<> b(",
      "a <b> c(",
      "a::b c(",
      "class;",
      "\u{feff}namespace A",
    ],
  },
  css: {
    heads: ["a", ".a, b {", "#a:hover {", "@media a {", "[a]", ":root {", "0% {", "a: b", "a { b: c; }", "a;b"],
    not: ["  .a {", "a: b;", "a:", "a; \f", "::a {", "* {", "-a {", "&:hover {"],
  },
  dts: {
    heads: ["/ {", "\t/{ // a", "a: b@1 {", "&a {", "  _a", "a (b)"],
    not: ["a;", "a = <1> {", "/a {", "/dts-v1/;", "#a", "& a {", "};", "/ { a;", "1a {"],
  },
  elixir: {
    heads: ["def f do", "  defp f", "defmodule A do", "defmacro a", "defprotocol A", "defimpl A", 'test "a" do'],
    not: ["def", "defmacrop a", "defstruct a", "defguard a", "x def f", "describe a"],
  },
  golang: {
    heads: [
      "func f() {",
      "\tfunc() {",
      "funcs",
      ["type A struct { // a", "type A struct {"],
      ["type A interface{}", "type A interface{"],
      ["type A struct\t{ b interface  c", "type A struct\t{ b interface"],
      ["type A interface { b struct{ c", "type A interface { b struct{"],
      "type A[T any] struct",
    ],
    not: ["type A int", "type (", "types A struct", "go func() {", "var a struct {"],
  },
  html: {
    heads: ["<h1>A</h1>", '  <H6 class="a">A', "<h2\t>"],
    not: ["<h7>A", "<h0>", "<h1", "<h1 a", "<h1-a>", "<p><h1>A", "</h1>", "<hr>", "<h12>"],
  },
  ini: {
    heads: [
      ["[a] ; b", "[a]"],
      ["  [a b]c]", "  [a b]"],
      ["\t[[]", "\t[[]"],
    ],
    not: ["[]", "[a", "a = [b]", ";[a]"],
  },
  java: {
    heads: [
      "public class A {",
      "  non-sealed interface A;",
      "enum A",
      "record A(int a) {",
      "int f(int a) {",
      "  Map<A, B[]> f (",
      "<T extends A> T f(T... a)",
      "a & b(",
      "else if (a) {",
    ],
    not: [
      "int f();",
      "f(a)",
      "return class A",
      "new A b(",
      "throws a(",
      "double a(",
      "format a(",
      "@A int b(",
      "a -b c(",
      "a b.c(",
      "a ?b(",
      "aB class C",
      "int a = b(",
      "class",
      "1a b(",
    ],
  },
  kotlin: {
    heads: ["fun f()", "  private suspend fun f() = 1", "data class A(", "fun ", "interface A"],
    not: ["fun", "@A fun f()", "val a = 1", "object A", "funs a", "aB fun f()"],
  },
  markdown: {
    heads: ["# A", ["   ###### A ##  ", "   ###### A ##"], ["## ", "##"], "#\tA"],
    not: ["####### A", "    # A", "\t# A", "#A", "##", "- # A"],
  },
  perl: {
    heads: [
      "sub f {",
      "sub A'b::c",
      "sub f { # a;",
      "sub f :a(b) {",
      "sub f: a {",
      "sub f :a # b;",
      ["sub f($$) { # a", "($$)"],
      ["sub f () : a {", "()"],
      ["BEGIN {", "BEGIN"],
      ["AUTOLOAD", "AUTOLOAD"],
      ["DESTROY # a", "DESTROY"],
      "package A;",
      "=head1 A",
      ["=head2 ", "=head2"],
    ],
    not: [
      "  sub f {",
      "sub f;",
      "sub f($$);",
      "sub f { 1 }",
      "sub f(",
      "sub f+: a",
      "sub f :a;",
      "sub\tf {",
      "sub {",
      "BEGIN { 1",
      "BEGINS {",
      "INITS",
      "=head10 A",
      "=item A",
      "package\tA",
    ],
  },
  php: {
    heads: [
      "function f()",
      "  final public static function &f()",
      "functions",
      "abstract class A",
      "class{",
      "enum A",
      "interface A",
      "trait A",
    ],
    not: ["final enum A", "final final class A", "readonly class A", "var function f", "$a = function", "public $a;"],
  },
  python: {
    heads: ["def f():", "  async  def f():", "def ", "class\tA:"],
    not: ["def", "async class A:", "asyncdef f", "classA", "x def f", "\vdef f", "@def f"],
  },
  r: {
    heads: ["f <- function(a) {", "  a.b1=functions", "_a<-  function"],
    not: ["f <<- function(a)", "1f <- function(a)", "f <- 1", "f(function", ".a <- function(", "f == function"],
  },
  ruby: {
    heads: ["def f", "  class A < B", "module A", "class "],
    not: ["def", "classA", "private def f", "attr :a", "modules a"],
  },
  rust: {
    heads: [
      "fn f() {",
      "  pub(in a::b) unsafe fn f()",
      "pub(;) async struct A",
      'pub extern "C" fn f',
      "impl<T> A for B {",
      "const enum A",
      "union A",
      "mod a",
      "trait A",
      "macro_rules! a {",
    ],
    not: [
      "fn f();",
      "fn",
      "fns a",
      "async unsafe fn f",
      "pub() fn f",
      "pub(a\\b) fn f",
      "pub(a)fn f",
      "extern fn f",
      'extern "" fn f',
      'extern "C"fn f',
      "macro_rules a",
      "type A = B",
      "default fn f",
    ],
  },
  swift: {
    heads: [
      "func f()",
      "  @a @b(c d) private static func f<T>()",
      "init?(",
      "deinit {",
      "subscript<T>(",
      "final class A",
      "extension A",
      "protocol A",
      "struct A",
      "enum A",
      "actor A",
      "@a() init!",
    ],
    not: ["func", "init{", "private(set) func f", "@a(b(c)) func f", "@a.b func f", "@ func f", "aB func f", "var a"],
  },
};

/** `lines`, each with a line that changes after it: a hunk a line. */
const FROM = (lines: readonly string[]): string => text(lines.flatMap((line) => [line, "}"]));
const TO = (lines: readonly string[]): string => text(lines.flatMap((line) => [line, "}}"]));

const linesOf = ({ heads, not }: Rule): string[] => [
  ...heads.map((head) => (typeof head === "string" ? head : head[0])),
  ...not,
];

const headingsOf = (file: GitDiffFile | undefined) => file?.hunks.map((hunk) => hunk.heading);

describe("the heading of a hunk where the file's diff attribute names a language", () => {
  const names = Object.keys(LANGUAGES);
  let dir = "";
  let files = new Map<string, GitDiffFile>();
  let options = { from: "", to: "", context: 0 };

  beforeAll(async () => {
    dir = cases.init();
    cases.puts(dir, { ".git/info/attributes": text(names.map((name) => name + " diff=" + name)) });
    const tree = (of: (lines: readonly string[]) => string) =>
      Object.fromEntries(Object.entries(LANGUAGES).map(([name, rule]) => [name, of(linesOf(rule))]));
    const [from, to] = treesIn(cases, dir, tree(FROM), tree(TO));
    options = { from: from!, to: to!, context: 0 };
    const found = await cases.repository(dir).diffRecords(options);
    files = new Map(found!.files.map((file) => [file.path, file]));
  });

  it.each(Object.entries(LANGUAGES))("is by the rule of %s, and the last one found stays", (name, { heads, not }) => {
    const shown = heads.map((head) => (typeof head === "string" ? head.trim() : head[1]));
    expect(headingsOf(files.get(name))).toEqual([...shown, ...not.map(() => shown.at(-1))]);
  });

  it.runIf(gitIs(98))("is git's", async () => {
    expect(await cases.expectDiff(dir, { ...options, format: "patch" })).not.toBeNull();
  });
});

describe("the heading of a hunk by a language's rule", () => {
  let dir = "";
  beforeAll(() => {
    dir = cases.init();
  });

  /** The options for the change of a file of each of `files`' lines, its language its name, in the repository. */
  function changeOf(files: Record<string, readonly string[]>) {
    cases.puts(dir, { ".git/info/attributes": text(Object.keys(files).map((name) => name + " diff=" + name)) });
    const tree = (of: (lines: readonly string[]) => string) =>
      Object.fromEntries(Object.entries(files).map(([name, lines]) => [name, Buffer.from(of(lines), "latin1")]));
    const [from, to] = treesIn(cases, dir, tree(FROM), tree(TO));
    return { from: from!, to: to!, context: 0 };
  }

  const utf8 = (line: string): string => Buffer.from(line).toString("latin1");
  const LONG = "x".repeat(77);

  it("is the line without its CR, cut at 80 bytes and before a character cut in two, and may be of nothing", async () => {
    const options = changeOf({
      cpp: ["a: \r", "int f()\r", "a:\r"],
      css: ["a", "b;\r"],
      ini: ["[a]", "\t".repeat(81) + "[b]", "[" + "b".repeat(90) + "]"],
      markdown: ["# " + LONG + "xy", "# " + LONG + utf8("é"), utf8("# é ")],
      perl: ["sub f {\r", "sub g {\r\r"],
    });
    const found = await cases.repository(dir).diffRecords(options);
    expect(found!.files.map(headingsOf)).toEqual([
      ["", "int f()", "int f()"],
      ["a", "a"],
      ["[a]", "", "[" + "b".repeat(79)],
      ["# " + LONG + "x", "# " + LONG, "# é"],
      ["sub f {", "sub f {"],
    ]);
    if (gitIs(98)) {
      await cases.expectDiff(dir, { ...options, format: "patch" });
    }
  });

  it("is null, until one is nearer, where git's depends on its locale: a byte that is no UTF-8, a letter past ASCII", async () => {
    const options = changeOf({
      cpp: ["int f()", "/* \xe9 */", "int g() // \xe9", "x:", "int h()", utf8("int é()"), "a:" + utf8("\u{a0}")],
      csharp: ["int f()", utf8("int é()"), utf8("int g(é)"), utf8("// é")],
      css: ["a", "b;" + utf8("\u{2003}")],
      perl: ["sub f {", utf8("sub é {"), utf8("package é;")],
      python: ["def f", "def \xff", "x", "class A"],
    });
    const found = await cases.repository(dir).diffRecords({ ...options, text: true });
    expect(found!.files.map(headingsOf)).toEqual([
      ["int f()", "int f()", null, null, "int h()", "int é()", null],
      ["int f()", null, "int g(é)", "int g(é)"],
      ["a", null],
      ["sub f {", null, "package é;"],
      ["def f", null, null, "class A"],
    ]);
    expect(found!.text).toBeNull();
    expect(cases.repository(dir).diffSync({ ...options, format: "patch" })).toBeNull();
  });

  it("is null, until one is nearer, where the search reaches a line with a NUL, whether the rule takes it or not", async () => {
    const options = changeOf({
      cpp: ["a", "private:\0", "int b"],
      java: ["class A", "  public A(int a) {\0 x;", "int f("],
      perl: ["# " + "a".repeat(8000), "sub a {", "sub f {\0 1;", "sub b {"],
    });
    const binary = ["diff.cpp.binary", "diff.java.binary"]; // perl's NUL is past the bytes git looks for one in
    binary.forEach((key) => cases.git(dir, "config", key, "false"));
    const found = await cases.repository(dir).diffRecords(options);
    expect(found!.files.map(headingsOf)).toEqual([
      ["a", null, "int b"],
      ["class A", null, "int f("],
      ["", "sub a {", null, "sub b {"],
    ]);
    expect(cases.repository(dir).diffSync({ ...options, format: "patch" })).toBeNull();
    binary.forEach((key) => cases.git(dir, "config", "--unset", key));
  });

  it("is found in time that grows with the line, not its square: 400 KB of swift attributes", () => {
    const options = changeOf({ swift: ["func f()", "@a ".repeat(400_000 / 3)] });
    const repository = cases.repository(dir);
    const start = performance.now();
    const found = repository.diffRecordsSync(options);
    expect(performance.now() - start).toBeLessThan(3000); // the square takes 8 s
    expect(found!.files.map(headingsOf)).toEqual([["func f()", "func f()"]]);
  });

  it("is null where the config has an expression of its own for the language, and git's where it sets another key", async () => {
    const options = changeOf({ python: ["  def f():", "  g()"], ruby: ["  def f", "  g"] });
    const headings = async () => (await cases.repository(dir).diffRecords(options))!.files.map(headingsOf);
    const python = ["def f():", "def f():"];
    const ruby = ["def f", "def f"];
    for (const key of ["funcname", "xfuncname"]) {
      cases.git(dir, "config", "diff.python." + key, "^ *(g.*)$");
      expect(await headings(), key).toEqual([[null, null], ruby]);
      cases.git(dir, "config", "--unset", "diff.python." + key);
    }
    cases.git(dir, "config", "diff.python.binary", "false");
    expect(await headings()).toEqual([python, ruby]);
    await cases.expectDiff(dir, { ...options, format: "patch" });
    cases.git(dir, "config", "--unset", "diff.python.binary");
  });

  it("of a file renamed is by the old name's language, or the new one's where that has none", async () => {
    cases.puts(dir, { ".git/info/attributes": "*.py diff=python\n*.rb diff=ruby\n*.own diff=own\n" });
    cases.git(dir, "config", "diff.own.xfuncname", "^(.*)$");
    const body = (name: string, end: string) =>
      text(["def f", "  class A", ...Array.from({ length: 20 }, (_, i) => "# " + name + i), end]);
    const names = [
      ["a.py", "a.rb", "class A"],
      ["b.txt", "b.py", "class A"],
      ["c.py", "c.txt", "class A"],
      ["d.txt", "d.md", "def f"],
      ["e.py", "e.own", "class A"],
      ["f.own", "f.py", null],
      ["g.txt", "g.own", null],
    ] as const;
    const tree = (side: 0 | 1) =>
      Object.fromEntries(names.map((row) => [row[side], body(row[0].repeat(4), "end " + side)]));
    const [from, to] = treesIn(cases, dir, tree(0), tree(1));
    const options = { from: from!, to: to!, renames: true };
    const found = await cases.repository(dir).diffRecords(options);
    expect(found!.files.map((file) => [file.oldPath, file.path, file.hunks[0]!.heading])).toEqual(names);
    const told = names.filter((row) => row[2] !== null).flatMap((row) => [row[0], row[1]]);
    await cases.expectDiff(dir, { ...options, folders: told, format: "patch" });
    cases.git(dir, "config", "--unset", "diff.own.xfuncname");
  });
});
