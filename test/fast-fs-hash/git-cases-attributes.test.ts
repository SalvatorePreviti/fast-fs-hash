import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-cases-attributes");
const isWindows = process.platform === "win32";
const BOM = String.fromCodePoint(0xfeff);

afterAll(() => cases.clean());

/** A .gitattributes and the names judged by it, some it gives a state and some it does not. */
type Rules = readonly [text: string, names: readonly string[]];

/** A line of `length` bytes: `start`, what `fill` repeats, then `end`. */
const line = (length: number, start: string, fill: string, end = ""): string =>
  start + fill.repeat(length - start.length - end.length) + end;

const LENGTHS = [2046, 2047, 2048, 2049, 5000];

const RULES: Readonly<Record<string, Rules>> = {
  "quoted patterns": [
    '"\\303\\251.t" k=1\n"a\\tb" k=2\n"q\\"q" k=3\n"b\\\\\\\\s" k=4\n"open k=5\n"x y"z k=6\n"oct\\9" k=8\n"" k=9\nlast k=10\n',
    ["é.t", "a\tb", 'q"q', "b\\s", "open", "x y", "x yz", '"x', "oct9", "last", '"open'],
  ],
  "blanks, tabs, form feeds, carriage returns": [
    "  \t a k=1\nb\tk=2 \t\nc k=3\r\nd\fk=4\ne k=5\fj\nf\vk=6\n \r\n\r\ng k\r\nh -k\r\n",
    ["a", "b", "c", "d", "e", "f", "g", "h", "d\fk=4"],
  ],
  "a byte-order mark": [`${BOM}a k=1\n${BOM}b k=2\n`, ["a", "b", `${BOM}a`, `${BOM}b`]],
  "a line too long by its value": [
    `${LENGTHS.map((length) => `${line(length, `f${length} k=`, "a")}\n`).join("")}after k=1\n`,
    [...LENGTHS.map((length) => `f${length}`), "after"],
  ],
  "a line too long by blanks, a comment, a carriage return": [
    LENGTHS.map((length) =>
      [
        line(length, `b${length} k=1`, " "),
        line(length, `r${length} k=1`, " ", "\r"),
        line(length, `c${length} k=1 # `, "c"),
        line(length, "# ", "c"),
      ].join("\n"),
    ).join("\n"),
    LENGTHS.flatMap((length) => [`b${length}`, `r${length}`, `c${length}`]),
  ],
  "a last line at the limit": [line(2047, "end k=", "a"), ["end"]],
  "a last line over it": [`a k=1\n${line(2048, "end k=", "a")}`, ["a", "end"]],
  "states odd in form": [
    '1 k -k\n2 -k k=3\n3 k !k\n4 -k=1\n5 !k=1\n6 k=\n7 k="a b"\n8 - k\n9 ! k\n10 --k j\n11 k==\n12 k=a=b j\n13 =k j\n14 k,j\n15 K\n',
    Array.from({ length: 15 }, (_, i) => String(i + 1)),
  ],
  "names of odd letters": [
    '"a\\nb" k=1\nc:d k=2\n[ab]x k=3\n"sp ace" k=4\n*é* k=5\n?ü k=6\n[é]z k=7\n',
    ["a\nb", "c:d", "ax", "[ab]x", "sp ace", "xéy", "aü", "ü", "éz"],
  ],
  "comments and negative patterns": [
    '  # k\n\\#h k=1\n"#q" k=2\n\\!n k=3\n!m k=4\n"!o" k=5\nz k=6\n',
    ["#", "#h", "#q", "!n", "!m", "m", "!o", "o", "z"],
  ],
  slashes: [
    "/ k=1\n// k=2\n//a k=3\nb// k=4\n/**/c k=5\n**/ k=6\n/** j\nd/**/** k=7\n/e/f k=8\ng/ k=9\n",
    ["a", "b/x", "b", "x/c", "c", "d/e/f", "d/e", "d", "q/r", "e/f", "x/e/f", "g", "g/x"],
  ],
  "a NUL in a line": ["a k=1\0 j\nb\0c k=2\nd k=3\n", ["a", "b", "d"]],
};

describe("GitRepository.attribute", () => {
  it("reads every odd line of a .gitattributes as git check-attr does", async () => {
    const { dir, folders, rules } = cases.kept(() => {
      const dir = cases.init();
      const folders = Object.keys(RULES).map((_, i) => `s${i}`);
      const rules = Object.values(RULES);
      cases.puts(dir, Object.fromEntries(rules.map(([text], i) => [`${folders[i]}/.gitattributes`, text])));
      return { dir, folders, rules };
    });
    const paths = rules.flatMap(([, names], i) => names.map((name) => `${folders[i]}/${name}`));
    const states = await cases.expectAttributes(dir, paths, "k");
    await cases.expectAttributes(dir, paths, "j");
    await cases.expectAttributes(dir, paths, "K");

    // Each text gives some name a state
    const given = folders.map((folder) =>
      paths.some((path) => path.startsWith(`${folder}/`) && states[path] !== "unspecified"),
    );
    expect(Object.keys(RULES).map((title, i) => [title, given[i]])).toEqual(
      Object.keys(RULES).map((title) => [title, true]),
    );
    expect([states["s3/f2047"]?.length, states["s3/f2048"], states["s3/after"]]).toEqual([
      2047 - "f2047 k=".length,
      "unspecified",
      "1",
    ]);
  });

  it("expands macros nested thousands deep, in a ring, named oddly, unset, left out or given a value", async () => {
    const depth = 3000;
    const chain = Array.from({ length: depth }, (_, i) => `[attr]m${depth - i} m${depth - i - 1}\n`).join("");
    const text = [
      `${chain}x m${depth}`,
      "[attr]me me k",
      "y me",
      "[attr]r1 r2",
      "[attr]r2 r1 k",
      "z r1",
      "[attr] k",
      "[attr]a b k",
      "[attr]-d k",
      "d d",
      "[attr]s/l k",
      "e s/l",
      '"[attr]q" k',
      "[attr]mac k=1 -j",
      "u -mac",
      "v !mac",
      "w mac=3",
      "t mac",
      "o mac k=own",
      "p k=own mac",
    ].join("\n");
    const dir = cases.keptRepo({ ".gitattributes": `${text}\n` });
    const paths = ["x", "y", "z", "d", "e", "u", "v", "w", "t", "o", "p", "[attr]q", "a", "b"];
    for (const name of ["k", "j", "m0", `m${depth}`, "me", "r1", "mac"]) {
      const states = await cases.expectAttributes(dir, paths, name);
      expect(states[name.startsWith("m0") || name === `m${depth}` ? "x" : "t"]).toBe(
        { k: "1", j: "unset", m0: "set", [`m${depth}`]: "set", mac: "set" }[name] ?? "unspecified",
      );
    }
  });

  it("takes a path ending in `/.` or `/..` for the folder it leads to, as with a `/`", async () => {
    const dir = cases.keptRepo({ ".gitattributes": "* k=name\nall/ k=folder\n" }, (dir) =>
      cases.puts(dir, { "all/b/f": "" }),
    );
    expect(await cases.expectAttributes(dir, ["all", "all/", "all/.", "all/b/..", "all/b/../."])).toEqual({
      all: "name",
      "all/": "folder",
      "all/.": "folder",
      "all/b/..": "folder",
      "all/b/../.": "folder",
    });
  });

  it.skipIf(isWindows || process.getuid?.() === 0)(
    "takes a file it cannot read, a folder or a link in its place for none, as git does",
    async () => {
      const dir = cases.init();
      const global = `${dir}/global`;
      cases.git(dir, "config", "core.attributesFile", global);
      cases.puts(dir, {
        ".gitattributes": "* k=top\n",
        "closed/.gitattributes": "x k=closed\n",
        rules: "x k=linked\n",
      });
      chmodSync(`${dir}/closed/.gitattributes`, 0);
      mkdirSync(`${dir}/folder/.gitattributes`, { recursive: true });
      mkdirSync(`${dir}/link`);
      symlinkSync("../rules", `${dir}/link/.gitattributes`);
      mkdirSync(`${dir}/.git/info/attributes`, { recursive: true });
      mkdirSync(global);
      const paths = ["x", "closed/x", "folder/x", "link/x"];
      const states = await cases.expectAttributes(dir, paths);
      expect(states).toEqual({ x: "top", "closed/x": "top", "folder/x": "top", "link/x": "top" });

      // Outside the work tree a link is followed
      rmSync(`${dir}/.git/info/attributes`, { recursive: true });
      symlinkSync("../../rules", `${dir}/.git/info/attributes`);
      rmSync(global, { recursive: true });
      symlinkSync("rules", global);
      expect(await cases.expectAttributes(dir, ["x", "y"])).toEqual({ x: "linked", y: "top" });
    },
  );

  it("finds the user's file by the last value set, empty or marked optional too", async () => {
    const dir = cases.init();
    cases.puts(dir, { A: "x k=A\n", B: "x k=B\n", "../home/xdg/git/attributes": "x k=xdg\n" });
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    const rows: [files: string[], state: string | undefined][] = [
      [[], "xdg"],
      [[""], "unspecified"],
      [[`${dir}/A`], "A"],
      [[`${dir}/A`, `${dir}/B`], "B"],
      [[`${dir}/A`, ""], "unspecified"],
      [[`${dir}/none`], "unspecified"],
    ];
    if (gitIs(52)) {
      rows.push([[`:(optional)${dir}/A`], "A"], [[`${dir}/A`, `:(optional)${dir}/none`], undefined]);
      if (!isWindows) {
        rows.push([["/dev/null"], "unspecified"], [[":(optional)/dev/null"], "unspecified"]); // read as an empty file
      }
    }
    try {
      for (const [files, wanted] of rows) {
        const lines = files.map((name) => `\tattributesFile = ${name}\n`).join("");
        writeFileSync(`${dir}/.git/config`, `${own}[core]\n${lines}`);
        const state = (await cases.expectAttributes(dir, ["x"])).x;
        expect([files, state]).toEqual([files, wanted ?? state]);
      }
      if (gitIs(52)) {
        // a path through a file: git's stat fails
        writeFileSync(`${dir}/.git/config`, `${own}[core]\n\tattributesFile = :(optional)${dir}/A/x\n`);
        expect(await cases.attributes(dir, ["x"], "k")).toBeNull();
        expect(cases.repository(dir).attributeSync([`${dir}/x`], "k")).toEqual([null]);
      }
    } finally {
      rmSync(`${cases.dir}/home/xdg`, { recursive: true });
    }
  });

  it("reads the file on disk in a conflict, and our side's in the index once it is gone", async () => {
    const dir = cases.repo({ ".gitattributes": "x k=base\n" });
    cases.git(dir, "checkout", "-q", "-b", "other");
    cases.puts(dir, { ".gitattributes": "x k=other\n" });
    cases.commit(dir);
    cases.git(dir, "checkout", "-q", "main");
    cases.puts(dir, { ".gitattributes": "x k=main\n" });
    cases.commit(dir);
    expect(() => cases.git(dir, "merge", "-q", "other")).toThrow("exit 1:");
    expect(await cases.expectAttributes(dir, ["x", "y"])).toEqual({ x: "other", y: "unspecified" });
    unlinkSync(`${dir}/.gitattributes`);
    expect(await cases.expectAttributes(dir, ["x", "y"])).toEqual({ x: "main", y: "unspecified" });
  });

  it("answers by the repository asked, its own rules alone in one nested, and from a folder below the top", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, {
        ".gitattributes": "/a/x k=1\nx j=1\n* o=outer\n",
        "a/.gitattributes": "/b/x k=2\n",
        "a/b/.gitattributes": "y k=3\n",
        "in/.gitattributes": "x k=inner\n",
      });
      cases.git(dir, "init", "-q", "in");
      writeFileSync(`${dir}/in/.git/info/attributes`, "y k=info\n");
      return dir;
    });
    expect(await cases.expectAttributes(`${dir}/a`, ["x", "b/x", "b/y"])).toEqual({ x: "1", "b/x": "2", "b/y": "3" });
    expect(await cases.expectAttributes(`${dir}/a/b`, ["x", "y"], "o")).toEqual({ x: "outer", y: "outer" });
    expect(await cases.expectAttributes(`${dir}/in`, ["x", "y", "z"])).toEqual({
      x: "inner",
      y: "info",
      z: "unspecified",
    });
    expect(await cases.expectAttributes(dir, ["in/x", "in/y"])).toEqual({ "in/x": "inner", "in/y": "unspecified" });
  });
});
