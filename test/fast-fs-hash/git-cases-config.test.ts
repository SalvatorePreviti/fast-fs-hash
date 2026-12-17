import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";

import type { GitConfigEntry } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const cases = new GitCases("git-cases-config");
const isWindows = process.platform === "win32";
const BOM = String.fromCodePoint(0xfeff);

afterAll(() => cases.clean());

/** Expects what git lists of every file and of the repository's own, and gives the first. */
async function expectConfig(root: string, env = cases.env): Promise<GitConfigEntry[] | null> {
  const repository = cases.repository(root, env);
  const [all, local] = await Promise.all([cases.configEntries(root, false, env), cases.configEntries(root, true, env)]);
  expect([repository.configSync(), repository.configSync({ local: true })]).toEqual([all, local]);
  return all;
}

const valuesOf = (entries: readonly GitConfigEntry[] | null, name: string): (string | null)[] =>
  (entries ?? []).filter(([key]) => key === name).map(([, value]) => value);

/** Texts git reads, odd as they look, each a file of its own. */
const GOOD: readonly string[] = [
  // blanks and comments
  "[a]\nb=  x  y  \n",
  '[a]\nb = " x " y " z "\n',
  "[a]\nb = x;c\n",
  "[a]\nb = x#c\n",
  '[a]\nb = x ";" y ; z\n',
  '[a]\nb = "x#y" # z\n',
  "[a]\nb = x\t\ty\t \t\n",
  '[a]\nb = "x"   "y"  \n',
  '[a]\nb = x "" \n',
  '[a]\nb = ""\n',
  '[a]\nb = "" x\n',
  "[a]\nb = x\fy \v\n",
  "[a]\nb = \v x\n",
  // escapes and lines that go on
  "[a]\nb = x\\ny\\tz\\bq\n",
  '[a]\nb = \\"x\\"\n',
  "[a]\nb = x\\\\y\n",
  "[a]\nb = \\\n  x\n",
  '[a]\nb = "x\\\n  y"\n',
  "[a]\nb = x \\\n ; c\n",
  "[a]\nb = x\\\r\ny\r\n",
  "[a]\nb = x ; c \\\n y = 1\n",
  // carriage returns
  "[a]\r\nb = x\r\n",
  "[a]\nb = x\ry\n",
  '[a]\nb = "x\r"\n',
  "[a]\nb = x \r\n",
  "[a]\nb\r\n",
  "[a]\nb = x\r\r\n",
  // headers beside keys, headers and comments
  "[a]b = 1\n",
  "[a] b = 1\n",
  "[a]b\n",
  "[a][c]b = 1\n",
  "[a] [c] b=2 [d]\n",
  "[a] ; c\nb = 1\n",
  "[a]# c\nb = 1\n",
  "[a];b = 1\n",
  "[a]\nb = 1 [c]\nd = 2\n",
  // subsections
  '[a "b\\"c"]\nd = 1\n',
  '[a "b\\\\c"]\nd = 1\n',
  '[a "b\\xc"]\nd = 1\n',
  '[a "b]c"]\nd = 1\n',
  '[a "b=c.d e"]\nf = 1\n',
  '[a ""]\nd = 1\n',
  '[a "B"]\nD = 1\n',
  "[A.B.C]\nd = 1\n",
  '[a  "b"]\nd = 1\n',
  '[a\t"b"]\nd = 1\n',
  '[a "é"]\nd = 1\n',
  // names
  "[1a]\nb = 1\n",
  "[-a]\nb = 1\n",
  "[a]\nb1-c = 1\n",
  "[a]\nb- = 1\n",
  // lengths
  `[a]\nb = ${"v".repeat(100_000)}\n`,
  `[a]\n${"k".repeat(5000)} = 1\n`,
  `[a "${"s".repeat(5000)}"]\nb = 1\n`,
  `[a]\nb = x${" ".repeat(5000)}y${" ".repeat(5000)}\n`,
  // where the file starts and ends
  "",
  "b = 1\n[a]\n",
  `${BOM}[a]\nb = 1\n`,
  "[a]",
  "[a]\nb",
  "[a]\nb =",
  "[a]\nb = x",
  "[a]\nb = x\r",
  "[a]\n;",
];

/** Texts git gives up on, and the whole config with them. */
const BAD: readonly string[] = [
  "[a]\nb = x\\x41\n",
  '[a]\nb = "x\ny"\n',
  "[a]\nb = \\ x\n",
  "[a]\nb = 1\n]\n",
  '[a "b"c]\nd = 1\n',
  '[a "b]\nd = 1\n',
  '[a "b\nc"]\nd = 1\n',
  "[ a]\nd = 1\n",
  "[a b]\nd = 1\n",
  "[a_b]\nc = 1\n",
  "[a]\n1b = 1\n",
  "[a]\nb_c = 1\n",
  "[a]\nb.c = 1\n",
  "[é]\nb = 1\n",
  "[a]\nb c = 1\n",
  "[a]\n= 1\n",
  "[a",
  '[a "b',
  '[a "b"',
  '[a]\nb = "x',
  `[a]\nb = 1\n${BOM}c = 1\n`,
];

describe("GitRepository.config", () => {
  it("lists every odd text git reads, each in a file included, as git config --list does", async () => {
    const dir = cases.init();
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    cases.puts(`${dir}/.git`, Object.fromEntries(GOOD.map((text, i) => [`in/${i}`, text])));
    // A key after each include tells in a failure which file's entries stand before it
    const includes = GOOD.map((_, i) => `[include]\npath = in/${i}\n[after]\nfile = ${i}\n`);
    writeFileSync(`${dir}/.git/config`, own + includes.join(""));
    expect(valuesOf(await expectConfig(dir), "after.file")).toEqual(GOOD.map((_, i) => String(i)));

    // What ends a file ends the repository's own too
    for (const text of GOOD.slice(-6)) {
      writeFileSync(`${dir}/.git/config`, own + text);
      expect(await expectConfig(dir)).not.toBe(null);
    }
  });

  it("answers null over every text git gives up on", async () => {
    const dir = cases.init();
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    cases.puts(dir, Object.fromEntries(BAD.map((text, i) => [`bad/${i}`, text])));
    const says = await Promise.all(BAD.map((_, i) => cases.ask(dir, ["config", "--file", `bad/${i}`, "--list"])));
    const answers = BAD.map((text) => {
      writeFileSync(`${dir}/.git/config`, own + text);
      const repository = cases.repository(dir);
      return [text, repository.configSync(), repository.configSync({ local: true })];
    });
    expect(BAD.map((text, i) => [text, says[i]])).toEqual(BAD.map((text) => [text, null]));
    expect(answers).toEqual(BAD.map((text) => [text, null, null]));
  });

  it("reads each include where it stands, twice the same, from one another, by every spelling of the key", async () => {
    const dir = cases.init();
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    cases.puts(`${dir}/.git`, {
      "d/one": "[a]\nb = one\n[include]\npath = two\n",
      "d/two": "[a]\nb = two\n",
    });
    const rows: [text: string, values: string][] = [
      ["[a]\nb=0\n[include]\npath=d/one\n[a]\nb=9\n[include]\npath=d/one\npath=d/two\n", "0 one two 9 one two two"],
      ["[INCLUDE]\nPATH = d/one\n", "one two"],
      ['[include "x"]\npath = d/one\n', ""],
      ["[include]\nother = d/one\n", ""],
      ["[include]\npath = ./d/../d/two\n", "two"],
      ["[include]\npath = gone\n", ""],
      ["[includeIf]\npath = d/one\n", ""],
      ['[includeIf "gitdir:**"]\npath = d/two\nother = d/one\n', "two"],
      ['[includeIf "gitdir:**"]\npath = gone\n', ""],
      ['[IncludeIf "gitdir:/"]\npath = d/two\n', "two"],
    ];
    for (const [text, values] of rows) {
      writeFileSync(`${dir}/.git/config`, own + text);
      expect([text, valuesOf(await expectConfig(dir), "a.b").join(" ")]).toEqual([text, values]);
    }
  });

  it.skipIf(isWindows)("takes a condition on the git directory as git does, by each name a link gives it", async () => {
    const top = cases.init();
    const dir = `${top}/h/Pro.ject/w`;
    mkdirSync(dir, { recursive: true });
    renameSync(`${top}/.git`, `${dir}/.git`);
    symlinkSync("h", `${top}/home-link`);
    symlinkSync("Pro.ject/w", `${top}/h/tree-link`);
    cases.git(dir, "commit", "-q", "--allow-empty", "-m", "c");
    cases.git(dir, "worktree", "add", "-q", "--detach", `${top}/linked`);
    const patterns = [
      "Pro.ject/",
      "Pro.ject/w/",
      "Pro.ject/w/.git",
      "Pro.ject/w",
      "w/.git",
      ".git",
      ".git/",
      "pro.ject/",
      "~/",
      "~/Pro.ject/",
      "~/**/w/.git",
      "~/*/w/.git",
      "~/*/.git",
      "~/tree-link/",
      "~/Pro.ject/w/.git/",
      "/**/w/.git",
      "**/w/**",
      "Pro?ject/",
      "Pro[.]ject/",
      "Pro.jec[a-z]/w/",
      "*/.git",
      "/",
      "h/Pro.ject/**/.git",
      `${top}/`,
      `${top}/home-link/`,
      `//${top}/`,
      "worktrees/",
      "worktrees/linked",
      "**/linked",
    ];
    const rows = patterns.flatMap((pattern) => ["gitdir", "gitdir/i"].map((kind) => `${kind}:${pattern}`));
    const conditions = rows.map((row, i) => `[includeIf "${row}"]\npath = ../in/${i}\n`);
    cases.puts(top, {
      ...Object.fromEntries(rows.map((row, i) => [`in/${i}`, `[hit]\nby = "${row}"\n`])),
      "h/.gitconfig": conditions.join(""),
    });
    for (const home of ["h", "home-link"]) {
      const env = { ...cases.env, HOME: `${top}/${home}` };
      for (const root of [dir, `${top}/linked`]) {
        const hits = valuesOf(await expectConfig(root, env), "hit.by");
        const isLinked = root.endsWith("/linked");
        expect([hits.includes("gitdir:Pro.ject/"), hits.includes("gitdir:pro.ject/")]).toEqual([true, false]);
        expect([hits.includes("gitdir:Pro.ject/w/.git"), hits.includes("gitdir:**/linked")]).toEqual([
          !isLinked,
          isLinked,
        ]);
      }
    }

    // Asked by the link, only git tells a pattern that matches its name alone
    const root = `${top}/h/tree-link`;
    const env = { ...cases.env, HOME: `${top}/h` };
    expect(cases.repository(root, env).configSync()).toBe(null);
    const byName = new Set(["~/tree-link/", "~/*/.git"].flatMap((name) => [`gitdir:${name}`, `gitdir/i:${name}`]));
    cases.puts(top, { "h/.gitconfig": conditions.filter((_, i) => !byName.has(rows[i]!)).join("") });
    expect(valuesOf(await expectConfig(root, env), "hit.by")).toContain("gitdir:Pro.ject/w/.git");
  });

  it("answers null for a condition this library does not know, whichever git knows it", () => {
    const dir = cases.init();
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    cases.puts(`${dir}/.git`, { in: "[a]\nb = 1\n" });
    for (const condition of ["worktree:**", "hostname:none", "later:x", "GITDIR:**", ""]) {
      writeFileSync(`${dir}/.git/config`, `${own}[includeIf "${condition}"]\npath = in\n`);
      expect([condition, cases.repository(dir).configSync()]).toEqual([condition, null]);
    }
  });

  it("lists the files of the user, the repository and the work tree in git's order", async () => {
    const dir = cases.repo({ f: "" });
    const home = `${dir}-home`;
    cases.puts(home, { ".gitconfig": "[o]\nf = home\n", "xdg/git/config": "[o]\nf = xdg\n" });
    const env = { ...cases.env, HOME: home, XDG_CONFIG_HOME: `${home}/xdg` };
    cases.git(dir, "config", "extensions.worktreeConfig", "true");
    cases.git(dir, "config", "o.f", "local");
    cases.git(dir, "config", "--worktree", "o.f", "main tree");
    cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-l`);
    cases.git(`${dir}-l`, "config", "--worktree", "o.f", "linked");
    expect(valuesOf(await expectConfig(dir, env), "o.f")).toEqual(["xdg", "home", "local", "main tree"]);
    expect(valuesOf(await expectConfig(`${dir}-l`, env), "o.f")).toEqual(["xdg", "home", "local", "linked"]);
  });

  it("takes the entries of GIT_CONFIG_COUNT as git does, odd in form or not", async () => {
    const dir = cases.init();
    const keys: [key: string | undefined, value: string | undefined][] = [
      ["a.b", "v"],
      ["a.b", undefined],
      [undefined, "v"],
      ["", "v"],
      ["a", "v"],
      ["a.", "v"],
      [".b", "v"],
      ["a.1b", "v"],
      ["a.b_c", "v"],
      ["a_b.c", "v"],
      ["a.X Y=z.C", "v"],
      ["a.x\ny.c", "v"],
      ["a..c", "v"],
      ["1a.b", "v"],
      ["a.b", "x\ny"],
      ["a.b", " x "],
      ["a.b", ""],
      ["a.b", "é"],
      ["A-B.C-D", "v"],
      ["a.é.b", "v"],
      ["a b.c", "v"],
      ["a.b=c", "v"],
    ];
    const rows = [
      ...keys.map(([key, value]) => ({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: value })),
      ...["0", "2", "", "-1", "0x1", "1a", "99999999999999999999", "a", "1.0"].map((count) => ({
        GIT_CONFIG_COUNT: count,
        GIT_CONFIG_KEY_0: "A.B.c",
        GIT_CONFIG_VALUE_0: "v",
      })),
    ];
    const says = await Promise.all(rows.map((row) => cases.configEntries(dir, false, { ...cases.env, ...row })));
    const ours = rows.map((row) => cases.repository(dir, { ...cases.env, ...row }).configSync());
    expect(rows.map((row, i) => [row, ours[i]])).toEqual(rows.map((row, i) => [row, says[i]]));
    expect([says[0]?.at(-1), says[1]]).toEqual([["a.b", "v"], null]);
  });

  it("finds the config from a folder below, by a link to one, and where a .git file leads", async () => {
    const dir = cases.init();
    cases.git(dir, "config", "own.name", "x");
    mkdirSync(`${dir}/x/y`, { recursive: true });
    const roots = ["x/y", "rel", "crlf", "noend", "two"];
    cases.puts(dir, {
      "rel/.git": "gitdir: ../.git\n",
      "crlf/.git": "gitdir: ../.git\r\n",
      "noend/.git": "gitdir: ../.git",
      "two/.git": "gitdir: ../.git\n\n",
    });
    if (!isWindows) {
      symlinkSync("x/y", `${dir}/link`);
      roots.push("link");
    }
    for (const root of roots) {
      expect([root, (await expectConfig(`${dir}/${root}`))?.at(-1)]).toEqual([root, ["own.name", "x"]]);
    }
    for (const text of ["gitdir:../.git\n", "GITDIR: ../.git\n", "gitdir: ../rel/.git\n", "gitdir: ../none\n", ""]) {
      cases.puts(dir, { "odd/.git": text });
      const said = await cases.ask(`${dir}/odd`, ["rev-parse", "--git-dir"]);
      expect([text, cases.repository(`${dir}/odd`).infoSync() === null]).toEqual([text, said === null]);
    }
  });
});
