import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { GitRepository, GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { addIndexExtension } from "./_git-index";
import { gitIs } from "./_git-version";
import { keeper, madeIn } from "./_kept";
import { askGitSync, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const TMP_DIR = tmpRoot("git-attribute");
const isWindows = process.platform === "win32";

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

type Env = Record<string, string | undefined>;

/** git with no user or system config but what a row writes under home and xdg; both sides read it. */
function envOf(dir: string): Env {
  return {
    ...process.env,
    HOME: join(dir, "home"),
    XDG_CONFIG_HOME: join(dir, "xdg"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
  };
}

const kept = keeper(import.meta.filename).kept;
let dirSeq = 0;

/** `path` made a repository holding one commit; returns it. */
function committed(path: string, env: Env): string {
  mkdirSync(path, { recursive: true });
  runGit(path, ["init", "-q"], { env });
  writeFileSync(join(path, "y"), "y");
  runGit(path, ["add", "y"], { env });
  runGit(path, ["-c", "user.name=a", "-c", "user.email=b", "commit", "-qm", "y"], { env });
  return path;
}

/** A work tree holding files (named from its top), its .git written by hand: git init is a process. */
function tree(files: Record<string, string>, config = ""): string {
  const dir = join(madeIn(TMP_DIR), `r${dirSeq++}`);
  const all = {
    ".git/HEAD": "ref: refs/heads/main\n",
    ".git/config": `[core]\n\trepositoryformatversion = 0\n${config}`,
    ...files,
  };
  for (const folder of ["objects", "refs", "info"]) {
    mkdirSync(join(dir, ".git", folder), { recursive: true });
  }
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

/** git check-attr's answer for each name, by attribute: one process. */
function checkAttr(dir: string, names: readonly string[], attributes: readonly string[]): Record<string, string[]> {
  const input = names.map((name) => `${name}\0`).join("");
  const said = runGit(dir, ["check-attr", "-z", "--stdin", ...attributes], { env: envOf(dir), input });
  const fields = said.toString().split("\0");
  const out: Record<string, string[]> = Object.fromEntries(attributes.map((attribute) => [attribute, []]));
  for (let i = 0; i + 2 < fields.length; i += 3) {
    out[fields[i + 1]!]!.push(fields[i + 2]!);
  }
  return out;
}

function gitAdd(dir: string, ...names: string[]): void {
  runGit(dir, ["add", ...names], { env: envOf(dir) });
}

function ask(dir: string, names: readonly string[], attribute: string, env: Env = envOf(dir)): (string | null)[] {
  return new GitRepository({ root: dir, env }).attributeSync(
    names.map((name) => join(dir, name)),
    attribute,
  );
}

function askAll(dir: string, names: readonly string[], attributes: readonly string[]): Record<string, unknown[]> {
  return Object.fromEntries(attributes.map((attribute) => [attribute, ask(dir, names, attribute)]));
}

/** A repeatable random index below n. */
function random(seed: number): (n: number) => number {
  let state = Math.imul(seed, 2654435761) >>> 0 || 1;
  return (n) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % n;
  };
}

const ATTRIBUTES = ["t", "u", "m1", "m2", "m3", "binary", "diff", "text"];
const ATOMS =
  "a b A * ** ? / / [ab] [!a] [^b] [a-c] \\* \\a \\! . é [ ] []a] [[:alpha:]] *** /**/ **/ [a/b] \\\\".split(" ");

/** An attributes file's text: patterns plain, quoted and negative, macros, comments, lines git refuses. */
function attributesText(next: (n: number) => number): string {
  const pick = (list: readonly string[]): string => list[next(list.length)]!;
  const states = (): string => {
    let out = "";
    for (let left = 1 + next(3); left > 0; --left) {
      const name = pick(ATTRIBUTES);
      const refused = pick(["-", "=x", "b@d", "--t", "builtin_x"]);
      const state = [
        name,
        name,
        name,
        `-${name}`,
        `-${name}`,
        `!${name}`,
        `${name}=v`,
        `${name}=`,
        `${name}=set`,
        `${name}=a="`,
      ];
      out += pick([" ", "\t", "  "]) + (next(60) === 0 ? refused : pick(state));
    }
    return out;
  };
  const pattern = (): string => {
    let out = next(8) === 0 ? "!" : "";
    for (let left = 1 + next(4); left > 0; --left) {
      out += pick(ATOMS);
    }
    out += next(10) === 0 ? "/" : "";
    if (next(5) > 0) {
      return out;
    }
    const quoted = out.replaceAll("\\", "\\\\").replaceAll("é", "\\303\\251");
    return `"${quoted}${pick(["", "", " b"])}${next(12) === 0 ? "" : '"'}`;
  };
  const lines: string[] = [];
  for (let left = 2 + next(8); left > 0; --left) {
    const kind = next(16);
    if (kind === 0) {
      lines.push("# a t");
    } else if (kind === 1) {
      lines.push(`a${" ".repeat(2041)}${pick(["t", "binary"])}`); // below git's line limit, and at it
    } else if (kind < 5) {
      lines.push(`[attr]${pick(["m1", "m2", "m3", "binary"])}${states()}`);
    } else {
      lines.push(pick(["", "", "", " "]) + pattern() + states());
    }
  }
  const end = next(5) === 0 ? "\r\n" : "\n";
  return (next(6) === 0 ? "﻿" : "") + lines.join(end) + (next(4) === 0 ? "" : end);
}

describe("GitRepository.attribute", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])("answers as git check-attr, generated files %i", (seed) => {
    const next = random(seed);
    const files: [name: string, text: string][] = [];
    for (const file of [".gitattributes", ".git/info/attributes", "xdg/git/attributes"]) {
      if (next(4) > 0) {
        files.push([file, attributesText(next)]);
      }
    }
    for (const folder of ["a", "b", "a/a", "a/b", "ab"]) {
      if (next(2) === 0) {
        files.push([`${folder}/.gitattributes`, attributesText(next)]);
      }
    }
    const names = new Set<string>();
    const parts = ["a", "b", "ab", "a", "b", "A", "a b", "[a]", "!a", "é", ".a", "a]"];
    while (names.size < 60) {
      names.add(Array.from({ length: 1 + next(4) }, () => parts[next(parts.length)]!).join("/"));
    }
    const dir = tree(Object.fromEntries(files), `\tignorecase = ${seed % 3 === 0}\n`);

    const expected = checkAttr(dir, [...names], ATTRIBUTES);
    expect(new Set(Object.values(expected).flat()).size).toBeGreaterThan(1); // the files say something
    expect(askAll(dir, [...names], ATTRIBUTES)).toEqual(expected);
  });

  it.each([false, true])("matches a pattern as git does, brackets and stars too, core.ignoreCase %s", (ignoreCase) => {
    const patterns = [
      ..."a A *.b a* *b /a a/b /a/b a/ ** /** a/** **/b **/a/b a/**/b a/**b **a *** ?".split(" "),
      ..."a/b/**/b/b a/**/b/**/b **/a/**/a/b a/x/**/x/b".split(" "), // no part of a path twice
      ..."a? [ab] [!a] [^a] [a-c] [c-a] [b-a]b [A] [a/b] [/] [!/] x[/]b [/-9] [.-9] [--9] [a-] [!-a] []a] [!]a]".split(
        " ",
      ),
      ..."[ a[ [a [] [[:alpha:]]b [[:foo:]] [[:a [[a] [\\]a] [a\\-c] \\a \\[a] a\\ a\\/ \\*".split(" "),
      // A range with an end among the letters, a capital alone: git folds the name, and tries both cases in a range
      ..."[--a] [!--a] [@-A] [A-_] [A-A] [Z-A] [Z-a] [Y-^] [_-b] [b-~] [A-Z] \\A \\Ab".split(" "),
      '"[a-\\303\\251]"',
      '"[\\001-\\377]b"',
    ];
    const attributes = patterns.map((_, i) => `p${i}`);
    const dir = kept(() =>
      tree(
        { ".gitattributes": patterns.map((pattern, i) => `${pattern} p${i}\n`).join("") },
        `\tignorecase = ${ignoreCase}\n`,
      ),
    );
    const names =
      "a b c z A B Z _ ^ @ ~ Ab ab aB xb f] 0 x0b ba a.b .b a] [a] [ a[ [a - a/b a/a a/b/b a/x/b a/x/y/b x/a x/a/b ab/b axb/y/b a/xb a/x/yb".split(
        " ",
      );

    const expected = checkAttr(dir, names, attributes);
    expect(Object.values(expected).flat()).toContain("set");
    expect(askAll(dir, names, attributes)).toEqual(expected);
  });

  it("takes info/attributes first, then the nearest folder's file up to the top's, then core.attributesFile", () => {
    const dir = kept(() =>
      tree({
        ".git/info/attributes": "info x=info\n",
        "a/b/.gitattributes": "info x=b\nnear x=b\n",
        "a/.gitattributes": "info x=a\nnear x=a\nmid x=a\n",
        ".gitattributes": "* x=first\n* x=top\nglobal !x\n",
        "xdg/git/attributes": "* x=global y=global\n",
      }),
    );

    expect(ask(dir, ["a/b/info", "a/b/near", "a/b/mid", "a/b/far", "a/b/global"], "x")).toEqual([
      "info",
      "b",
      "a",
      "top",
      "unspecified",
    ]);
    expect(ask(dir, ["a/b/info", "absent/z"], "y")).toEqual(["global", "global"]);
    expect(ask(dir, ["a/b/info"], "z")).toEqual(["unspecified"]);
  });

  it("expands binary and [attr] macros, only where set, and takes none from a file below the top", () => {
    const dir = kept(() =>
      tree({
        ".gitattributes":
          "[attr]gen -diff linguist=yes\n*.png binary\n*.js gen\n*.txt gen=set\n*.off -gen\n*.keep diff=x binary\n",
        "sub/.gitattributes": "[attr]mine diff\n*.m mine\n",
      }),
    );

    expect(
      askAll(dir, ["a.png", "a.js", "a.txt", "a.off", "a.keep", "sub/a.m"], ["diff", "binary", "linguist"]),
    ).toEqual({
      diff: ["unset", "unset", "unspecified", "unspecified", "unset", "unspecified"],
      binary: ["set", "unspecified", "unspecified", "unspecified", "set", "unspecified"],
      linguist: ["unspecified", "yes", "unspecified", "unspecified", "unspecified", "unspecified"],
    });
  });

  it("reads ** beside a letter as *, as git does now and older versions (2.47) did not", () => {
    const dir = kept(() => tree({ ".gitattributes": "a**/b x\n" }));
    expect(ask(dir, ["ab/b", "a/b", "a/x/b", "ab"], "x")).toEqual(["set", "set", "unspecified", "unspecified"]);
  });

  it("follows macros defined in any order, the last definition of a file, a line up to a NUL, none naming a reserved attribute", () => {
    const dir = kept(() =>
      tree({
        ".gitattributes":
          "[attr]m3 m2\n[attr]m2 m1\n[attr]m1 x=old\n[attr]m1 x=new\na m3\nb x\0y\nc x builtin_objectmode\n",
      }),
    );
    const names = ["a", "b", "c"];

    expect(ask(dir, names, "x")).toEqual(["new", "set", "unspecified"]);
    // without c: older gits (2.39) set a name they do not yet reserve
    expect(checkAttr(dir, ["a", "b"], ["x"])).toEqual({ x: ["new", "set"] });
  });

  it("finds core.attributesFile from the home, the top or the root, and the default one under XDG_CONFIG_HOME or .config", () => {
    const named = (file: string): string => `\tattributesFile = ${file}\n`;
    const { home, relative, absolute, config, optional, missing, installed } = kept(() => {
      const home = tree({ "home/attrs": "* x=home\n" }, named("~/attrs"));
      const relative = tree({ "conf/attrs": "* x=top\n" }, named("conf/attrs"));
      const absolute = tree({}, named(join(home, "home", "attrs").replaceAll("\\", "/")));
      const config = tree({ "home/.config/git/attributes": "* x=config\n" });
      const optional = tree({ attrs: "* x=optional\n" }, named(":(optional)attrs"));
      const missing = tree({ "xdg/git/attributes": "* x=default\n" }, named(":(optional)attrs")); // as if unset
      const installed = tree({ "sys/bin/git": "\u{7f}ELF", "sys/attrs": "* x=prefix\n" }, named("%(prefix)/attrs"));
      chmodSync(join(installed, "sys/bin/git"), 0o755);
      return { home, relative, absolute, config, optional, missing, installed };
    });

    expect({
      home: ask(home, ["a"], "x"),
      relative: ask(relative, ["a"], "x"),
      absolute: ask(absolute, ["a"], "x"),
      config: ask(config, ["a"], "x", { ...envOf(config), XDG_CONFIG_HOME: undefined }),
      optional: ask(optional, ["a"], "x"),
      missing: ask(missing, ["a"], "x"),
      user: ask(tree({}, named("~no such user/attrs")), ["a"], "x"),
      prefix: ask(installed, ["a"], "x", { ...envOf(installed), PATH: join(installed, "sys/bin") }),
      nowhere: ask(installed, ["a"], "x", { ...envOf(installed), PATH: "" }),
    }).toEqual({
      home: ["home"],
      relative: ["top"],
      absolute: ["home"],
      config: ["config"],
      optional: ["optional"],
      missing: ["default"],
      user: [null],
      prefix: [isWindows ? null : "prefix"],
      nowhere: [null],
    });
  });

  it.skipIf(isWindows)("reads the system file of the git on PATH last, unless GIT_ATTR_NOSYSTEM", () => {
    const dir = kept(() => {
      const dir = tree({
        ".gitattributes": "b x=top\n",
        "sys/bin/git": "",
        "sys/etc/gitattributes": "[attr]m x=macro\na m\nb x=system\n",
      });
      chmodSync(join(dir, "sys/bin/git"), 0o755);
      return dir;
    });
    const env = { ...envOf(dir), PATH: join(dir, "sys/bin") };

    expect(ask(dir, ["a", "b"], "x", { ...env, GIT_ATTR_NOSYSTEM: undefined })).toEqual(["macro", "top"]);
    expect(ask(dir, ["a", "b"], "x", env)).toEqual(["unspecified", "top"]);
  });

  it.runIf(isWindows)(
    "answers null where only Git for Windows' system file may decide, unless GIT_ATTR_NOSYSTEM",
    () => {
      const dir = tree({ ".gitattributes": "near x=top\n" });

      expect(ask(dir, ["near", "far"], "x", { ...envOf(dir), GIT_ATTR_NOSYSTEM: undefined })).toEqual(["top", null]);
      expect(ask(dir, ["near", "far"], "x")).toEqual(["top", "unspecified"]);
    },
  );

  it("answers alike where git reads a .gitattributes from the index", () => {
    const dir = tree({
      "a/.gitattributes": "* x=index\n",
      "a/b/.gitattributes": "near x=disk\n",
      ".git/info/attributes": "info x=info\n",
    });
    gitAdd(dir, "a");
    const names = ["a/b/info", "a/b/near", "a/b/far", "a/far", "far"];
    const before = ask(dir, names, "x");
    unlinkSync(join(dir, "a", ".gitattributes"));

    expect(before).toEqual(["info", "disk", "index", "index", "unspecified"]);
    expect(ask(dir, names, "x")).toEqual(before);
  });

  // Before, git told no attribute from a folder held as one entry.
  it.runIf(gitIs(43))("reads the .gitattributes of a folder a sparse index collapses", () => {
    const dir = kept(() => {
      const dir = tree({
        "in/a": "",
        "out/b": "",
        "out/sub/c": "",
        "out/d/.gitattributes/f": "",
        "out/.gitattributes": "* x=tree\n",
        "out/sub/.gitattributes": "c x=sub\n",
        ".git/info/attributes": "info x=info\n",
      });
      const env = envOf(dir);
      gitAdd(dir, "in", "out");
      runGit(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"], { env });
      runGit(dir, ["sparse-checkout", "set", "--cone", "--sparse-index", "in"], { env });
      return dir;
    });

    const names = ["in/a", "out/b", "out/sub/c", "out/sub/e", "out/info", "out/d/x"];
    expect(ask(dir, names, "x")).toEqual(["unspecified", "tree", "sub", "tree", "info", "tree"]);
    expect(checkAttr(dir, names, ["x"])["x"]).toEqual(ask(dir, names, "x"));
  });

  it.each(["~no such user/attrs", "%(prefix)/attrs"])(
    "leaves status() unknown under core.attributesFile %s",
    (file) => {
      const dir = kept(() => {
        const dir = tree({ "a.txt": "one\n" });
        gitAdd(dir, "a.txt"); // before the config: git stops at a home it cannot find
        appendFileSync(join(dir, ".git/config"), `\tattributesFile = ${file}\n`);
        writeFileSync(join(dir, "a.txt"), "two more\n");
        return dir;
      });

      const env = { ...envOf(dir), PATH: "" }; // no git there to tell its prefix
      expect(new GitRepository({ root: dir, env }).statusSync([join(dir, "a.txt")])).toEqual(["unknown"]);
    },
  );

  it("takes the macros of the top's .gitattributes that is only in the index", () => {
    const dir = kept(() => {
      const dir = tree({ ".gitattributes": "[attr]m x=macro\n", ".git/info/attributes": "* x=line m\n" });
      gitAdd(dir, ".gitattributes");
      unlinkSync(join(dir, ".gitattributes"));
      return dir;
    });

    expect(ask(dir, ["a", "b/c"], "x")).toEqual(["macro", "macro"]);
  });

  it.skipIf(isWindows)(
    "computes builtin_objectmode from the disk as git check-attr does: a folder's gitlink by the index at its name or a repository with a commit; null where git cannot stat",
    () => {
      const dir = tree({ a: "x", e: "x", "dir/in/f": "x" });
      chmodSync(join(dir, "e"), 0o755);
      symlinkSync("a", join(dir, "l"));
      symlinkSync("dir", join(dir, "dl"));
      execFileSync("mkfifo", [join(dir, "fifo")]);
      const env = envOf(dir);
      const nested = committed(join(dir, "n"), env);
      mkdirSync(join(dir, "m"));
      runGit(join(dir, "m"), ["init", "-q"], { env }); // no commit: a plain folder to git
      gitAdd(dir, "a", "e", "dir");
      const commit = runGit(nested, ["rev-parse", "HEAD"], { env }).toString().trim();
      runGit(dir, ["update-index", "--add", "--cacheinfo", `160000,${commit},sub`], { env });
      mkdirSync(join(dir, "sub")); // a submodule not checked out
      const told: [string, string | null][] = [
        ["a", "100644"],
        ["e", "100755"],
        ["l", "120000"],
        ["dir", "040000"],
        ["dir/", "040000"],
        ["dl", "120000"],
        ["dl/", "040000"], // lstat follows a link with a `/` after it
        ["dl/in/f", "100644"],
        ["fifo", "160000"], // canon_mode: what is no file, link or folder
        ["n", "160000"],
        ["n/", "160000"],
        ["m", "040000"],
        ["sub", "160000"],
        ["sub/", "040000"], // the index has `sub`, not `sub/`; nothing is checked out there
        ["missing", null],
        ["a/", null],
      ];
      expect(
        ask(
          dir,
          told.map(([name]) => name),
          "builtin_objectmode",
        ),
      ).toEqual(told.map(([, mode]) => mode));
      expect(ask(dir, ["."], "builtin_objectmode")).toEqual([null]); // git cannot stat the top's empty name
      for (const [name, mode] of told) {
        expect(ask(dir, [name], "builtin_objectmode"), name).toEqual([mode]); // alone: no other row's folder read
        const said = askGitSync(dir, ["check-attr", "builtin_objectmode", "--", name], { env });
        expect(said.code === 0 ? said.out.toString().trim().split(": ").pop() : null, name).toEqual(mode);
      }
    },
  );

  it("answers null outside the work tree, though not at its top, for builtin_objectmode of a path not there, and with an index extension git must not skip, and throws GitRepositoryDamagedError for an index that does not parse", () => {
    const dir = tree({ ".gitattributes": "* x builtin_objectmode=1\n* y\n" });
    const beside = "q".repeat(basename(dir).length); // as long as the top's name
    expect(ask(dir, ["a", "../a", `../${beside}/a`, "."], "y")).toEqual(["set", null, null, "set"]);
    expect(ask(dir, ["a"], "builtin_objectmode")).toEqual([null]);
    expect(new GitRepository({ root: dirname(dir), env: envOf(dir) }).attributeSync([join(dir, "a")], "y")).toEqual([
      null,
    ]);

    gitAdd(dir, ".gitattributes");
    expect(ask(dir, ["a"], "y")).toEqual(["set"]);
    expect(ask(dir, [".gitattributes"], "builtin_objectmode")).toEqual(["100644"]);
    // git reads the index for builtin_objectmode too, and dies where it cannot
    const dies = () =>
      askGitSync(dir, ["check-attr", "builtin_objectmode", "--", ".gitattributes"], { env: envOf(dir) }).code;
    addIndexExtension(join(dir, ".git", "index"), "zzzz");
    expect(ask(dir, ["a"], "y")).toEqual([null]);
    expect(ask(dir, [".gitattributes"], "builtin_objectmode")).toEqual([null]);
    expect(dies()).toBe(128);

    // an index that does not parse is a damaged repository, not an absent answer
    writeFileSync(join(dir, ".git", "index"), "DIRC, cut short");
    expect(() => ask(dir, ["a"], "y")).toThrow(GitRepositoryDamagedError);
    expect(() => ask(dir, [".gitattributes"], "builtin_objectmode")).toThrow(GitRepositoryDamagedError);
    expect(dies()).toBe(128);

    rmSync(join(dir, ".git", "index"));
    appendFileSync(join(dir, ".git", "config"), "[core\n"); // a config git cannot read
    expect(ask(dir, [".gitattributes"], "builtin_objectmode")).toEqual([null]);
    expect(dies()).toBe(128);
  });

  it("computes builtin_objectmode of a folder in one a sparse index holds as one entry as git does, which expands it", () => {
    const dir = tree({ "w/in/f": "1", "w/x": "1", "y/g": "1" });
    const env = envOf(dir);
    gitAdd(dir, "w", "y");
    runGit(dir, ["-c", "user.name=a", "-c", "user.email=b", "commit", "-qm", "x"], { env });
    runGit(dir, ["sparse-checkout", "init", "--cone", "--sparse-index"], { env });
    runGit(dir, ["sparse-checkout", "set", "y"], { env });
    expect(runGit(dir, ["ls-files", "--sparse"], { env }).toString()).toBe("w/\ny/g\n");
    mkdirSync(join(dir, "w", "in"), { recursive: true });
    committed(join(dir, "w", "x"), env); // a repository where the tree has a file
    committed(join(dir, "w", "r"), env); // and where it has nothing

    const told: [string, string][] = [
      ["w/in", "040000"],
      ["w", "040000"],
      ["w/x", "040000"], // the file entry at its name, over the repository there
      ["w/x/", "160000"],
      ["w/r", "160000"],
    ];
    expect(
      ask(
        dir,
        told.map(([name]) => name),
        "builtin_objectmode",
      ),
    ).toEqual(told.map(([, mode]) => mode));
    for (const [name, mode] of told) {
      expect(ask(dir, [name], "builtin_objectmode"), name).toEqual([mode]);
      const said = askGitSync(dir, ["check-attr", "builtin_objectmode", "--", name], { env }); // expands the index
      expect(said.out.toString(), name).toBe(`${name}: builtin_objectmode: ${mode}\n`);
    }

    // a tree the index names that is gone is damage, where git drops its folder from the index it expands
    const oid = runGit(dir, ["rev-parse", "HEAD:w"], { env }).toString().trim();
    rmSync(join(dir, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
    const damaged = expect.objectContaining({ code: "EDAMAGED", object: oid });
    expect(() => ask(dir, ["w/in"], "builtin_objectmode")).toThrow(damaged);
    expect(ask(dir, ["y/g"], "builtin_objectmode")).toEqual(["100644"]); // a folder held whole is not read
  });

  it("reads the folders' files from attr.tree's tree, as git: none where that names no tree, as without it where nothing", () => {
    const dir = tree({});
    const git = (...args: string[]) => runGit(dir, args, { env: envOf(dir) }).toString();
    const put = (files: Record<string, string>) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text);
      }
    };
    const paths = ["a", "ma", "d/x", "sub/y", "sub/a"];
    put({
      ...Object.fromEntries(paths.map((name) => [name, "1\n"])),
      ".gitattributes": "a x=top-c1\n[attr]m x=macro\nma m\n",
    });
    put({ "d/.gitattributes": "x x=d-c1\n", "sub/.gitattributes": "y x=sub-c1\n" });
    git("add", ".");
    git("-c", "user.name=a", "-c", "user.email=a@a", "commit", "-qm", "c1");
    git("tag", "c1");
    put({ ".gitattributes": "a x=top-c2\n", "d/.gitattributes": "x x=d-c2\n" });
    git("add", ".gitattributes");
    git("-c", "user.name=a", "-c", "user.email=a@a", "commit", "-qm", "c2");
    put({ ".gitattributes": "a x=top-disk\n" });
    git("rm", "-q", "--cached", "d/.gitattributes"); // on disk alone
    const rows: readonly (readonly [tree: string, states: readonly string[]])[] = [
      ["HEAD", ["top-c2", "unspecified", "d-c1", "sub-c1", "top-c2"]], // d/.gitattributes not committed again
      ["c1", ["top-c1", "macro", "d-c1", "sub-c1", "top-c1"]],
      ["HEAD~1", ["top-c1", "macro", "d-c1", "sub-c1", "top-c1"]],
      ["c1^{tree}", ["top-c1", "macro", "d-c1", "sub-c1", "top-c1"]],
      ["c1:sub", ["unspecified", "unspecified", "unspecified", "sub-c1", "unspecified"]], // its own top's file
      ["HEAD:a", Array(5).fill("unspecified")], // a blob: no file read from it
      ["nosuch", ["top-disk", "unspecified", "d-c2", "sub-c1", "top-disk"]], // ignored
      ["", ["top-disk", "unspecified", "d-c2", "sub-c1", "top-disk"]],
    ];
    for (const [named, states] of rows) {
      const env = { ...envOf(dir), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "attr.tree", GIT_CONFIG_VALUE_0: named };
      const said = runGit(dir, ["check-attr", "x", "--", ...paths], { env }).toString();
      expect(
        said
          .trimEnd()
          .split("\n")
          .map((line) => line.slice(line.lastIndexOf(": ") + 2)),
        named,
      ).toEqual(states);
      expect(ask(dir, paths, "x", env), named).toEqual(states);
    }
    // a reflog too short for the name: git ends itself over it
    const ended = {
      ...envOf(dir),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "attr.tree",
      GIT_CONFIG_VALUE_0: "HEAD@{5}",
    };
    expect(askGitSync(dir, ["check-attr", "x", "--", "a"], { env: ended }).code).not.toBe(0);
    expect(ask(dir, ["a"], "x", ended)).toEqual([null]);
    appendFileSync(join(dir, ".git", "config"), "[attr]\n\ttree\n");
    expect(askGitSync(dir, ["check-attr", "x", "--", "a"], { env: envOf(dir) }).code).not.toBe(0);
    expect(ask(dir, ["a"], "x")).toEqual([null]);
  });

  it("throws GitRepositoryDamagedError where a folder's file of attr.tree's tree is gone, but a submodule's", () => {
    const dir = tree({});
    const env = envOf(dir);
    const git = (...args: string[]) => runGit(dir, args, { env }).toString().trim();
    mkdirSync(join(dir, "d"), { recursive: true });
    writeFileSync(join(dir, "d", ".gitattributes"), "x x=d\n");
    writeFileSync(join(dir, "d", "x"), "1\n");
    runGit(dir, ["add", "."], { env, loose: true }); // the blob in a file of its own, removed below
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},e/.gitattributes`);
    git("-c", "user.name=a", "-c", "user.email=a@a", "commit", "-qm", "c1");
    const blob = git("rev-parse", "HEAD:d/.gitattributes");
    rmSync(join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const from = { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "attr.tree", GIT_CONFIG_VALUE_0: "HEAD" };
    expect(() => ask(dir, ["d/x"], "x", from)).toThrow(expect.objectContaining({ code: "EDAMAGED", object: blob }));
    expect(ask(dir, ["e/y"], "x", from)).toEqual([null]); // a submodule's commit, none of this store's: git's to tell
  });

  it("reads the folders' files from the tree GIT_ATTR_SOURCE names, over attr.tree, and is null where git fails on the name", () => {
    const { dir, paths } = kept(() => {
      const dir = tree({});
      const git = (...args: string[]) => runGit(dir, args, { env: envOf(dir) }).toString();
      const put = (files: Record<string, string>) => {
        for (const [name, text] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, name)), { recursive: true });
          writeFileSync(join(dir, name), text);
        }
      };
      const paths = ["a", "sub/s"];
      put({ a: "1\n", "sub/s": "1\n", ".gitattributes": "a x=head\n", "sub/.gitattributes": "s x=sub\n" });
      git("add", ".");
      git("-c", "user.name=a", "-c", "user.email=a@a", "commit", "-qm", "c1");
      put({ ".gitattributes": "a x=disk\n" });
      put({ ".git/refs/heads/lost": `${"1".repeat(git("rev-parse", "HEAD").trim().length)}\n` });
      return { dir, paths };
    });
    const fromTree = ["head", "sub"];
    const rows: readonly (readonly [source: string, states: readonly (string | null)[]])[] = [
      ["HEAD", fromTree],
      ["HEAD^{tree}", fromTree],
      ["refs/heads/main", fromTree],
      [":/c1", fromTree],
      ["HEAD:sub", ["unspecified", "sub"]], // its own top's file
      ["HEAD:a", ["unspecified", "unspecified"]], // a blob: no file read from it
      ["lost", ["unspecified", "unspecified"]], // a commit not there: no file read from it
      ["nosuch", [null, null]], // git fails, where attr.tree is ignored
      ["", [null, null]],
      ["HEAD~1", [null, null]],
      ["HEAD:nosuch", [null, null]],
      ["HEAD@{5}", [null, null]],
    ];
    for (const [source, states] of rows) {
      // attr.tree naming nothing is ignored, and GIT_ATTR_SOURCE is read before it
      for (const env of [
        { ...envOf(dir), GIT_ATTR_SOURCE: source },
        {
          ...envOf(dir),
          GIT_ATTR_SOURCE: source,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "attr.tree",
          GIT_CONFIG_VALUE_0: "nosuch",
        },
      ]) {
        const said = askGitSync(dir, ["check-attr", "x", "--", ...paths], { env });
        const told = said.out.toString().trimEnd().split("\n");
        expect(
          said.code === 0 ? told.map((line) => line.slice(line.lastIndexOf(": ") + 2)) : [null, null],
          source,
        ).toEqual(states);
        expect(ask(dir, paths, "x", env), source).toEqual(states);
      }
    }
    // git resolves the source before it gives any attribute, the built-in one too
    for (const [source, mode] of [
      ["HEAD", "100644"],
      ["nosuch", null],
    ] as const) {
      const env = { ...envOf(dir), GIT_ATTR_SOURCE: source };
      const said = askGitSync(dir, ["check-attr", "builtin_objectmode", "--", "a"], { env });
      expect(said.code === 0 ? said.out.toString().trimEnd().split(": ").at(-1) : null, source).toBe(mode);
      expect(ask(dir, ["a"], "builtin_objectmode", env), source).toEqual([mode]);
    }
  });

  it("answers in a bare repository as git: each path from its git directory, no folder's file but from the tree named", () => {
    const work = tree({ a: "1\n", "sub/s": "1\n", ".gitattributes": "a x=head\n", "sub/.gitattributes": "s x=sub\n" });
    runGit(work, ["add", "."], { env: envOf(work) });
    runGit(work, ["-c", "user.name=a", "-c", "user.email=a@a", "commit", "-qm", "c1"], { env: envOf(work) });
    const dir = join(madeIn(TMP_DIR), `r${dirSeq++}.git`);
    runGit(TMP_DIR, ["clone", "-q", "--bare", work, dir], { env: envOf(work) });
    writeFileSync(join(dir, ".gitattributes"), "a x=stray\n"); // in no work tree: never read
    const paths = ["a", "sub/s"];
    const bare = (env: Env) => {
      const said = askGitSync(dir, ["check-attr", "x", "--", ...paths], { env });
      const told = said.out.toString().trimEnd().split("\n");
      return said.code === 0 ? told.map((line) => line.slice(line.lastIndexOf(": ") + 2)) : [null, null];
    };
    const rows: readonly (readonly [env: Env, states: readonly (string | null)[]])[] = [
      [envOf(dir), ["unspecified", "unspecified"]],
      [{ ...envOf(dir), GIT_ATTR_SOURCE: "HEAD" }, ["head", "sub"]],
      [
        { ...envOf(dir), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "attr.tree", GIT_CONFIG_VALUE_0: "HEAD" },
        ["head", "sub"],
      ],
      [{ ...envOf(dir), GIT_ATTR_SOURCE: "nosuch" }, [null, null]],
    ];
    for (const [env, states] of rows) {
      expect(bare(env), JSON.stringify(env.GIT_ATTR_SOURCE)).toEqual(states);
      expect(ask(dir, paths, "x", env), JSON.stringify(env.GIT_ATTR_SOURCE)).toEqual(states);
    }
    writeFileSync(join(dir, "info", "attributes"), "a x=info\n");
    expect(bare(envOf(dir))).toEqual(["info", "unspecified"]);
    expect(ask(dir, paths, "x")).toEqual(["info", "unspecified"]);
    expect(ask(dir, paths, "x", { ...envOf(dir), GIT_ATTR_SOURCE: "HEAD" })).toEqual(["info", "sub"]);
    expect(ask(dir, [join("..", "a")], "x")).toEqual([null]); // outside the git directory
    // git started in a folder of the git directory takes a relative path from its top all the same
    const hooks = join(dir, "hooks");
    mkdirSync(hooks, { recursive: true });
    const env = { ...envOf(dir), GIT_ATTR_SOURCE: "HEAD" };
    const said = askGitSync(hooks, ["check-attr", "x", "--", "sub/s"], { env });
    expect(said.out.toString().trimEnd().split(": ").at(-1)).toBe("sub");
    expect(new GitRepository({ root: hooks, env }).attributeSync([join(dir, "sub/s")], "x")).toEqual(["sub"]);
  });

  it("follows the environment's own config, and answers null where GIT_ATTR_SOURCE names nothing yet", () => {
    const dir = kept(() => tree({ more: "*.txt x\n" }));
    const set = (key: string, value: string) => ({
      ...envOf(dir),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: key,
      GIT_CONFIG_VALUE_0: value,
    });
    const env = set("core.attributesFile", join(dir, "more"));
    const told = runGit(dir, ["check-attr", "x", "a.txt"], { env }).toString();

    expect(told).toBe("a.txt: x: set\n");
    expect(ask(dir, ["a.txt"], "x", env)).toEqual(["set"]);
    expect(ask(dir, ["a.txt"], "x", set("attr.tree", "HEAD"))).toEqual(["unspecified"]); // names nothing yet
    expect(ask(dir, ["a.txt"], "x", { ...envOf(dir), GIT_ATTR_SOURCE: "HEAD" })).toEqual([null]);
    expect(ask(dir, ["a.txt"], "x", { ...envOf(dir), GIT_CONFIG_PARAMETERS: "'attr.tree'='HEAD'" })).toEqual([
      "unspecified",
    ]);
    expect(ask(dir, ["a.txt"], "x", set("user.name", "n"))).toEqual(["unspecified"]);
  });

  it.skipIf(isWindows)("does not follow a .gitattributes that is a symlink, tracked or not, nor does status()", () => {
    const dir = tree({ rules: "* x filter=y\n", "a.txt": "one\n" });
    symlinkSync("rules", join(dir, ".gitattributes"));
    const options = { root: dir, env: envOf(dir) };
    const untracked = ask(dir, ["a.txt"], "x");
    gitAdd(dir, "a.txt", ".gitattributes");
    writeFileSync(join(dir, "a.txt"), "two more\n");

    expect({ untracked, tracked: ask(dir, ["a.txt"], "x"), git: checkAttr(dir, ["a.txt"], ["x"]).x }).toEqual({
      untracked: ["unspecified"],
      tracked: ["unspecified"],
      git: ["unspecified"],
    });
    expect(new GitRepository(options).statusSync([join(dir, "a.txt")])).toEqual(["modified"]);
  });

  it("reads a linked worktree's info/attributes from the common directory", () => {
    const linked = kept(() => {
      const main = tree({
        ".git/info/attributes": "* x=common\n",
        ".git/worktrees/w/HEAD": "ref: refs/heads/w\n",
        ".git/worktrees/w/commondir": "../..\n",
        ".git/worktrees/w/info/attributes": "* x=own\n",
      });
      const linked = join(madeIn(TMP_DIR), `r${dirSeq++}`);
      mkdirSync(linked);
      writeFileSync(join(linked, ".git"), `gitdir: ${join(main, ".git/worktrees/w").replaceAll("\\", "/")}\n`);
      return linked;
    });

    expect(ask(linked, ["a"], "x")).toEqual(["common"]);
  });

  it("resolves to what attributeSync() returns, and answers no path with no state", async () => {
    const dir = kept(() => tree({ ".gitattributes": "*.png binary\n" }));
    const paths = [join(dir, "logo.png"), join(dir, "src", "b.ts"), dirname(dir)];
    const options = { root: dir, env: envOf(dir) };

    expect(await new GitRepository(options).attribute(paths, "diff")).toEqual(["unset", "unspecified", null]);
    expect(new GitRepository(options).attributeSync(paths, "diff")).toEqual(["unset", "unspecified", null]);
    expect(await new GitRepository(options).attribute([], "diff")).toEqual([]);
  });

  it.each(["", "-x", "a b", "a=b", "é", "!x"])(
    "refuses %j, which is no attribute name, with a TypeError",
    async (name) => {
      expect(() => new GitRepository().attributeSync([], name)).toThrow(TypeError);
      await expect(new GitRepository().attribute([], name)).rejects.toThrow(TypeError);
    },
  );
});
