import { cpSync, existsSync, rmSync, utimesSync } from "node:fs";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, diffArgs, GitCases, INDEX } from "./_git-cases";

const cases = new GitCases("git-cases-diff");

afterAll(() => cases.clean());

/** An entry of a tree: its mode, the text of its blob (of a commit, its id) and its name. */
type Entry = readonly [mode: string, text: string, name: string];

/** The tree holding `entries`, the folders in their names made too, with no file on disk. */
function treeOf(dir: string, entries: readonly Entry[]): string {
  const ids = new Map<string, string>();
  const info = entries.map(([mode, text, name]) => {
    const id = mode === "160000" ? text : (ids.get(text) ?? cases.blob(dir, text));
    ids.set(text, id);
    return `${mode} ${id}\t${name}\0`;
  });
  cases.git(dir, "read-tree", "--empty");
  cases.gitIn(dir, info.join(""), "update-index", "-z", "--index-info");
  return cases.git(dir, "write-tree", "--missing-ok");
}

const plain = (names: readonly string[], text = "1\n"): Entry[] => names.map((name) => ["100644", text, name]);

/** Expects git's list both ways, in each format, with renames and in each of `folders`; gives statuses and names. */
async function expectBothWays(
  dir: string,
  from: string,
  to: string,
  folders: readonly (readonly string[])[] = [],
): Promise<string> {
  const [status] = await Promise.all([
    cases.expectDiff(dir, { from, to, format: "name-status" }),
    cases.expectDiff(dir, { from, to, format: "name-only" }),
    cases.expectDiff(dir, { from, to }),
    cases.expectDiff(dir, { from: to, to: from }),
    cases.expectDiff(dir, { from, to, renames: true }),
    cases.expectDiff(dir, { from: to, to: from, renames: true, format: "name-status" }),
    ...folders.map((asked) => cases.expectDiff(dir, { from, to, folders: asked })),
  ]);
  return Buffer.from(status!, "latin1").toString().replaceAll("\0", " ").trimEnd();
}

describe.each(BOTH_FORMATS)("GitRepository.diff, %s", (_name, init) => {
  it("orders a name that is a file on one side and a folder on the other beside those that sort between", async () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = cases.init(...init);
      const from = treeOf(dir, plain(["a", "a-b", "a.c", "b/x", "b-c", "b0"]));
      const to = treeOf(dir, [...plain(["a/z", "a-b", "a.c", "b", "b-c", "b0"]), ...plain(["a/y/x", "a0"], "2\n")]);
      return { dir, from, to };
    });
    const folders = [["a"], ["a/"], ["b"], ["b/"], ["b/x"], ["a", "b"], ["a-b", "a"], ["a/y"], ["a/z/"]];
    expect(await expectBothWays(dir, from, to, folders)).toBe("D a A a/y/x A a/z A a0 A b D b/x");
    expect(await cases.expectDiff(dir, { from, to: INDEX })).toContain("a/y/x");
  });

  it("takes the folders asked as whole names: a start of one, a file as a folder, a submodule, stars", async () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = cases.init(...init);
      const [one, two] = ["1", "2"].map((digit) => digit.repeat(init[0]?.endsWith("sha256") ? 64 : 40));
      const names = ["p", "p0/a", "p0/q/b", "p0/q2", "p1", "*", "s*/x", "sx/x"];
      const from = treeOf(dir, [...plain(names), ["160000", one!, "sub"]]);
      const to = treeOf(dir, [...plain(names, "2\n"), ["160000", two!, "sub"]]);
      return { dir, from, to };
    });
    const folders = [
      ["p"],
      ["p0"],
      ["p0/"],
      ["p/"],
      ["p0/q"],
      ["p0/q/", "p0/q"],
      ["sub"],
      ["sub/"],
      ["*"],
      ["s*"],
      ["n"],
    ];
    const lists = await Promise.all(
      folders.map((asked) => cases.expectDiff(dir, { from, to, folders: asked, format: "name-only" })),
    );
    expect(lists.map((list) => list!.replaceAll("\0", " ").trimEnd())).toEqual([
      "p",
      "p0/a p0/q/b p0/q2",
      "p0/a p0/q/b p0/q2",
      "",
      "p0/q/b",
      "p0/q/b",
      "sub",
      "sub",
      "*",
      "s*/x",
      "",
    ]);
  });

  it("compares a root commit, a merge, a tag, a commit with itself, and the empty tree on either side", async () => {
    const { dir, root, other, merge, tag, empty } = cases.kept(() => {
      const dir = cases.repo({ a: "1\n" }, ...init);
      const root = cases.git(dir, "rev-parse", "HEAD");
      cases.git(dir, "checkout", "-q", "-b", "other");
      cases.puts(dir, { b: "1\n" });
      const other = cases.commit(dir);
      cases.git(dir, "checkout", "-q", "main");
      cases.puts(dir, { a: "2\n" });
      cases.commit(dir);
      cases.git(dir, "merge", "-q", "-m", "m", "other");
      cases.git(dir, "tag", "-a", "-m", "t", "t", root);
      const [merge, tag] = cases.git(dir, "rev-parse", "HEAD", "t").split("\n");
      const empty = cases.gitIn(dir, "", "hash-object", "-t", "tree", "--stdin"); // known to git, stored nowhere
      return { dir, root, other, merge, tag, empty };
    });
    const rows: [from: string, to: string | undefined, names: string][] = [
      [root, merge!, "M a A b"],
      [other, merge!, "M a"],
      [empty, root, "A a"],
      [root, empty, "D a"],
      [tag!, root, ""],
      [tag!, undefined, "M a A b"],
      [empty, undefined, "A a A b"],
      [empty, empty, ""],
      [merge!, merge!, ""],
      [root, merge!.toUpperCase(), "M a A b"],
    ];
    const lists = await Promise.all(
      rows.map(([from, to]) => cases.expectDiff(dir, { from, to, format: "name-status" })),
    );
    expect(lists.map((list) => list!.replaceAll("\0", " ").trimEnd())).toEqual(rows.map(([, , names]) => names));
  });

  it("finds renames among same names, empty files, links, files cut or changed in part, and by filter", async () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = cases.init(...init);
      const lines = (start: string, count: number) =>
        Array.from({ length: count }, (_, i) => `${start}${i}\n`).join("");
      const from = treeOf(dir, [
        ...plain(["a"], lines("a", 50)),
        ...plain(["d/n", "e/n"], lines("b", 50)),
        ...plain(["z0", "z1"], ""),
        ...plain(["k"], lines("k", 10)),
        ...plain(["q"], lines("q", 200)),
        ...plain(["s"], "x"),
        ["120000", "some where", "l"],
        ["100755", lines("x", 30), "x"],
      ]);
      const to = treeOf(dir, [
        ...plain(["a2"], `${lines("a", 45)}other\n`),
        ...plain(["f/n", "g/m"], lines("b", 50)),
        ...plain(["y0"], ""),
        ...plain(["k2"], lines("k", 5) + lines("j", 5)),
        ...plain(["q"], lines("r", 200)),
        ...plain(["q2"], lines("q", 200)),
        ...plain(["s"], "x"),
        ["120000", "some where", "l2"],
        ["100644", "some where", "lf"],
        ["100644", lines("x", 30), "x2"],
      ]);
      return { dir, from, to };
    });
    await expectBothWays(dir, from, to);
    const filters = ["R", "D", "A", "M", "ADM", "r", "d", "R*", "T*"];
    await Promise.all([
      ...filters.map((filter) => cases.expectDiff(dir, { from, to, renames: true, filter })),
      ...[["f", "d"], ["f"], ["a", "a2"]].map((folders) => cases.expectDiff(dir, { from, to, renames: true, folders })),
    ]);
    const found = await cases.expectDiff(dir, { from, to, renames: true, format: "name-status", filter: "R" });
    const pairs = found!.split("\0").filter((field) => field !== "" && !/^R\d+$/.test(field));
    expect(pairs).toEqual(["a", "a2", "d/n", "f/n", "e/n", "g/m", "k", "k2", "l", "l2", "x", "x2", "z0", "y0"]);
  });

  it("takes a filter of both cases as git does: the kinds named, less those left out", async () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = cases.init(...init);
      const from = treeOf(dir, [...plain(["d", "m"]), ...plain(["ren"], "a\nb\nc\nd\ne\n"), ["120000", "x", "t"]]);
      const to = treeOf(dir, [
        ...plain(["m"], "2\n"),
        ...plain(["new"], "n\n"),
        ...plain(["ren2"], "a\nb\nc\nd\ne\n"),
        ...plain(["t"], "x"),
      ]);
      return { dir, from, to };
    });
    const filters = [
      "Md",
      "dM",
      "MDd",
      "Mdm",
      "Mm",
      "AMd",
      "Aa",
      "a",
      "Rr",
      "RAd",
      "Bd",
      "Xx",
      "ud",
      "abcdmrtux",
    ].concat(["*d", "d*", "*Md", "M*d", "**", "d*m", "abcdmrtux*", "*"]);
    const listed = new Map<string, string>();
    for (const filter of filters) {
      listed.set(filter, (await cases.expectDiff(dir, { from, to, filter, format: "name-status" }))!);
      await cases.expectDiff(dir, { from, to, filter, renames: true });
    }
    expect(["Md", "abcdmrtux", "*d"].map((filter) => listed.get(filter))).toEqual(["M\0m\0", "", ""]);
    expect(listed.get("Mm")).toBe(await cases.expectDiff(dir, { from, to, format: "name-status" }));
    const options = { from, to, filter: "Md" };
    expect(await cases.repository(dir).diff(options)).toEqual(cases.repository(dir).diffSync(options));
  });

  it("lists names of odd bytes as they are, and modes and kinds that change alone", async () => {
    const { dir, from, to } = cases.kept(() => {
      const dir = cases.init(...init);
      const names = ["a\nb", 'a"b', "a\tb", "é", "e\u{301}", "z", "Z", "a b", "a\\b"];
      const modes = ["100644", "100755", "120000", "100644"];
      const from = treeOf(dir, [...plain(names), ...modes.map((mode, i): Entry => [mode, "t", `m${i}`])]);
      const after = ["100755", "100644", "100644", "120000"];
      const to = treeOf(dir, [...plain(names, "2\n"), ...after.map((mode, i): Entry => [mode, "t", `m${i}`])]);
      return { dir, from, to };
    });
    expect(await expectBothWays(dir, from, to, [["é"], ["a\nb"], ["Z"], ["a\\b"]])).toBe(
      'M Z M a\tb M a\nb M a b M a"b M a\\b M e\u{301} M m0 M m1 T m2 T m3 M z M é',
    );
    await Promise.all(["T", "M", "t", "mt"].map((filter) => cases.expectDiff(dir, { from, to, filter })));
  });

  it("reads no diff setting, and answers the same from a folder below and inside the git directory", async () => {
    const dir = cases.repo({ a: "1\n2\n3\n", "d/b": "1\n" }, ...init);
    const from = cases.git(dir, "rev-parse", "HEAD");
    cases.git(dir, "mv", "a", "a2");
    cases.puts(dir, { "d/b": "2\n", "d/.gitattributes": "* -diff\n" });
    const to = cases.commit(dir);
    const before = await cases.expectDiff(dir, { from, to });
    for (const [key, value] of [
      ["diff.renames", "copies"],
      ["diff.noprefix", "true"],
      ["diff.relative", "true"],
      ["diff.algorithm", "patience"],
      ["diff.ignoreSubmodules", "all"],
      ["diff.interHunkContext", "4"],
    ] as const) {
      cases.git(dir, "config", key, value);
    }
    const index = await cases.expectDiff(dir, { from, to: INDEX });
    expect(index).toBe(before);
    for (const root of ["d", ".git", ".git/objects"]) {
      const repository = cases.repository(`${dir}/${root}`);
      expect(repository.diffSync({ from, to })?.toString("latin1")).toBe(before);
      expect(repository.diffSync({ from, to: INDEX })?.toString("latin1") ?? null).toBe(index);
    }
    const folders = ["d"];
    const below = cases.repository(`${dir}/d`).diffSync({ from, to, folders })?.toString("latin1");
    expect(below).toBe(await cases.expectDiff(dir, { from, to, folders }));
  });
});

it("asks git anew for other arguments, another environment or another input, and nothing while a fixture is built", async () => {
  const dir = cases.keptRepo({ a: "1\n" });
  const say = async (args: readonly string[], env = cases.env, input?: string) =>
    String(await cases.ask(dir, args, env, input)).trim();
  const [ident, hash] = [
    ["var", "GIT_AUTHOR_IDENT"],
    ["hash-object", "--stdin"],
  ] as const;
  expect(await say(ident)).toBe("a <a@b.c> 1700000000 +0000");
  expect(await say(ident, { ...cases.env, GIT_AUTHOR_NAME: "b" })).toBe("b <a@b.c> 1700000000 +0000");
  expect(await say(["diff", "--name-only", "HEAD"])).toBe("");
  expect(await say(["ls-tree", "--name-only", "HEAD"])).toBe("a");
  expect(await say(hash, cases.env, "1\n")).toBe("d00491fd7e5bb6fa28c517a0bb32b8b506539d4d");
  expect(await say(hash, cases.env, "2\n")).toBe("0cfbf08886fca9a91cb753ec8734c84fcbe52c9f");
  expect(() => cases.kept(() => cases.diff(dir, {}))).toThrow("A kept fixture's build calls GitCases.diff");
  expect(() => cases.kept(() => diffArgs({}))).toThrow("A kept fixture's build calls diffArgs");
});

it("gives the counts and the hunks of one question each as git does alone, a driver's algorithm on its own file", async () => {
  const dir = cases.kept(() => {
    const dir = cases.repo({
      ".gitattributes": "z diff=alg\n",
      a: "only\nx\nx\nx\n",
      z: "only\nx\nx\nx\n",
    });
    cases.git(dir, "config", "diff.alg.algorithm", "patience");
    cases.puts(dir, { a: "x\nx\nx\nonly\n", z: "x\nx\nx\nonly\n" });
    return dir;
  });
  const [counts, hunks] = await cases.expectForms(dir, {}, [{ format: "numstat" }, { format: "hunks" }]);
  expect(counts).toBe("1\t1\ta\0" + "3\t3\tz\0"); // patience keeps the one line of its own
  expect(hunks).toBe("M\0a\0@@ -1 +0,0 @@\n@@ -4,0 +4 @@\nM\0z\0@@ -0,0 +1,3 @@\n@@ -2,3 +4,0 @@\n");
});

it.skipIf(process.platform === "win32")(
  "starts nothing in a submodule at another commit than the index's, which git diff does not look into",
  async () => {
    const marker = `${cases.init()}/started`;
    const module = cases.repo({ ".gitattributes": "f filter=mark\n", f: "1\n" });
    cases.git(module, "config", "filter.mark.clean", `touch '${marker}'; cat`);
    const dir = cases.repo({ top: "1\n" });
    cpSync(module, `${dir}/s`, { recursive: true });
    cases.commit(dir);
    cases.git(`${dir}/s`, "commit", "-q", "--allow-empty", "-m", "moved");
    utimesSync(`${dir}/s/f`, 1, 1); // its stat no longer the index's: a look inside would clean it
    rmSync(marker, { force: true }); // git commit cleaned it there
    const asked = { format: "name-status" } as const;
    expect(await cases.expectDiff(dir, asked)).toBe("M\0s\0");
    expect(cases.repository(dir).statusSync([`${dir}/s`])).toEqual(["modified"]);
    expect(existsSync(marker)).toBe(false);
    // where git diff looks inside, it runs the filter there
    await cases.expectDiff(dir, { format: "hunks" });
    expect(existsSync(marker)).toBe(true);
  },
);
