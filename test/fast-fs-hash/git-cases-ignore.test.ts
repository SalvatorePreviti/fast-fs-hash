import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";
import { askGitSync } from "./_run-git";

const cases = new GitCases("git-cases-ignore");
const isWindows = process.platform === "win32";
const BOM = String.fromCodePoint(0xfeff);

afterAll(() => cases.clean());

/** A .gitignore, the names it leaves out and those it does not. */
type Rules = readonly [text: string, ignored: readonly string[], kept: readonly string[]];

const RULES: Readonly<Record<string, Rules>> = {
  "blanks at a line's end": [
    "a   \nb\\ \nc\\  \nd\\\\ \ne\t\nf \\ \ng\\ \\ \n \nh \t \n  i\n",
    ["a", "b ", "c ", "d\\", "e\t", "f  ", "g  ", "h \t", "  i"],
    ["a ", "b", "c", "c  ", "d\\ ", "e", "f", "g ", "h", "i"],
  ],
  backslashes: [
    "a\\b\nc\\\\d\ne\\\n\\*f\ng\\?\nh\\[x]\n\\\\\n\\i/j\nk\\/l\n",
    ["ab", "c\\d", "*f", "g?", "h[x]", "\\", "i/j", "k/l"],
    ["a\\b", "cd", "e\\", "e", "xf", "gg", "hx"],
  ],
  "marks and slashes": [
    "\\#a\n\\!b\n#c\n!\n!!d\n!\\!b2\n//e\nf//g\n/\n\\/h\n",
    ["#a", "!b"],
    ["#c", "c", "!d", "!b2", "e", "f/g"],
  ],
  "a byte-order mark and carriage returns": [
    `${BOM}a\n${BOM}b\nc\r\nd\\\r\n\r\ne \r\nf\rg\nh/\r\n`,
    ["a", `${BOM}b`, "c", "e", "f\rg", "h/x"],
    ["b", "c\r", "d", "e "],
  ],
  "folders and stars": [
    "a/\nb/*\n!b/k\nc/**\n!c/k\nd/*/\n!d/k/\n",
    ["x/a/f", "b/m", "b/n/k", "c/m/k", "d/m/f"],
    ["a", "b/k", "c/k", "d/f", "d/k/f"],
  ],
  "only some names kept": [
    "*\n!*/\n!*.c\n!.gitignore\n",
    ["a", "d/b", "d/e/f"],
    ["a.c", "d/b.c", "d/e/f.c", ".gitignore"],
  ],
  "below an ignored folder": [
    "out\n!out/keep\n!keep\n",
    ["out/keep", "out/a", "in/out/keep"],
    ["in/keep", "keep", "outer"],
  ],
  "a folder back, its content by the star": [
    "/w/*\n!/w/in\n/w/in/*\n!/w/in/f\n",
    ["w/a", "w/in/g", "w/in/h/f"],
    ["w/in/f", "v/w/a"],
  ],
  "two stars": [
    "**/a1\nb1/**\nc1/**/d\ne1**f\n***/g1\nh1/**/\n**/i1/**/j\nk1/***/l\n**m1\n",
    ["a1", "x/a1", "b1/x/y", "c1/d", "c1/x/y/d", "e1f", "e1xf", "x/y/g1", "h1/x/f", "i1/j", "z/i1/q/j", "n/m1", "xm1"],
    ["b2/x", "c1/x/y/e", "e1/f", "h1/f", "i1/q/k"],
  ],
  "a name that starts another": [
    "git/\nlog\n/sub/one\n",
    ["git/a", "x/log", "log2/log", "sub/one/a"],
    ["git-foo/a", "logs", "sub/one2", "x/sub/one/a", "xlog"],
  ],
  classes: [
    "a[[:digit:]]\nb[!a-c]\nc[^x]\nd[]x]\ne[a-]\ng[[:upper:][:space:]]z\nh[\\]]\ni[a-\\c]\nj[--0]\nk[!]a]\nl[[:nope:]]\nm[a\n",
    ["a1", "bd", "cy", "d]", "dx", "e-", "ea", "g z", "h]", "ib", "j.", "j-", "j0", "kb"],
    ["ax", "ba", "cx", "eb", "g1z", "h\\", "k]", "ka", "l:", "ln", "m[a"],
  ],
  "a path named like its folder": ["x/y\n/x\n", ["x/y", "x/z"], ["z/x", "z/x/y"]],
  "long rules and names": [
    `${"p".repeat(200)}\n${"*a".repeat(30)}\n${"s".repeat(5000)}\n${`${"q".repeat(200)}/`.repeat(20)}x\n`,
    ["p".repeat(200), `z/${"p".repeat(200)}/z`, "a".repeat(40)],
    ["p".repeat(199), "a".repeat(29)],
  ],
};

describe("GitRepository.isIgnored", () => {
  it("judges names by every odd rule as git check-ignore does", async () => {
    const { dir, rules } = cases.kept(() => {
      const dir = cases.init();
      const rules = Object.values(RULES);
      // Each text is a .gitignore of a folder of its own, its names asked below it: no file is there
      cases.puts(dir, Object.fromEntries(rules.map(([text], i) => [`s${i}/.gitignore`, text])));
      return { dir, rules };
    });
    const all = rules.flatMap(([, ignored, kept], i) => [...ignored, ...kept].map((name) => `s${i}/${name}`));
    const ignored = rules.flatMap(([, names], i) => names.map((name) => `s${i}/${name}`));
    expect(await cases.expectIgnored(dir, all)).toEqual(ignored);
  });

  it("judges a folder asked with a `/` at its end also as the path with its `/`, by the rules above and its own", async () => {
    const { dir, names } = cases.kept(() => {
      const dir = cases.init();
      for (const name of ["inner", "nest", "keepnest"]) {
        cases.git(dir, "init", "-q", name);
      }
      cases.puts(dir, {
        ".gitignore":
          "all/*\ngone/*\nfile/*\nglob/**\n**/deep/*\ndirs/*/\ngonedirs/*/\nfiledirs/*/\nneg/*\n!neg/\nover/*\nnest/*\n",
        ".git/info/exclude": "excluded/*\n",
        "all/f": "",
        file: "",
        "glob/f": "",
        "in/deep/f": "",
        "dirs/f": "",
        filedirs: "",
        "neg/f": "",
        "b/.gitignore": "*\n!x\n",
        "b/x/f": "",
        "own/.gitignore": "*\n",
        "own2/.gitignore": "/*\n",
        "ownd/.gitignore": "*/\n",
        "ownnot/.gitignore": "*.c\n",
        "over/.gitignore": "!*\n",
        "excluded/f": "",
        "inner/.gitignore": "*\n",
        "keepnest/.git/info/exclude": "*\n",
        "left/.git": "gitdir: ../none\n",
        "left/.gitignore": "*\n",
      });
      const names = ["all", "all/", "all/f", "gone/", "file/", "glob/", "in/deep/", "deep/", "dirs/", "gonedirs/"];
      names.push("filedirs/", "neg", "neg/", "b/x", "b/x/", "own", "own/", "own2/", "ownd/", "ownnot/", "over/");
      names.push("excluded/", "inner", "inner/", "nest/", "keepnest/", "left/");
      return { dir, names };
    });
    expect(await cases.expectIgnored(dir, names)).toEqual([
      "all/",
      "all/f",
      "gone/",
      "file/",
      "glob/",
      "in/deep/",
      "deep/",
      "dirs/",
      "neg/",
      "b/x/",
      "own/",
      "own2/",
      "ownd/",
      "excluded/",
      "inner/",
      "nest/",
      "left/",
    ]);
    // A folder-only line of its own alone, none above
    const lone = cases.init();
    cases.puts(lone, { "ownd/.gitignore": "*/\n" });
    expect(await cases.expectIgnored(lone, ["ownd", "ownd/", "gone/"])).toEqual(["ownd/"]);
  });

  it("judges the work tree's top by the lines of stars alone, whichever way it is asked", async () => {
    const dir = cases.init();
    cases.puts(dir, { "all/f": "" });
    const asked = [".", "./", "all/..", dir, `${dir}/`];
    const rows: readonly (readonly [rules: string, exclude: string, ignored: boolean])[] = [
      ["*", "", true],
      ["**", "", true],
      ["*\n!/\n!*/\n!/*\n!**/*", "", true],
      ["*\n!*", "", false],
      ["/*\n/**\n**/*\n/\n//\n*/\n?\nall", "", false],
      ["!all", "*", true],
      ["!*", "*", false],
      ["", "", false],
    ];
    for (const [rules, exclude, ignored] of rows) {
      cases.puts(dir, { ".gitignore": `${rules}\n`, ".git/info/exclude": `${exclude}\n` });
      expect([rules, exclude, await cases.expectIgnored(dir, asked)]).toEqual([rules, exclude, ignored ? asked : []]);
    }
  });

  it("takes a line of a `/` alone for a folder with no name: one asked with its `/`, when on disk", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, {
        "own/.gitignore": "/\n",
        "own/in/f": "",
        "kept/.gitignore": "*\n!/\n",
        "back/.gitignore": "/\n!/\n",
      });
      return dir;
    });
    expect(await cases.expectIgnored(dir, ["own", "own/", "own/in/", "own/gone/", "kept/", "kept/f", "back/"])).toEqual(
      ["own/", "own/in/", "kept/f"],
    );
  });

  it("takes a path ending in `/.` or `/..` for the folder it leads to, with its `/`", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, { ".gitignore": "all/*\ngone/\ndot./*\n", "all/b/f": "", file: "" });
      return dir;
    });
    const asked = [
      "all",
      "all/.",
      "all/b/..",
      "all/b/../.",
      "all/gone/..",
      "gone",
      "gone/.",
      "gone/x/..",
      "dot.",
      "file/.",
    ];
    const ignored = ["all/.", "all/b/..", "all/b/../.", "all/gone/..", "gone/.", "gone/x/.."];
    expect(await cases.expectIgnored(dir, asked)).toEqual(ignored);

    // Against the working directory
    const helper = fileURLToPath(new URL("_child-process-helper.mjs", import.meta.url));
    const names = [".", "./", "b/..", "..", "b"];
    const own = spawnSync(process.execPath, [helper, JSON.stringify({ mode: "ignored-here", dir, names })], {
      cwd: `${dir}/all`,
      encoding: "utf8",
      env: cases.env,
      timeout: 20_000,
    });
    const said = askGitSync(`${dir}/all`, ["check-ignore", "--no-index", ...names], { env: cases.env });
    expect(said.out.toString().trim().split("\n")).toEqual([".", "./", "b/..", "b"]);
    expect(JSON.parse(own.stdout)).toEqual([true, true, true, false, true]);
  });

  it.skipIf(isWindows)(
    "tells nothing wrong while no descriptor is left, and all again once they are back, keeping none of a failed read",
    () => {
      const files = { ".gitattributes": "* mark\n", "a/.gitignore": "f\n", changed: "1\n", same: "needle\n" };
      const dir = cases.repo(files);
      cases.puts(dir, { "a/f": "", "a/b/f": "", "plain/f": "", top: "", changed: "22\n" });
      mkdirSync(`${dir}/linked`);
      symlinkSync("../a/.gitignore", `${dir}/linked/.gitignore`); // which git reads no rules from
      const id = cases.git(dir, "rev-parse", "HEAD:same").toString().trim();
      const helper = fileURLToPath(new URL("_child-process-helper.mjs", import.meta.url));
      const args = [process.execPath, helper, JSON.stringify({ mode: "no-descriptor", dir })];
      const r = spawnSync("sh", ["-c", 'ulimit -n 64 && exec "$0" "$1" "$2"', ...args], {
        encoding: "utf8",
        env: cases.env,
        timeout: 20_000,
      });

      const tracked = [".gitattributes", "a/.gitignore", "changed", "same"];
      const right = [
        true,
        false,
        false,
        false,
        "false",
        "false",
        dir,
        "modified",
        "set",
        id,
        tracked,
        ["linked/.gitignore", "plain/f", "top"],
        [" M changed", "?? linked/", "?? plain/", "?? top"],
        ["same"],
        "refs/heads/main",
        ["refs/heads/main"],
        1,
        id,
        "needle\n",
        tracked.length,
        1,
      ];
      const [none, after] = JSON.parse(r.stdout) as [unknown[][], unknown[][]];
      expect(after).toEqual(Array.from({ length: 7 }, () => right));
      expect(none.map((answers) => answers.map((answer, i) => answer ?? right[i]))).toEqual(after);
      expect([none[0]![2], none[0]![3]]).toEqual([false, false]); // no rules of their own, by one that knew the rest
      expect(none.map(([ignored]) => ignored)).toEqual(Array.from({ length: 7 }, () => null));
    },
  );

  it("ends on patterns of many stars, each tried at no more places than the name has", () => {
    const { dir, long } = cases.kept(() => {
      const dir = cases.init();
      const long = "a".repeat(200);
      const stars = "a*".repeat(12);
      const folders = "**/a/".repeat(12);
      // Tried at every place for every star, each takes over 10^15 steps
      const rules = [`${stars}b`, `${stars}/b`, `/w/${stars}`, `${folders}b`, `${stars}c`];
      cases.puts(dir, { ".gitignore": `${rules.join("\n")}\n` });
      return { dir, long };
    });
    const names = [long, `w/${long}/x`, `${"a/".repeat(100)}x`, `${long}c`];
    const helper = fileURLToPath(new URL("_child-process-helper.mjs", import.meta.url));
    const own = spawnSync(process.execPath, [helper, JSON.stringify({ mode: "ignored-here", dir, names })], {
      cwd: dir,
      encoding: "utf8",
      env: cases.env,
      timeout: 20_000,
    });
    expect([own.signal, own.stdout && JSON.parse(own.stdout)]).toEqual([null, [false, true, false, true]]);
    // Before 2.41 git tries every place for every star too (its release notes: wildmatch), and does not end
    if (gitIs(41)) {
      const said = askGitSync(dir, ["check-ignore", "--no-index", ...names], { env: cases.env });
      expect(said.out.toString()).toBe(`${names[1]}\n${names[3]}\n`);
    }
  });

  it("finds no rule in a file of UTF-16, with a mark or in big-endian order", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      const text = Buffer.from(`${BOM}out/\n*.log\n`, "utf16le");
      cases.puts(dir, {
        "marked/.gitignore": text,
        "big/.gitignore": Buffer.from(text.subarray(2)).swap16(),
        "plain/.gitignore": "out/\n*.log\n",
      });
      return dir;
    });
    const names = ["marked", "big", "plain"].flatMap((name) =>
      ["a.log", "out/f", "o"].map((file) => `${name}/${file}`),
    );
    expect(await cases.expectIgnored(dir, names)).toEqual(["plain/a.log", "plain/out/f"]);
  });

  it.each([true, false])("folds letters of rules and folders where core.ignoreCase is %s", async (fold) => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.git(dir, "config", "core.ignoreCase", String(fold));
      cases.puts(dir, { ".gitignore": "*.LOG\nBuild/\n/Src/[A-C]x\n!KEEP.log\n[[:upper:]]q\n" });
      return dir;
    });
    const names = ["a.log", "a.LOG", "build/x", "Build/x", "src/bx", "Src/Bx", "Src/cx", "keep.LOG", "zq", "Zq"];
    expect(await cases.expectIgnored(dir, names)).toEqual(
      fold
        ? ["a.log", "a.LOG", "build/x", "Build/x", "src/bx", "Src/Bx", "Src/cx", "zq", "Zq"]
        : ["a.LOG", "Build/x", "Src/Bx", "keep.LOG", "Zq"],
    );
  });

  it("reads the user's rules by what core.excludesFile says, a missing file, an empty value and the default", async () => {
    const dir = cases.init();
    const home = `${dir}-home`;
    const env = { ...cases.env, HOME: home, XDG_CONFIG_HOME: undefined };
    cases.puts(home, { ".config/git/ignore": "default\n", rules: "home\n" });
    cases.puts(dir, { rules: "top\n", default: "", home: "", top: "", "in/top": "" });
    const names = ["default", "home", "top", "in/top"];
    const left = [];
    for (const value of [undefined, "", "~/rules", "rules", "none", `${home}/rules`]) {
      if (value !== undefined) {
        cases.git(dir, "config", "core.excludesFile", value);
      }
      left.push((await cases.expectIgnored(dir, names, env)).join(" "));
      await cases.expectUntracked(dir, undefined, { env });
    }
    expect(left).toEqual(["default", "", "home", "top in/top", "", "home"]);
  });
});

describe("GitRepository.untracked", () => {
  it("stands a folder for its files as git does: empty, with ignored ones alone, in an ignored one, beside tracked", async () => {
    const dir = cases.keptRepo({ "kept/tracked": "1\n", "ig/tracked": "1\n", "mix/tracked": "1\n" }, (dir) => {
      cases.puts(dir, {
        ".gitignore": "ig\n*.o\nz/\n",
        "kept/new": "",
        "ig/new": "",
        "ig/deep/new": "",
        "only-o/a.o": "",
        "only-o/b/c.o": "",
        "mix/a.o": "",
        "both/a.o": "",
        "both/a.c": "",
        "both/in/a.c": "",
        "y/z/a": "",
      });
      for (const name of ["empty", "ig/empty", "z", "both/empty", "nest/empty"]) {
        mkdirSync(`${dir}/${name}`, { recursive: true });
      }
    });
    const [whole] = await cases.expectUntracked(dir);
    expect(whole).toEqual([".gitignore", "both/a.c", "both/in/a.c", "kept/new"]);
    for (const folders of [
      ["kept"],
      ["only-o"],
      ["mix"],
      ["both"],
      ["both/in", "y"],
      ["empty"],
      ["z"],
      ["nest"],
      ["ig"],
      ["ig/deep"],
      ["i"],
      ["i", "x"],
    ]) {
      await cases.expectUntracked(dir, folders);
    }
  });

  it("lists an ignored folder by itself where a folder asked is a prefix of its name, or it", async () => {
    const dir = cases.keptRepo({ ".gitignore": "ig/\n" }, (dir) => cases.puts(dir, { "ig/x/y": "" }));
    for (const folder of ["i", "ig", "ig/"]) {
      const [, , , ignored] = await cases.expectUntracked(dir, [folder]); // ignored, by folder
      expect([folder, ignored]).toEqual([folder, ["ig/"]]);
    }
  });

  it("tells repositories nested in ignored folders and beside, with a commit and without", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, { ".gitignore": "ig/\n*.r\n" });
      for (const name of ["ig/a", "out/b", "c.r", "out/d.r"]) {
        cases.git(dir, "init", "-q", name);
        cases.puts(dir, { [`${name}/f`]: "" });
      }
      cases.commit(`${dir}/out/b`);
      cases.puts(dir, { "ig/f": "", "out/f": "" });
      return dir;
    });
    const lists = await cases.expectUntracked(dir);
    expect(lists[0]).toEqual([".gitignore", "out/b/", "out/f"]);
    await cases.expectUntracked(dir, ["out"]);
    await cases.expectStates(dir, { "ig/f": "ignored", "out/f": "untracked" }, { ignored: true });
  });

  it("lists folders whose .git is a leftover: a file leading nowhere or of text, an empty folder", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, {
        "s1/.git": "gitdir: ../none\n",
        "s1/f": "",
        "s2/.git": "text\n",
        "s2/f": "",
        "s3/f": "",
        s: "",
      });
      mkdirSync(`${dir}/s3/.git`);
      return dir;
    });
    const lists = await cases.expectUntracked(dir);
    expect(lists.slice(0, 2)).toEqual([
      ["s", "s1/f", "s2/f", "s3/f"],
      ["s", "s1/", "s2/", "s3/"],
    ]);
  });

  it.skipIf(isWindows || process.getuid?.() === 0)(
    "reads rules through a link outside the work tree alone, and none from a folder or a file it may not read",
    async () => {
      const dir = cases.init();
      cases.git(dir, "config", "core.excludesFile", `${dir}/user`);
      cases.puts(dir, {
        "rules/by-link": "linked\n",
        "rules/by-user": "user-linked\n",
        linked: "",
        "user-linked": "",
        "a/linked": "",
        "c/closed": "",
        "c/.gitignore": "closed\n",
        "d/x": "",
        "lnk.target/f": "",
      });
      rmSync(`${dir}/.git/info`, { recursive: true, force: true });
      mkdirSync(`${dir}/.git/info`);
      symlinkSync("../../rules/by-link", `${dir}/.git/info/exclude`);
      symlinkSync("rules/by-user", `${dir}/user`);
      symlinkSync("../rules/by-link", `${dir}/a/.gitignore`);
      mkdirSync(`${dir}/d/.gitignore`);
      chmodSync(`${dir}/c/.gitignore`, 0);
      expect(await cases.expectIgnored(dir, ["linked", "user-linked", "a/linked", "c/closed", "d/x"])).toEqual([
        "linked",
        "user-linked",
        "a/linked",
      ]);
      await cases.expectUntracked(dir);

      unlinkSync(`${dir}/.git/info/exclude`);
      expect(await cases.expectIgnored(dir, ["linked", "a/linked"])).toEqual([]); // a .gitignore that is a link is none
      symlinkSync("lnk.target", `${dir}/lnk`);
      cases.puts(dir, { ".gitignore": "lnk/\n" });
      expect(await cases.expectIgnored(dir, ["lnk", "lnk.target/f"])).toEqual([]); // a link is no folder
      const [untracked] = await cases.expectUntracked(dir);
      expect(untracked).toContain("lnk");
    },
  );

  it("tells a file of a nested repository by the rules of the repository asked, its top's .gitignore a plain one", async () => {
    const dir = cases.repo({ ".gitignore": "*.o\n!keep.o\nn/sub/\n", "s/.gitignore": "*.s\n", "own/f": "1\n" });
    cases.puts(dir, { ".git/info/exclude": "*.out\n" });
    cases.git(dir, "config", "core.ignoreCase", "false");
    cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-l`);
    const mine = `${dir}/mine`;
    cases.puts(dir, { mine: "*.mine\n" });
    for (const top of [dir, `${dir}-l`]) {
      const nested = ["n", "s/n", "own", "sub", "bad"];
      for (const name of nested) {
        cases.git(top, "init", "-q", name);
        cases.puts(`${top}/${name}`, { ".gitignore": "!y.o\n*.tmp\n/only\n", "d/.gitignore": "deep\n" });
        cases.puts(`${top}/${name}`, { ".git/info/exclude": "*.in\n" });
        cases.git(`${top}/${name}`, "config", "core.excludesFile", mine);
        cases.git(`${top}/${name}`, "config", "core.ignoreCase", "true");
      }
      cases.commit(`${top}/sub`);
      cases.git(top, "-c", "advice.addEmbeddedRepo=false", "add", "sub"); // a submodule
      writeFileSync(`${top}/bad/.git/config`, "[core\n");
      const files = [
        "x.o",
        "y.o",
        "keep.o",
        "x.out",
        "x.tmp",
        "x.TMP",
        "x.in",
        "x.mine",
        "x.s",
        "only",
        "sub/f",
        "d/deep",
      ];
      const paths = nested.flatMap((name) => [name, `${name}/`, ...files.map((file) => `${name}/${file}`)]);
      const out = (name: string) => [
        "x.o",
        "x.out",
        "x.tmp",
        ...(name === "s/n" ? ["x.s"] : []),
        "only",
        ...(name === "n" ? ["sub/f"] : []),
        "d/deep",
      ];
      expect(await cases.expectIgnored(top, paths)).toEqual(
        nested.flatMap((name) => out(name).map((file) => `${name}/${file}`)),
      );
      const repository = cases.repository(top);
      const asked = paths.map((path) => `${top}/${path}`);
      expect(await repository.isIgnored(asked)).toEqual(repository.isIgnoredSync(asked));
      // The nested repository asked by itself goes by its own rules
      expect(await cases.expectIgnored(`${top}/n`, files)).toEqual([
        "x.tmp",
        "x.TMP",
        "x.in",
        "x.mine",
        "only",
        "d/deep",
      ]);
    }
  });

  it("reads a tracked .gitignore gone from disk as git does, and a linked work tree by the common info/exclude", async () => {
    const dir = cases.repo({ ".gitignore": "x\n", "s/.gitignore": "y\n", "s/k": "" });
    const linked = `${dir}-l`;
    cases.git(dir, "worktree", "add", "-q", "--detach", linked);
    cases.puts(dir, { ".git/info/exclude": "common\n", ".git/worktrees/own/info/exclude": "" });
    cases.puts(linked, { common: "", x: "", "s/y": "", z: "" });
    cases.puts(cases.git(linked, "rev-parse", "--absolute-git-dir"), { "info/exclude": "z\n" });
    expect(await cases.expectIgnored(linked, ["common", "x", "s/y", "z"])).toEqual(["common", "x", "s/y"]);
    await cases.expectUntracked(linked);
    const states = { common: "ignored", x: "ignored", "s/y": "ignored", z: "untracked" } as const;
    await cases.expectStates(linked, states, { ignored: true });

    cases.puts(dir, { x: "", "s/y": "" });
    unlinkSync(`${dir}/.gitignore`);
    unlinkSync(`${dir}/s/.gitignore`);
    expect(await cases.expectIgnored(dir, ["x", "s/y"])).toEqual([]);
    await cases.expectStates(dir, { x: "untracked", "s/y": "untracked", ".gitignore": "deleted" }, { ignored: true });
    await cases.expectUntracked(dir);
  });
});
