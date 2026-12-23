import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { type GitConfigEntry, GitRepository } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { become } from "./_become";
import { GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-cases-config");
const isWindows = process.platform === "win32";
const BOM = String.fromCodePoint(0xfeff);

afterAll(() => cases.clean());

/** A repository of nothing, and one of a file `f`: the rows read them, or make their own of a copy. */
const plain = () => cases.shared("plain", () => cases.init());
const withFile = () => cases.shared("with a file", () => cases.repo({ f: "" }));

/** What config() gives where git `says` that: the same or, where it fails, what could be read. */
const listed = (says: GitConfigEntry[] | null) => says ?? expect.any(Array);

/** Expects what git lists of every file and of the repository's own, and gives the first. */
async function expectConfig(root: string, env = cases.env): Promise<GitConfigEntry[] | null> {
  const repository = cases.repository(root, env);
  const [all, local] = await Promise.all([cases.configEntries(root, false, env), cases.configEntries(root, true, env)]);
  expect([repository.configSync(), repository.configSync({ local: true })]).toEqual([listed(all), listed(local)]);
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

/** GIT_CONFIG_COUNT's values, beside one entry. */
const COUNTS: readonly string[] = [
  "0",
  "2",
  "",
  "-1",
  "0x1",
  "1a",
  "99999999999999999999",
  "a",
  "1.0",
  " 1",
  "	1",
  "\n1",
  "+1",
  "01",
  "-0",
  "+0",
  " -0",
  "1 ",
  " ",
  "+",
  "- 1",
  "1k",
  "2147483647",
  "2147483648",
];

/** GIT_CONFIG_PARAMETERS's values. */
const PARAMETERS: readonly string[] = [
  "",
  " ",
  "'a.b'='v'",
  "'a.b=v'",
  "'a.b'",
  "'a.b'=",
  "'a.b'=''",
  "'a.b='",
  "'A.X y.C=v'",
  "'a.b=c=d'",
  "'a.x=y.c=v'",
  "'a.x=y.c'='v'",
  "'a.b'='c=d'",
  "'a.b'='x'\\''y'",
  "'a.b'='x'\\!'y'",
  "'a.b'='x\ny'",
  "'a.b'='é'",
  "'a.b=1' 'c.d'='2'",
  "'a.b=1'   'c.d=2'",
  "'a.b=1'	'c.d=2'",
  "'a.b=1'\n'c.d=2'",
  "'a.b=1' ",
  "'a.b'= 'c.d=2'",
  " 'a.b=1'",
  "a.b=1",
  "'a.b'=1",
  "'a.b",
  "'a.b'='1",
  "'a.b=1''c.d=2'",
  "'a.b=1'x",
  "'a.b'='1'x",
  "''",
  "'=v'",
  "''='v'",
  "'a'",
  "'a='",
  "'a.'",
  "'.b=1'",
  "'a..c=1'",
  "'.x.c=1'",
  "'a.1b=1'",
  "'a.b'\\",
  "'a.b'\\''",
  "'a.b'\\x'c'",
  "'a.b=1' x",
  "'a.b=1' 'c",
  "'a.b' = 'v'",
  '"a.b=1"',
  "'a.x\ny.c=1'",
  "'a b.c=1'",
  "'a.b=1' \\'",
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
    const included = cases.next(plain(), (dir) => {
      cases.puts(`${dir}/.git`, Object.fromEntries(GOOD.map((text, i) => [`in/${i}`, text])));
      // A key after each include tells in a failure which file's entries stand before it
      const includes = GOOD.map((_, i) => `[include]\npath = in/${i}\n[after]\nfile = ${i}\n`);
      appendFileSync(`${dir}/.git/config`, includes.join(""));
    });
    expect(valuesOf(await expectConfig(included), "after.file")).toEqual(GOOD.map((_, i) => String(i)));

    // What ends a file ends the repository's own too
    const dir = cases.copied(plain());
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    for (const text of GOOD.slice(-6)) {
      writeFileSync(`${dir}/.git/config`, own + text);
      expect(await cases.keepAnswers(() => expectConfig(dir))).not.toBe(null);
    }
  });

  it("lists what stands above the line in every text git gives up on", async () => {
    const texts = cases.next(plain(), (dir) => {
      cases.puts(dir, Object.fromEntries(BAD.map((text, i) => [`bad/${i}`, text])));
    });
    const says = await Promise.all(BAD.map((_, i) => cases.ask(texts, ["config", "--file", `bad/${i}`, "--list"])));
    const dir = cases.copied(plain());
    const [all, local] = [false, true].map((own) => cases.repository(dir).configSync({ local: own }));
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    const answers = BAD.map((text) => {
      writeFileSync(`${dir}/.git/config`, own + text);
      const repository = cases.repository(dir);
      return [text, repository.configSync(), repository.configSync({ local: true })];
    });
    expect(BAD.map((text, i) => [text, says[i]])).toEqual(BAD.map((text) => [text, null]));
    expect(answers).toEqual(
      BAD.map((text) => {
        const above = text.startsWith("[a]\nb = 1\n") ? [["a.b", "1"]] : [];
        return [text, [...all!, ...above], [...local!, ...above]];
      }),
    );
  });

  it("reads each include where it stands, twice the same, from one another, by every spelling of the key", async () => {
    const dir = cases.copied(plain());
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
      const listed = await cases.keepAnswers(() => expectConfig(dir));
      expect([text, valuesOf(listed, "a.b").join(" ")]).toEqual([text, values]);
    }
  });

  it.skipIf(isWindows)("takes a condition on the git directory as git does, by each name a link gives it", async () => {
    const { top, dir } = cases.kept(() => {
      const top = cases.init();
      const dir = `${top}/h/Pro.ject/w`;
      mkdirSync(dir, { recursive: true });
      renameSync(`${top}/.git`, `${dir}/.git`);
      symlinkSync("h", `${top}/home-link`);
      symlinkSync("Pro.ject/w", `${top}/h/tree-link`);
      cases.git(dir, "commit", "-q", "--allow-empty", "-m", "c");
      cases.git(dir, "worktree", "add", "-q", "--detach", `${top}/linked`);
      mkdirSync(`${top}/apart`);
      symlinkSync(`${dir}/.git`, `${top}/apart/.git`);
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
      return { top, dir };
    });
    for (const home of ["h", "home-link"]) {
      const env = { ...cases.env, HOME: `${top}/${home}` };
      for (const root of [dir, `${top}/linked`, `${top}/apart`]) {
        const hits = valuesOf(await expectConfig(root, env), "hit.by");
        const isLinked = root.endsWith("/linked");
        expect([hits.includes("gitdir:Pro.ject/"), hits.includes("gitdir:pro.ject/")]).toEqual([true, false]);
        expect([hits.includes("gitdir:Pro.ject/w/.git"), hits.includes("gitdir:**/linked")]).toEqual([
          !isLinked,
          isLinked,
        ]);
      }
    }

    // Asked by the link, git knows its name by PWD alone
    const root = `${top}/h/tree-link`;
    for (const PWD of [root, dir, dirname(top)]) {
      const hits = valuesOf(await expectConfig(root, { ...cases.env, HOME: `${top}/h`, PWD }), "hit.by");
      expect(hits).toContain("gitdir:Pro.ject/w/.git");
      expect(hits.includes("gitdir:~/tree-link/"), PWD).toBe(PWD === root && !isWindows);
    }
  });

  /** `file` includes one file a condition, which says in hit.by that the condition holds. */
  function including(file: string, conditions: readonly string[]): void {
    const own = existsSync(file) ? readFileSync(file, "utf8") : "";
    cases.puts(`${file}-in`, Object.fromEntries(conditions.map((by, i) => [String(i), `[hit]\nby = "${by}"\n`])));
    const text = conditions.map((by, i) => `[includeIf "${by}"]\npath = ${file}-in/${i}\n`).join("");
    writeFileSync(file, own + text);
  }

  it("takes a condition git does not know as one that does not hold, its path read or not", async () => {
    const dir = cases.next(withFile(), (dir) => {
      const unknown = ["hostname:none", "later:x", "GITDIR:**", "gitdir/I:**", "onbranch", "hasconfig:x:y", ""];
      including(`${dir}/.git/config`, [...unknown, "gitdir:**"]);
      appendFileSync(`${dir}/.git/config`, '[includeIf "later:y"]\npath\n'); // no value: refused where one holds
    });
    expect(valuesOf(await expectConfig(dir), "hit.by")).toEqual(["gitdir:**"]);
    expect(await cases.repository(dir).config()).toEqual(cases.repository(dir).configSync());
    await cases.expectStates(dir, { f: "clean" });
  });

  it.runIf(gitIs(98))("takes hostname: by the name the system gives this machine, a * for any part of it", async () => {
    const dir = cases.copied(withFile()); // git is asked at each run, as this machine may be renamed between two
    const host = cases.git(dir, "var", "GIT_HOSTNAME");
    const named = [host, "*", `${host.slice(0, 1)}*`, "**", `[!/]${host.slice(1).replaceAll(/./g, "?")}`];
    const others = ["", `${host}x`, host.slice(0, -1), `**/${host}`, `${host}/`, "?", "[a"];
    including(
      `${dir}/.git/config`,
      [...named, ...others].map((pattern) => `hostname:${pattern}`),
    );
    expect(valuesOf(await expectConfig(dir), "hit.by")).toEqual(named.map((pattern) => `hostname:${pattern}`));
  });

  it.skipIf(!gitIs(56))("takes worktree: by the real path of the work tree git runs in", async () => {
    const made = cases.kept(() => {
      const dir = cases.repo({ "sub/f": "" });
      cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-l`);
      cases.git(dir, "init", "-q", "--bare", "bare.git");
      cases.git(dir, "init", "-q", "away");
      cases.git(`${dir}/away`, "config", "core.worktree", `${dir}/sub`);
      return dir;
    });
    const rootOf = (dir: string) => `${dir.slice(0, dir.indexOf("/"))}/none-${basename(dir)}`;
    const conditionsOf = (dir: string) => {
      const name = basename(dir);
      const patterns = [
        "**",
        rootOf(dir),
        dir,
        `${dir}/`,
        `${dir}/sub`,
        `${dir}-l`,
        name,
        `${name}/`,
        `./${name}`,
        "./",
        "~/",
        "*",
        "",
      ];
      return patterns.flatMap((pattern) => [`worktree:${pattern}`, `worktree/i:${pattern.toUpperCase()}`]);
    };
    // Of the environment, which has no folder a `./` could start from
    const rootless = ["gitdir:./", "worktree:./", "worktree/i:./x"];
    let dir = cases.next(made, (dir) => {
      including(`${dir}-global`, conditionsOf(dir));
      cases.puts(`${dir}-in`, Object.fromEntries(rootless.map((by, i) => [String(i), `[hit]\nby = "${by}"\n`])));
      if (!isWindows) {
        symlinkSync(basename(dir), `${dir}-by`);
        symlinkSync("gone", `${dir}/lost`);
        symlinkSync("gone/in", `${dir}/deep`);
        symlinkSync("round", `${dir}/round`);
        including(`${dir}-global-links`, ["worktree:**/gone", "worktree:**/lost"]);
      }
    });
    const atRoot = rootOf(dir);
    const global = `${dir}-global`;
    const env = { ...cases.env, GIT_CONFIG_GLOBAL: global };
    const hits = async (root: string, more: Record<string, string> = {}) =>
      valuesOf(await expectConfig(dir + root, { ...env, ...more }), "hit.by");
    const top = await hits("");
    expect(top).toContain(`worktree:${dir}`);
    expect(top).toContain(`worktree/i:${dir.toUpperCase()}`);
    expect(top).not.toContain(`worktree:${dir}/sub`);
    expect(await hits("/sub")).toEqual(top);
    expect(await hits("-l")).toContain(`worktree:${dir}-l`);
    expect(await hits("/away/.git")).toContain(`worktree:${dir}/sub`);
    expect(await hits("/.git")).toEqual([]);
    expect(await hits("/bare.git")).toEqual([]);
    expect(await hits("", { GIT_WORK_TREE: `${dir}/sub`, GIT_DIR: `${dir}/.git` })).toContain(`worktree:${dir}/sub`);
    expect(await hits("/sub", { GIT_DIR: `${dir}/.git` })).toContain(`worktree:${dir}/sub`);
    if (!isWindows) {
      expect(await hits("-by")).toEqual(top);
    }
    // A folder that is not there is the work tree all the same
    const GIT_DIR = `${dir}/.git`;
    for (const GIT_WORK_TREE of [`${dir}/none`, "none", "sub/f"]) {
      expect(await hits("", { GIT_DIR, GIT_WORK_TREE })).toContain("worktree:**");
    }
    expect(await hits("", { GIT_DIR, GIT_WORK_TREE: "sub/f/" })).toContain("worktree:**");
    expect(await hits("", { GIT_DIR, GIT_WORK_TREE: atRoot })).toContain(`worktree:${atRoot}`);
    const refused = [`${dir}/none/`, "none/in", "sub/f/in"];
    if (!isWindows) {
      const GIT_CONFIG_GLOBAL = `${global}-links`;
      expect(await hits("", { GIT_DIR, GIT_WORK_TREE: "lost", GIT_CONFIG_GLOBAL })).toEqual(["worktree:**/gone"]);
      refused.push("none/..", "lost/", "deep", "round");
    }
    for (const GIT_WORK_TREE of refused) {
      const led = { ...env, GIT_DIR, GIT_WORK_TREE };
      expect([await cases.configEntries(dir, false, led), cases.repository(dir, led).configSync()]).toEqual([
        null,
        null,
      ]);
    }
    const counted = rootless.map((by, i) => ({
      [`GIT_CONFIG_KEY_${i}`]: `includeIf.${by}.path`,
      [`GIT_CONFIG_VALUE_${i}`]: `${dir}-in/${i}`,
    }));
    const environment = Object.assign({ GIT_CONFIG_COUNT: "3", GIT_CONFIG_GLOBAL: "" }, ...counted);
    expect(await hits("", environment)).toEqual(rootless);
    expect(await hits("/.git", environment)).toEqual(["gitdir:./"]);
    // What the repository's own file includes is read when the work tree is told, core.worktree after it or not
    dir = cases.next(made, (dir) => including(`${dir}/.git/config`, conditionsOf(dir)));
    expect(await hits("", { GIT_CONFIG_GLOBAL: "" })).toContain(`worktree:${dir}`);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "core.worktree", `${dir}/sub`);
    });
    expect(await hits("/sub", { GIT_CONFIG_GLOBAL: "" })).toContain(`worktree:${dir}/sub`);
  });

  it("lists the files of the user, the repository and the work tree in git's order", async () => {
    const dir = cases.kept(() => {
      const dir = cases.repo({ f: "" });
      const home = `${dir}-home`;
      cases.puts(home, { ".gitconfig": "[o]\nf = home\n", "xdg/git/config": "[o]\nf = xdg\n" });
      cases.git(dir, "config", "extensions.worktreeConfig", "true");
      cases.git(dir, "config", "o.f", "local");
      cases.git(dir, "config", "--worktree", "o.f", "main tree");
      cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-l`);
      cases.git(`${dir}-l`, "config", "--worktree", "o.f", "linked");
      return dir;
    });
    const env = { ...cases.env, HOME: `${dir}-home`, XDG_CONFIG_HOME: `${dir}-home/xdg` };
    expect(valuesOf(await expectConfig(dir, env), "o.f")).toEqual(["xdg", "home", "local", "main tree"]);
    expect(valuesOf(await expectConfig(`${dir}-l`, env), "o.f")).toEqual(["xdg", "home", "local", "linked"]);
  });

  it("takes the entries of GIT_CONFIG_COUNT as git does, odd in form or not", async () => {
    const dir = plain();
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
      ...COUNTS.map((count) => ({
        GIT_CONFIG_COUNT: count,
        GIT_CONFIG_KEY_0: "A.B.c",
        GIT_CONFIG_VALUE_0: "v",
      })),
    ];
    const says = await Promise.all(rows.map((row) => cases.configEntries(dir, false, { ...cases.env, ...row })));
    const ours = rows.map((row) => cases.repository(dir, { ...cases.env, ...row }).configSync());
    expect(rows.map((row, i) => [row, ours[i]])).toEqual(rows.map((row, i) => [row, listed(says[i])]));
    expect([says[0]?.at(-1), says[1]]).toEqual([["a.b", "v"], null]);
  });

  it("finds the config from a folder below, by a link to one, and where a .git file leads", async () => {
    const roots = ["x/y", "rel", "crlf", "noend", "two", ...(isWindows ? [] : ["link"])];
    const odd = ["gitdir:../.git\n", "GITDIR: ../.git\n", "gitdir: ../rel/.git\n", "gitdir: ../none\n", ""];
    const dir = cases.next(plain(), (dir) => {
      cases.git(dir, "config", "own.name", "x");
      mkdirSync(`${dir}/x/y`, { recursive: true });
      cases.puts(dir, {
        "rel/.git": "gitdir: ../.git\n",
        "crlf/.git": "gitdir: ../.git\r\n",
        "noend/.git": "gitdir: ../.git",
        "two/.git": "gitdir: ../.git\n\n",
        ...Object.fromEntries(odd.map((text, i) => [`odd${i}/.git`, text])),
      });
      if (!isWindows) {
        symlinkSync("x/y", `${dir}/link`);
      }
    });
    for (const root of roots) {
      expect([root, (await expectConfig(`${dir}/${root}`))?.at(-1)]).toEqual([root, ["own.name", "x"]]);
    }
    for (const [i, text] of odd.entries()) {
      const said = await cases.ask(`${dir}/odd${i}`, ["rev-parse", "--git-dir"]);
      expect([text, cases.repository(`${dir}/odd${i}`).infoSync() === null]).toEqual([text, said === null]);
    }
  });

  /** What git says and what we do of the whole config, the repository's own and where it is. */
  async function expectAnswers(root: string, env: typeof cases.env): Promise<GitConfigEntry[] | null> {
    const top = await cases.ask(root, ["rev-parse", "--git-dir"], env);
    const repository = cases.repository(root, env);
    expect([
      repository.infoSync() === null,
      repository.refListSync() === null,
      repository.worktreesSync() === null,
    ]).toEqual(Array.from({ length: 3 }, () => top === null));
    return expectConfig(root, env);
  }

  const parameters = (...entries: readonly string[]) => ({
    ...cases.env,
    GIT_CONFIG_PARAMETERS: entries.map((entry) => `'${entry}'`).join(" "),
  });

  it("takes the entries of GIT_CONFIG_PARAMETERS as git does, after those of GIT_CONFIG_COUNT", async () => {
    let dir = plain();
    const rows = await Promise.all(
      PARAMETERS.map(async (text) => {
        const env = { ...cases.env, GIT_CONFIG_PARAMETERS: text };
        return [text, await cases.configEntries(dir, false, env), cases.repository(dir, env).configSync()] as const;
      }),
    );
    expect(rows.map(([text, , ours]) => [text, ours])).toEqual(rows.map(([text, says]) => [text, listed(says)]));
    expect(rows.filter(([, says]) => says === null).length).toBeGreaterThan(20);

    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "a.b", "file");
    });
    const counted = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "counted" };
    expect(valuesOf(await expectAnswers(dir, { ...parameters("a.b=parameter"), ...counted }), "a.b")).toEqual([
      "file",
      "counted",
      "parameter",
    ]);
  });

  it("fails but for the config, as every git command, for what the environment may not say", async () => {
    const dir = plain();
    const rows = [
      "include.path=in",
      "include.path=",
      "include.path",
      "include.path=~no such user/in",
      "includeIf.gitdir:**.path=in",
      // git reads every remote URL first, each hasconfig: condition taken as true
      "includeIf.hasconfig:remote.*.url:*.path=in",
      "includeIf.hasconfig:remote.*.url:none.path=in",
      "includeIf.gitdir:none/.path=in",
      "includeIf.onbranch:main.path",
      "includeIf.onbranch:other.path",
      "includeIf.later:x.path",
      "include.foo=in",
      "core.worktree=none",
      "extensions.later=1",
      "core.repositoryformatversion=9",
      "core.bare",
      "include.path=/none/none",
    ];
    const failed: string[] = [];
    for (const row of rows) {
      if ((await expectAnswers(dir, parameters(row))) === null) {
        failed.push(row);
      }
    }
    expect(failed).toEqual([...rows.slice(0, 7), "includeIf.onbranch:main.path"]);
    expect(await expectAnswers(dir, { ...cases.env, GIT_CONFIG_NOSYSTEM: "maybe" })).toBe(null);
    // the one git config --list alone takes
    const maybe = parameters("core.bare=maybe");
    expect(await cases.ask(dir, ["rev-parse", "--git-dir"], maybe)).toBe(null);
    expect(cases.repository(dir, maybe).infoSync()).toBe(null);
    expect((await expectConfig(dir, maybe))?.at(-1)).toEqual(["core.bare", "maybe"]);
  });

  it("follows the includes the environment names, where they stand, and reads them again once changed", async () => {
    const dir = cases.copied(plain());
    cases.puts(dir, { in: "[hit]\nby = one\n[include]\npath = deeper\n", deeper: "[hit]\nby = two\n" });
    cases.puts(cases.dir, { "home/of-home": "[hit]\nby = home\n" });
    const env = parameters("hit.by=0", `include.path=${dir}/in`, "include.path=~/of-home", "hit.by=9");
    const held = cases.repository(dir, env);
    const first = await cases.keepAnswers(() => expectAnswers(dir, env));
    expect(valuesOf(first, "hit.by")).toEqual(["0", "one", "two", "home", "9"]);

    expect(held.configSync()).toEqual(first);
    cases.puts(dir, { deeper: "[hit]\nby = changed\n" });
    expect(valuesOf(held.configSync(), "hit.by")).toEqual(["0", "one", "changed", "home", "9"]);

    // since git 2.51 the error of a relative gitdir: outside a file is a condition that holds (include_by_gitdir)
    const conditions = ["gitdir:**/.git", "gitdir:none/", ...(gitIs(51) ? ["gitdir:./none"] : []), "onbranch:main"]
      .concat("onbranch:x")
      .concat(gitIs(36) ? ["hasconfig:remote.*.url:https://one/**", "hasconfig:remote.*.url:https://two/**"] : []);
    const named = cases.next(plain(), (dir) => {
      cases.git(dir, "config", "remote.o.url", "https://one/");
      cases.puts(dir, Object.fromEntries(conditions.map((by, i) => [`c${i}`, `[hit]\nby = "${by}"\n`])));
    });
    const rows = conditions.map((condition, i) => `includeIf.${condition}.path=${named}/c${i}`);
    expect(valuesOf(await expectAnswers(named, parameters(...rows)), "hit.by")).toEqual(
      ["gitdir:**/.git", ...(gitIs(51) ? ["gitdir:./none"] : []), "onbranch:main"].concat(
        gitIs(36) ? ["hasconfig:remote.*.url:https://one/**"] : [],
      ),
    );
    if (gitIs(36)) {
      const two = parameters("remote.p.url=https://two/", ...rows);
      expect(valuesOf(await expectConfig(named, two), "hit.by")).toContain("hasconfig:remote.*.url:https://two/**");
    }
  });

  it("takes core.bare from the environment for what info and the work trees tell, not for the work tree", async () => {
    const dir = cases.keptRepo({ f: "" }, (dir) => {
      cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-l`);
      cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}-b`);
    });
    const bares: string[][] = [];
    const entries = ["core.bare=true", "core.bare=false", "core.bare", "core.bare=0"];
    for (const root of [dir, `${dir}-l`, `${dir}-b`, `${dir}/.git`]) {
      const told: string[] = [];
      for (const entry of entries) {
        const env = parameters(entry);
        const says = (await cases.ask(root, ["rev-parse", "--is-bare-repository"], env))!.toString().trim();
        expect([root, entry, cases.repository(root, env).infoSync()?.bare]).toEqual([root, entry, says === "true"]);
        await cases.expectWorktrees(root, env);
        told.push(says);
      }
      bares.push(told);
    }
    const [tree, none] = [Array(4).fill("false"), ["true", "false", "true", "false"]];
    expect(bares).toEqual([tree, tree, none, none]);
    await cases.expectStates(dir, { f: "clean" }, { env: parameters("core.bare=true") });
  });

  it("takes onbranch: by an unborn branch below a branch's file, which git finds missing", async () => {
    const dir = cases.keptRepo({ a: "1\n" }, (dir) => {
      cases.git(dir, "branch", "a");
      cases.git(dir, "symbolic-ref", "HEAD", "refs/heads/a/b"); // refs/heads/a is a file: a/b is no file below it
      cases.puts(`${dir}/.git`, { "on-ab": "[on]\nab = 1\n" });
      cases.git(dir, "config", "includeIf.onbranch:a/b.path", "on-ab");
    });
    const kept = cases.repository(dir);
    kept.configSync();
    const entries = await cases.configEntries(dir);
    expect(valuesOf(entries, "on.ab")).toEqual(["1"]);
    expect([cases.repository(dir).configSync(), kept.configSync()]).toEqual([entries, entries]);
    await cases.expectRefs(dir, ["HEAD", "refs/heads/a", "refs/heads/a/b"]);
    expect(kept.refsSync(["HEAD"])).toEqual([{ name: "HEAD", oid: null, target: "refs/heads/a/b" }]);
  });

  it.runIf(gitIs(45)).each([
    ["files", ["--ref-format=files"]],
    ["a reftable", ["--ref-format=reftable"]],
    ["a reftable of sha256", ["--ref-format=reftable", "--object-format=sha256"]],
  ])("takes onbranch: by the branch HEAD is on, born or not, in %s", async (_name, options) => {
    const unborn = cases.kept(() => {
      const dir = cases.init(...options);
      const branches = ["main", "ma*", "top/**", "top/", "side", "x"];
      cases.puts(dir, Object.fromEntries(branches.map((name, i) => [`.git/b${i}`, `[hit]\nby = "${name}"\n`])));
      const conditions = branches.map((name, i) => `[includeIf "onbranch:${name}"]\npath = b${i}\n`).join("");
      appendFileSync(`${dir}/.git/config`, conditions);
      return dir;
    });
    const hits = async (root: string) => valuesOf(await expectConfig(root), "hit.by");
    const dir = cases.copied(unborn);
    const held = cases.repository(dir);

    expect(await hits(unborn)).toEqual(["main", "ma*"]);
    expect(valuesOf(held.configSync(), "hit.by")).toEqual(["main", "ma*"]);
    const born = cases.next(unborn, (dir) => {
      cases.commit(dir);
      cases.git(dir, "checkout", "-q", "-b", "top/a");
    });
    become(dir, born);
    expect(await hits(born)).toEqual(["top/**", "top/"]);
    expect(valuesOf(held.configSync(), "hit.by")).toEqual(["top/**", "top/"]);
    const linked = cases.next(born, (dir) => {
      cases.git(dir, "worktree", "add", "-q", "-b", "side", `${dir}-l`);
    });
    expect([await hits(`${linked}-l`), await hits(linked)]).toEqual([["side"], ["top/**", "top/"]]);
    const detached = cases.next(linked, (dir) => {
      cases.git(dir, "checkout", "-q", "--detach");
    });
    expect(await hits(detached)).toEqual([]);
    const remote = cases.next(detached, (dir) => {
      cases.git(dir, "symbolic-ref", "HEAD", "refs/remotes/main");
    });
    expect(await hits(remote)).toEqual([]);
  });

  describe.runIf(gitIs(45) && !isWindows)("of an onbranch: that hangs on reftables", () => {
    /** Its tables, newest last: many refs in the first, so that git merges none of the second into it. */
    const tablesOf = (dir: string) => readFileSync(`${dir}/.git/reftable/tables.list`, "utf8").trimEnd().split("\n");
    const onTables = () => {
      const dir = cases.init("--ref-format=reftable");
      cases.commit(dir);
      const id = cases.git(dir, "rev-parse", "HEAD").toString().trim();
      const many = Array.from({ length: 500 }, (_, i) => `create refs/heads/b${i} ${id}\n`).join("");
      cases.gitIn(dir, many, "update-ref", "--stdin");
      cases.git(dir, "branch", "last");
      cases.puts(dir, { ".git/in": "[hit]\nby = main\n" });
      cases.git(dir, "config", "includeIf.onbranch:main.path", "in");
      return dir;
    };

    it("keeps no answer of a table that did not open for want of a descriptor", () => {
      const dir = cases.kept(onTables);
      expect(tablesOf(dir).length).toBeGreaterThan(1); // each held open: the one descriptor left opens the first alone
      const helper = fileURLToPath(new URL("_child-process-helper.mjs", import.meta.url));
      const asked = JSON.stringify({ mode: "few-descriptors", dir, key: "hit.by", left: 1 });
      const args = ["-c", 'ulimit -n 64 && exec "$0" "$1" "$2"', process.execPath, helper, asked];
      const r = spawnSync("sh", args, { encoding: "utf8", env: cases.env, timeout: 20_000 });
      expect(JSON.parse(r.stdout)).toEqual([null, true, "main", "main"]);
    });

    it("reads a table denied once", () => {
      const dir = cases.copied(cases.kept(onTables));
      const table = `${dir}/.git/reftable/${tablesOf(dir)[0]!}`;
      chmodSync(table, 0);
      const repository = new GitRepository({ root: dir, env: cases.env, revalidate: false });
      const reads = () => {
        const before = binding.gitReadsForTests();
        expect(repository.configSync()).toBeNull();
        return binding.gitReadsForTests() - before;
      };
      expect([reads() > 0, reads(), reads()]).toEqual([true, 0, 0]);
      chmodSync(table, 0o644);
    });
  });

  it.runIf(gitIs(45))("follows the symbolic refs HEAD leads to in a reftable to the branch at their end", async () => {
    let dir = cases.kept(() => {
      const dir = cases.init("--ref-format=reftable");
      cases.puts(dir, { ".git/in": "[hit]\nby = main\n" });
      cases.git(dir, "config", "includeIf.onbranch:main.path", "in");
      return dir;
    });
    const links = ["one", "two", "three", "four", "five", "six"].map((name) => `refs/heads/${name}`);
    const answers: boolean[] = [];
    for (const [i, name] of links.entries()) {
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "symbolic-ref", name, links[i - 1] ?? "refs/heads/main");
        cases.git(dir, "symbolic-ref", "HEAD", name);
      });
      answers.push(valuesOf(await expectConfig(dir), "hit.by").length === 1);
    }
    expect(answers).toEqual([true, true, true, false, false, false]); // as far as git follows them
  });

  it.skipIf(isWindows)("expands another user's home and git's own folder in every path of the config", async () => {
    const { username, homedir: home } = userInfo();
    const dir = cases.kept(() => {
      const dir = cases.repo({ f: "", g: "" });
      const mine = `~${username}/${relative(home, dir)}`;
      cases.puts(dir, { in: "[hit]\nby = user\n", rules: "n\n", attrs: "f x=user\n", n: "" });
      cases.git(dir, "config", "include.path", `${mine}/in`);
      cases.git(dir, "config", "core.excludesFile", `${mine}/rules`);
      cases.git(dir, "config", "core.attributesFile", `${mine}/attrs`);
      return dir;
    });
    const git = cases.git(dir, "-c", "a.b=%(prefix)/", "config", "--type=path", "a.b");
    expect(valuesOf(await expectConfig(dir), "hit.by")).toEqual(["user"]);
    expect(await cases.expectUntracked(dir)).toContainEqual(["n"]);
    expect(cases.repository(dir).attributeSync([`${dir}/f`], "x")).toEqual(["user"]);
    expect(cases.git(dir, "check-attr", "x", "f")).toBe("f: x: user");

    // a text of git's own that is no config: git fails on it only where it finds it
    const description = "share/git-core/templates/description";
    expect([description, existsSync(git + description)]).toEqual([description, true]);
    const none = cases.next(plain(), (dir) => {
      cases.git(dir, "config", "include.path", "%(prefix)/none");
    });
    expect(await expectConfig(none)).not.toBe(null);
    const prefixed = cases.next(plain(), (dir) => {
      writeFileSync(`${dir}/.git/config`, `[include]\npath = %(prefix)/${description}\n`);
    });
    expect(await cases.configEntries(prefixed)).toBe(null);
    expect(cases.repository(prefixed).configSync()).toEqual([["include.path", `%(prefix)/${description}`]]);
    const rules = cases.next(withFile(), (dir) => {
      cases.puts(dir, { "# Lines that start with '#' are comments.": "", "*~": "", a: "" });
      cases.git(dir, "config", "core.excludesFile", `%(prefix)/${description}`);
      cases.puts(dir, {
        [readFileSync(git + description, "utf8")
          .trim()
          .replaceAll("/", " ")]: "",
      });
    });
    await cases.expectUntracked(rules);
  });

  it("takes gitdir: as git does where it starts in the git directory itself", async () => {
    const { dir, global } = cases.kept(() => {
      const dir = cases.repo({ f: "" });
      cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}/l`);
      cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}/b.git`);
      const patterns = [
        ".git",
        ".git/",
        ".git/*",
        "**/.git/**",
        "b.git/",
        "b.git",
        "l/",
        "worktrees/l/",
        "~",
        "~/",
        "/",
      ].concat(
        `${dir}/`,
        `${dir}/.git`,
        `${dir}/.git/`,
        "~/.git/",
        isWindows ? [] : ["~no such user/", "~no such user/.git"],
      );
      const rows = patterns.flatMap((pattern) => ["gitdir", "gitdir/i"].map((kind) => `${kind}:${pattern}`));
      cases.puts(dir, Object.fromEntries(rows.map((row, i) => [`in/${i}`, `[hit]\nby = "${row}"\n`])));
      const global = `${dir}/global`;
      cases.puts(dir, { global: rows.map((row, i) => `[includeIf "${row}"]\npath = in/${i}\n`).join("") });
      return { dir, global };
    });
    const roots = ["", "/.git", "/b.git", "/b.git/refs", "/.git/refs", "/.git/worktrees/l", "/l"];
    const hits = new Map<string, (string | null)[]>();
    for (const home of [dir, `${dir}/.git`]) {
      const env = { ...cases.env, HOME: home, GIT_CONFIG_GLOBAL: global };
      for (const root of roots) {
        hits.set(`${home.slice(dir.length)}:${root}`, valuesOf(await expectConfig(dir + root, env), "hit.by"));
      }
    }
    const by = (pattern: string, ...asked: readonly string[]) => asked.map((name) => hits.get(name)!.includes(pattern));
    expect(by("gitdir:.git/", ":", ":/.git", ":/.git/refs")).toEqual([false, true, false]);
    expect(by("gitdir:b.git/", ":/b.git", ":/b.git/refs")).toEqual([true, false]);
    expect(by("gitdir:~", ":/.git", "/.git:/.git")).toEqual([false, true]);
  });

  it("takes gitdir: by GIT_DIR as named or git's own `.`, from the folder git runs in, unless the work tree lies above it", async () => {
    let dir = cases.kept(() => {
      const dir = cases.repo({ f: "", "sub/g": "" });
      cases.git(cases.dir, "clone", "-q", "--bare", dir, `${dir}/b.git`);
      const rows = ["gitdir:b.git/", "gitdir:.git/"];
      cases.puts(dir, Object.fromEntries(rows.map((row, i) => [`in/${i}`, `[hit]\nby = "${row}"\n`])));
      cases.puts(dir, { global: rows.map((row, i) => `[includeIf "${row}"]\npath = in/${i}\n`).join("") });
      if (!isWindows) {
        symlinkSync("b.git", `${dir}/link`);
        cases.puts(dir, { "global-one": `[includeIf "gitdir:${dir}/b.git/"]\npath = in/0\n` });
      }
      return dir;
    });
    const own = () => ({ ...cases.env, GIT_CONFIG_GLOBAL: `${dir}/global` });
    const hits = async (root: string, gitDir: string | null, more: Record<string, string> = {}) => {
      const env = { ...own(), ...(gitDir !== null && { GIT_DIR: gitDir }), ...more };
      return valuesOf(await expectConfig(dir + root, env), "hit.by");
    };
    // git matches the realpath, then GIT_DIR as named: from the folder it runs in when relative
    expect(await hits("/b.git", ".")).toEqual(["gitdir:b.git/"]);
    expect(await hits("/b.git/refs", "..")).toEqual(["gitdir:b.git/"]);
    expect(await hits("/b.git", "../b.git")).toEqual(["gitdir:b.git/"]);
    expect(await hits("/b.git", `${dir}/b.git/.`)).toEqual(["gitdir:b.git/"]);
    expect(await hits("/b.git", `${dir}/b.git`)).toEqual([]);
    expect(await hits("/sub", "../.git/.")).toEqual(["gitdir:.git/"]); // the work tree is the folder git runs in
    expect(await hits("/sub", "../.git/.", { GIT_WORK_TREE: `${dir}/sub` })).toEqual(["gitdir:.git/"]);
    expect(await hits("/sub", "../.git/.", { GIT_WORK_TREE: `${dir}/b.git` })).toEqual(["gitdir:.git/"]);
    // Below the work tree git takes the realpath alone
    expect(await hits("/sub", "../.git/.", { GIT_WORK_TREE: dir })).toEqual([]);
    expect(await hits("/sub", `${dir}/.git/.`, { GIT_WORK_TREE: dir })).toEqual([]);
    expect(await hits("/b.git", null, { GIT_WORK_TREE: `${dir}/b.git` })).toEqual(["gitdir:b.git/"]);
    expect(await hits("/b.git", null, { GIT_WORK_TREE: dir })).toEqual([]);
    expect(await hits("/.git", null)).toEqual(["gitdir:.git/"]);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "core.worktree", dir);
    });
    expect(await hits("/sub", "../.git/.")).toEqual([]);
    expect(await hits("/.git", null)).toEqual([]);
    expect(await hits("", "./.git/.")).toEqual(["gitdir:.git/"]);

    if (!isWindows) {
      expect(await hits("/link", ".", { PWD: `${dir}/link` })).toEqual([]);
      expect(await hits("/link", ".", { PWD: dirname(dir) })).toEqual(["gitdir:b.git/"]);
      const env = { ...cases.env, GIT_CONFIG_GLOBAL: `${dir}/global-one`, GIT_DIR: `${dir.slice(1)}/b.git/.` };
      expect(valuesOf(await expectConfig("/", env), "hit.by")).toEqual(["gitdir:b.git/"]);
    }
  });

  it("answers nothing but the config where core.worktree leads to no folder, all in a linked work tree", async () => {
    const dir = cases.keptRepo({ f: "" }, (dir) => {
      cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-l`);
      cases.git(dir, "config", "core.worktree", "../none");
    });
    for (const [root, fails] of [
      [dir, true],
      [`${dir}/.git`, true],
      [`${dir}-l`, false],
    ] as const) {
      expect([root, await cases.ask(root, ["for-each-ref"])].map((said) => said === null)).toEqual([false, fails]);
      const repository = cases.repository(root);
      const answers = [repository.refsSync(["HEAD"]), repository.refListSync(), repository.worktreesSync()];
      expect([root, ...answers.map((answer) => answer === null)]).toEqual([root, fails, fails, fails]);
      expect(repository.resolveSync(["HEAD"])?.[0] == null).toBe(fails);
      await expectAnswers(root, cases.env);
    }
  });

  const optional: [name: string, value: string, fails: boolean][] = gitIs(52) // :(optional) came with git 2.52
    ? [["core.excludesFile", ":(optional)folder", true]]
    : [];
  // A symlink to the folder: git's open follows it (a junction on Windows: asked in the Windows session)
  const linked: [name: string, value: string, fails: boolean][] = isWindows
    ? []
    : [
        ["core.excludesFile", "link", true],
        ["info/exclude", "link", true],
      ];
  it.each<[name: string, value: string, fails: boolean]>([
    ["core.excludesFile", "folder", true],
    ...optional,
    ...linked,
    ["info/exclude", "", true],
    ["git/ignore of the user", "", true],
    [".gitignore", "", false],
    ["core.attributesFile", "folder", false],
  ])("reads %s naming a folder %s as git does: the rules fail, the index does not", async (name, value, fails) => {
    const base = cases.shared("beside a folder", () => {
      const dir = cases.repo({ f: "", "sub/g": "" });
      cases.puts(dir, { new: "", "folder/h": "", "xdg/git/config": "" });
      return dir;
    });
    const dir = cases.next(base, (dir) => {
      if (value === "link") {
        const link = name === "info/exclude" ? `${dir}/.git/info/exclude` : `${dir}/.git/link`;
        rmSync(link, { force: true });
        symlinkSync(`${dir}/folder`, link);
        if (name !== "info/exclude") {
          cases.git(dir, "config", name, link);
        }
      } else if (value) {
        cases.git(dir, "config", name, value);
      } else if (name === "info/exclude") {
        rmSync(`${dir}/.git/info`, { recursive: true, force: true });
        mkdirSync(`${dir}/.git/info/exclude`, { recursive: true });
      } else {
        mkdirSync(name === ".gitignore" ? `${dir}/.gitignore` : `${dir}/xdg/git/ignore`);
      }
    });
    const env = { ...cases.env, XDG_CONFIG_HOME: `${dir}/xdg` };
    const asked = { env };
    const listed = await cases.expectUntracked(dir, undefined, asked);
    expect(listed.map((names) => names.length > 0)).toEqual([!fails, !fails, false, false, true, true]);
    expect(await cases.expectTracked(dir, {}, asked)).toEqual(["f", "sub/g"]);
    const says = await cases.ask(dir, ["check-ignore", "--no-index", "new"], env);
    expect(says === null).toBe(fails);
    expect(cases.repository(dir, env).isIgnoredSync([`${dir}/new`])).toEqual([fails ? null : false]);
    expect(cases.repository(dir, env).statusSync([`${dir}/new`], { ignored: true })).toEqual([
      fails ? "unknown" : "untracked",
    ]);
  });

  it("reads the number of a boolean or of core.abbrev as git does: in another base, with a sign or a unit", async () => {
    const dir = cases.copied(
      cases.kept(() => {
        const dir = cases.repo({ a: "1\n", ".gitignore": "B\n", ".gitattributes": "a diff=d\n" });
        cases.puts(dir, { a: "1\n2\n", new: "", system: "" });
        return dir;
      }),
    );
    const config = `${dir}/.git/config`;
    const own = readFileSync(config, "utf8");
    const version1 = "[core]\nrepositoryFormatVersion = 1\n[extensions]\n";
    const ignored = (says: boolean | null) => (says === null ? null : says ? "b" : "");
    type Answer = (of: GitRepository) => string | null | undefined;
    type Asked = [name: string, config: string, args: string[], ours: Answer, env?: GitCases["env"]];
    const asked = (value: string): Asked[] => {
      const numstat = ["diff", "--numstat", "-z", "--no-renames", "HEAD", "--", "a"];
      const head = (of: GitRepository) => of.resolveSync(["HEAD"])?.[0];
      const entries = { ...cases.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.bare", GIT_CONFIG_VALUE_0: value };
      const system = { ...cases.env, GIT_CONFIG_SYSTEM: `${dir}/system`, GIT_CONFIG_NOSYSTEM: value };
      const bare = ["rev-parse", "--is-bare-repository"];
      const id = ["rev-parse", "HEAD"];
      return [
        [
          "an ignore's case",
          "[core]\nignoreCase = VALUE\n",
          ["check-ignore", "--no-index", "b"],
          (of) => ignored(of.isIgnoredSync([`${dir}/b`])![0]!),
        ],
        ...(gitIs(45) // an older one takes no number
          ? [
              [
                "untracked files",
                "[status]\nshowUntrackedFiles = VALUE\n",
                ["status", "--porcelain", "-z", "--untracked-files=normal"],
                (of) => of.changesSync()?.toString(),
              ] satisfies Asked,
            ]
          : []),
        [
          "a driver's binary",
          '[diff "d"]\nbinary = VALUE\n',
          numstat,
          (of) => of.diffSync({ format: "numstat", folders: ["a"] })?.toString(),
        ],
        [
          "an abbreviation",
          "[core]\nabbrev = VALUE\n",
          ["rev-parse", "--short", "HEAD"],
          (of) => of.shortIdSync("HEAD"),
        ],
        ["bare", "[core]\nbare = VALUE\n", bare, (of) => of.infoSync()?.bare.toString()],
        ["bare by the environment", "", bare, (of) => of.infoSync()?.bare.toString() ?? null, entries],
        ["an extension", `${version1}worktreeConfig = VALUE\n`, id, head],
        ...(gitIs(48)
          ? [["an extension of version 1", `${version1}relativeWorktrees = VALUE\n`, id, head] satisfies Asked]
          : []),
        [
          "no system config",
          "",
          ["config", "--get", "core.bare"],
          // config() lists all the same where the variable is refused, on which git fails: tracked() tells
          (of) => of.trackedSync() && of.configSync()?.find((entry) => entry[0] === "core.bare")?.[1],
          system,
        ],
      ];
    };
    const taken = [
      "1k",
      "2M",
      "1g",
      "0x1",
      "0X0",
      "010",
      "00",
      "-1",
      "+1",
      "-0",
      "0k",
      " 1",
      "7",
      "0x9",
      "-2147483648",
    ];
    const refused = ["08", "2g", "1kb", "1 k", "k", "0x", "-", "1.0", "2147483648"];
    const says: string[] = [];
    const ours: string[] = [];
    for (const value of [...taken, ...refused]) {
      for (const [name, text, args, answer, env = cases.env] of asked(value)) {
        writeFileSync(config, own + text.replace("VALUE", `"${value}"`));
        const end = await cases.keepAnswers(() => cases.ask(dir, args, env));
        const said = end?.toString().trimEnd().replace(/\0$/, "") ?? null;
        says.push(`${name} ${value}: ${said}`);
        ours.push(`${name} ${value}: ${answer(cases.repository(dir, env))?.replace(/\0$/, "") ?? null}`);
      }
    }
    expect(ours).toEqual(says);
    const named = asked("").map(([name]) => name);
    const failing = (value: string) => named.filter((name) => says.includes(`${name} ${value}: null`));
    expect(failing("1k")).toEqual([]);
    expect(failing("08")).toEqual(named);
  });

  it("opens the repository by its last format version, below 0 whatever its extensions, none at all on -1", async () => {
    const dir = cases.copied(cases.kept(() => cases.repo({ a: "1\n" })));
    const config = `${dir}/.git/config`;
    const own = readFileSync(config, "utf8").replace(/^\trepositoryformatversion.*\n|^\tbare.*\n/gm, "");
    const opened = async (...versions: string[]) => {
      const lines = versions.map((value) => `repositoryFormatVersion = ${value}\n`).join("");
      const says: string[] = [];
      for (const rest of ["", "bare = true\n", "[extensions]\nnosuch = 1\n", "[extensions]\nobjectFormat = sha256\n"]) {
        writeFileSync(config, `${own}[core]\n${lines}${rest}`);
        const name = `${versions.join()} ${rest}`;
        const [git, head] = await cases.keepAnswers(async () => [
          await cases.ask(dir, ["rev-parse", "--is-bare-repository", "--show-object-format"]),
          await cases.ask(dir, ["rev-parse", "HEAD"]),
        ]);
        const said = git == null ? "fails" : git.toString().trim().replace("\n", " ");
        const info = cases.repository(dir).infoSync();
        expect(info ? `${info.bare} ${info.objectFormat}` : "fails", name).toBe(said);
        const id = head?.toString().trim() ?? null;
        expect(cases.repository(dir).resolveSync(["HEAD"])?.[0] ?? null, name).toBe(id);
        says.push(said);
      }
      return says.join("|");
    };

    const none = "false sha1|false sha1|false sha1|false sha1";
    const below = "false sha1|true sha1|false sha1|false sha256";
    expect([await opened(), await opened("-1"), await opened("1", "-1")]).toEqual([none, none, none]);
    if (gitIs(56)) {
      // under a version below -1 git 2.50.1 opens a work tree beside core.bare = true, 2.56.1 a bare repository
      expect([await opened("-2"), await opened("-1k")]).toEqual([below, below]);
    }
    for (const zero of [["0"], ["00"], ["0k"], ["2", "0"]]) {
      expect(await opened(...zero), zero.join()).toBe("false sha1|true sha1|false sha1|fails");
    }
    for (const one of [["1"], ["0x1"], ["+1"], ["5", "1"]]) {
      expect(await opened(...one), one.join()).toBe("false sha1|true sha1|fails|false sha256");
    }
    for (const refused of [["2"], ["1k"], ["0", "2"], ["08"], ["x", "0"], [""]]) {
      expect(await opened(...refused), refused.join()).toBe("fails|fails|fails|fails");
    }
  });
});
