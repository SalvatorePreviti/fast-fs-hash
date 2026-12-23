import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { GitConfigEntry, GitConfigOptions } from "fast-fs-hash";
import { GitRepository } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";
import { madeIn } from "./_kept";

const cases = new GitCases("git-config");
const isWindows = process.platform === "win32";
/** Whether the git here reads files as the calls do: 2.45 keeps a tab inside a value, 2.44 knows refStorage. */
const asOurs = gitIs(45);

afterAll(() => cases.clean());

type Env = GitCases["env"];
type Entries = GitConfigEntry[] | null;

/** git with no system config, and the user's under home and xdg. */
const envOf = (dir: string, more: Env = {}): Env => ({
  ...cases.env,
  HOME: join(dir, "home"),
  XDG_CONFIG_HOME: join(dir, "xdg"),
  ...more,
});

let dirSeq = 0;

/** A git directory written by hand at dir, as git init is a process. */
function gitDir(dir: string, config: string | null, head = "ref: refs/heads/main\n"): void {
  for (const folder of ["objects", "refs"]) {
    mkdirSync(join(dir, folder), { recursive: true });
  }
  writeFileSync(join(dir, "HEAD"), head);
  if (config !== null) {
    writeFileSync(join(dir, "config"), config);
  }
}

/** {@link written}, a kept fixture of its own where it is part of none. */
function tree(config: string | null, files: Record<string, string> = {}, head?: string): string {
  const make = () => written(config, files, head);
  return madeIn("") === "" ? cases.kept(make) : make();
}

/** A work tree with that config, and files named from its top; null: no config file. */
function written(config: string | null, files: Record<string, string> = {}, head?: string): string {
  const dir = join(cases.dir, `r${dirSeq++}`);
  gitDir(join(dir, ".git"), config, head);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

/** What git config --list says: its entries, or null when it fails. */
function gitSays(dir: string, env: Env = envOf(dir), local = false): Entries {
  const { failed, entries } = gitPrints(dir, env, local ? ["--local", "--includes"] : []);
  return failed ? null : entries;
}

/** The entries git prints of the file at `name` alone, up to a line it cannot parse: asked above the repository, as
 *  git would fail on a refused one. */
const inFile = (dir: string, name = ".git/config"): GitConfigEntry[] =>
  gitPrints(dirname(dir), envOf(dirname(dir)), ["--file", join(dir, name)]).entries;

/** The entries git config `args` --list prints, where it fails those before what it fails on. */
function gitPrints(
  dir: string,
  env: Env,
  args: readonly string[] = [],
): { failed: boolean; entries: GitConfigEntry[] } {
  const listed = cases.askSync(dir, ["config", ...args, "--list", "-z"], env);
  const entries = listed.out
    .toString()
    .split("\0")
    .slice(0, -1)
    .map((entry): GitConfigEntry => {
      const end = entry.indexOf("\n");
      return end < 0 ? [entry, null] : [entry.slice(0, end), entry.slice(end + 1)];
    });
  return { failed: listed.code !== 0, entries };
}

function ask(root: string, env: Env = envOf(root), local: GitConfigOptions["local"] = false): Entries {
  return new GitRepository({ root, env }).configSync({ local });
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

const SECTIONS =
  '[a]|[A-1]|[a.B]|[a "X"]|[a \t"x.\\"y\\\\z\\q"]|[a ""]|[Remote "o"]|[remote.p]|[branch "é]"]|[a] k = same line|[core]|[core] bare = False|[core] bare = 2|[core] worktree = ..'.split(
    "|",
  );
const BAD_SECTIONS =
  '[]|[a|[a b]|[a "x" ]|[a"x"]|[a "x]|[é]|[a_b]|[a ]|[ a]|[a "x"|[ ]|[core] bare = maybe|[core] worktree'.split("|");
const KEYS = "k K key-1 URL x9".split(" ");
const BAD_KEYS = "1k -k é k_1 = k.j".split(" ");
const VALUES = [
  ...'|v|""|"a b"|a "  b  " c|  lead and trail \t |a\tb|a#b|a ; b|"a # b" # c|a\\tb\\n\\\\\\"\\b|a = b|é|a\\'.split(
    "|",
  ),
  "a \\\n  b",
  "a  \\\n# not a comment",
  "\\\n\\\n a",
  '"a\\\n b"',
  '"a"b"c" "',
  "a\rb",
];
const BAD_VALUES = ['"a', '"a\nb = "', "a\\q", "a\\ b", 'a" # b'];

/** A config file's text; one of bad's lines in about one of rarity. */
function configText(next: (n: number) => number, rarity: number, includes: readonly string[]): string {
  const pick = (good: readonly string[], bad: readonly string[]): string => {
    const list = next(rarity) === 0 ? bad : good;
    return list[next(list.length)]!;
  };
  const space = (): string => ["", " ", "\t", "  "][next(4)]!;
  let text = next(5) === 0 ? "\u{feff}" : "";
  text += next(6) === 0 ? "outside = 1\n" : "";
  for (let left = 2 + next(10); left > 0; --left) {
    const kind = next(10);
    if (kind < 3) {
      text += space() + pick(SECTIONS, BAD_SECTIONS);
    } else if (kind === 3) {
      text += ["# a = b", "; [x", " \t", "\t# \\"][next(4)]!;
    } else if (kind === 4 && includes.length > 0) {
      const name = includes[next(includes.length)]!;
      text += ["[include]\n\tpath = ", '[Include] PATH="', '[includeIf "gitdir:**"]\npath = '][next(3)]!;
      text += text.endsWith('"') ? `${name}"` : name;
    } else {
      text += space() + pick(KEYS, BAD_KEYS) + space();
      text += next(5) === 0 ? pick([""], ["# c", "x", "\r"]) : `=${space()}${pick(VALUES, BAD_VALUES)}`;
    }
    text += next(12) === 0 && left === 1 ? "" : "\n";
  }
  return next(4) === 0 ? text.replaceAll("\n", "\r\n") : text;
}

describe("GitRepository.config", () => {
  it.skipIf(!asOurs)(
    "lists what git config --list does over generated files, where git fails all it printed first",
    () => {
      const seen = { lists: 0, refusals: 0 };
      const seeds = Array.from({ length: 24 }, (_, i) => i + 1);
      const dirs = cases.kept(() =>
        seeds.map((seed) => {
          const next = random(seed);
          const rarity = seed % 2 === 0 ? 1e9 : 40;
          return tree(configText(next, rarity, ["inc", "missing", "../home/shared"]), {
            ".git/inc": configText(next, rarity, ["../home/shared"]),
            "home/shared": configText(next, rarity, []),
            "home/.gitconfig": configText(next, rarity, ["shared", "~/shared"]),
            "xdg/git/config": configText(next, rarity, []),
          });
        }),
      );
      for (const [i, dir] of dirs.entries()) {
        const seed = seeds[i]!;
        for (const local of [false, true]) {
          // With local git reads the user's files too, only to fail on a broken one.
          const env = envOf(dir, local ? { GIT_CONFIG_GLOBAL: "/dev/null" } : {});
          const { failed, entries } = gitPrints(dir, env, local ? ["--local", "--includes"] : []);
          ++seen[failed ? "refusals" : "lists"];
          const answer = ask(dir, envOf(dir), local);
          const further = failed ? (answer ?? []).slice(entries.length) : [];
          expect(answer, `seed ${seed}, local ${local}`).toEqual([...entries, ...further]);
        }
      }
      expect(seen.lists).toBeGreaterThan(20);
      expect(seen.refusals).toBeGreaterThan(5);
    },
  );

  // One row a form: each starts a git, slow on Windows.
  it.each(
    Object.entries({
      ...(asOurs && { "whitespace inside": "[a]\nb = x \t y \t\n" }),
      empty: "",
      "only a BOM": "\u{feff}",
      "no section": "foo = 1\n",
      "a comment at the end": "[a]\nb = 1 # \\",
      "a backslash at the end": "[a]\nb = x \\",
      "whitespace kept before a continuation": "[a]\nb = x \\\n\n",
      "a key alone at the end": "[a]\nb",
      "a key alone with CRLF": "[a]\r\nb \r\nc = 1\r\n",
      "duplicates and an empty value": "[a]\nb = 1\nb =\nb\nb = 1\n",
      "a section with no name": '[ "x"]\nb = 1\n',
      "both spellings of a subsection": '[A.Bc "De"]\nK = 1\n[A.Bc]\nK = 2\n',
    }),
  )("reads a form as git does: %s", (_name, text) => {
    const dir = cases.kept(() => tree(text));
    const expected = gitSays(dir);

    expect(expected).not.toBeNull();
    expect(ask(dir)).toEqual(expected);
  });

  it.each([
    ...BAD_SECTIONS,
    ...BAD_KEYS.map((key) => `[a]\n${key} = 1`),
    ...BAD_VALUES.map((value) => `[a]\nb = ${value}`),
    "[a]\nb # c",
    "[a]\nb c",
    "[a]\nb\r= 1",
    "[a]\nb\r\r",
    "\u{ef}\u{bb}[a]",
  ])("lists what git reads of the file that ends it: %j", (text) => {
    const dir = cases.kept(() => tree(`${text}\n[c]\nd = 1\n`));

    expect(gitSays(dir)).toBeNull();
    expect(ask(dir)).toEqual(inFile(dir));
    // core's are values git refuses to open the repository by, in a file that parses
    expect(ask(dir)).toHaveLength(text.startsWith("[core] ") ? 2 : 0);
  });

  /** What stands beside the broken file, each file's entries telling it. */
  const beside: Readonly<Record<string, string>> = {
    "sys/config": "[system]\nk = 1\n",
    "xdg/git/config": "[xdg]\nk = 1\n",
    "home/.gitconfig": "[user]\nk = 1\n[include]\npath = inc\n[user]\nl = 1\n",
    "home/inc": "[included]\nk = 1\n",
    "home/late": "[late]\nk = 1\n",
    ".git/config": "[core]\nrepositoryformatversion = 0\n[extensions]\nworktreeConfig\n[own]\nk = 1\n",
    ".git/config.worktree": "[worktree]\nk = 1\n",
  };
  /** Of every file, the system's too. */
  const withSystem = (dir: string): Env =>
    envOf(dir, { GIT_CONFIG_NOSYSTEM: undefined, GIT_CONFIG_SYSTEM: join(dir, "sys/config") });
  const rest = "after = 1\n[include]\npath = late\n[core]\nbare = true\n";

  it.each([
    ...Object.keys(beside)
      .filter((name) => name !== "home/late")
      .map((name) => [name, "[broken\n"] as const),
    ["home/.gitconfig", "<<<<<<< HEAD\n"],
    ["home/.gitconfig", "a b\n"],
    ["home/.gitconfig", 'a = "b\n'],
    [".git/config", "<<<<<<< HEAD\n"],
  ] as const)("gives each file up to a line that does not parse, and the files after it: %s, %j", (name, line) => {
    const { broken, sound } = cases.kept(() => {
      const made = (text: string): string => {
        const { ".git/config": config, ...files } = { ...beside, [name]: `${beside[name]}${text}` };
        return tree(config ?? null, files);
      };
      return { broken: made(line + rest), sound: made("") };
    });
    const whole = gitSays(sound, withSystem(sound));

    expect(whole).toHaveLength(10);
    expect(gitSays(broken, withSystem(broken))).toBeNull();
    expect(ask(broken, withSystem(broken))).toEqual(whole);
  });

  const user: GitConfigEntry[] = [["user.k", "1"]];
  const own: GitConfigEntry[] = [["own.k", "1"]];
  it.each<[reason: string, line: string, env: Env, entries: GitConfigEntry[]]>([
    ["a count that is none", "", { GIT_CONFIG_COUNT: "x" }, []],
    ["parameters it cannot parse", "", { GIT_CONFIG_PARAMETERS: "x" }, []],
    [
      "a relative include of the environment",
      "",
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "include.path", GIT_CONFIG_VALUE_0: "x" },
      [["include.path", "x"]],
    ],
    ["a ref storage it does not know", "", { GIT_REF_STORAGE_FORMAT: "x" }, []],
    ["the home of no user", "[include]\npath = ~no such user/x\n", {}, [["include.path", "~no such user/x"]]],
    ["core.bare", "[core]\nbare = maybe\n", {}, [["core.bare", "maybe"]]],
    ["core.worktree of no value", "[core]\nworktree\n", {}, [["core.worktree", null]]],
    [
      "core.worktree leading nowhere",
      "[core]\nrepositoryFormatVersion = 0\nworktree = gone\n",
      {},
      [
        ["core.repositoryformatversion", "0"],
        ["core.worktree", "gone"],
      ],
    ],
    ["an extension's value", "[extensions]\nrefStorage = x\n", {}, [["extensions.refstorage", "x"]]],
  ])(
    "lists what it could read where git fails, a file of the user's broken or not: %s",
    (_reason, line, env, entries) => {
      const made = (more: string): string =>
        tree(`[own]\nk = 1\n${line}`, { "home/.gitconfig": `[user]\nk = 1\n${more}` });
      const dirs = cases.kept(() => [made(""), made("[a\n")]);

      for (const dir of dirs) {
        const given = envOf(dir, env);
        expect([gitSays(dir, given), gitSays(dir, given, true)]).toEqual([null, null]);
        expect(ask(dir, given)).toEqual([...user, ...own, ...entries]);
        const local = line === "" ? own : [...own, ...entries]; // the environment's are not listed
        expect([true, "worktree" as const].map((of) => ask(dir, given, of))).toEqual([local, local]);
      }
    },
  );

  it("lists the repository's own for a file the environment includes that is broken, and a core.hooksPath git refuses", () => {
    const dir = cases.kept(() => tree("[own]\nk = 1\n[core]\nhooksPath\n", { bad: "[bad]\nk = 1\n[a\n" }));
    const path = join(dir, "bad");
    const env = envOf(dir, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "include.path", GIT_CONFIG_VALUE_0: path });
    const listed = [...own, ["core.hookspath", null]];

    expect([gitSays(dir), gitSays(dir, envOf(dir), true), gitSays(dir, env)]).toEqual([listed, null, null]);
    expect(ask(dir, env)).toEqual([...listed, ["include.path", path], ["bad.k", "1"]]);
    expect([true, "worktree" as const].map((local) => ask(dir, env, local))).toEqual([listed, listed]);
    expect(ask(dir, envOf(dir), true)).toEqual(listed);
  });

  it.each([
    ["a version it does not know", "[core]\nrepositoryFormatVersion = 99\n", ["core.repositoryformatversion", "99"]],
    ["an extension of version 1 without it", "[core]\nrepositoryFormatVersion = 0\n[extensions]\nnoop-v1 = 1\n", null],
  ])(
    "answers null where git lists none of the repository's own, and lists them where it fails: %s",
    (_name, line, last) => {
      const made = (more: string): string =>
        tree(`[own]\nk = 1\n${line}`, { "home/.gitconfig": `[user]\nk = 1\n${more}` });
      const { passed, broken } = cases.kept(() => ({ passed: made(""), broken: made("[a\n") }));
      const entries =
        last === null
          ? [
              ["core.repositoryformatversion", "0"],
              ["extensions.noop-v1", "1"],
            ]
          : [last];

      expect([gitSays(passed), gitSays(passed, envOf(passed), true), gitSays(broken)]).toEqual([user, null, null]);
      expect(ask(passed)).toBeNull();
      expect(ask(passed, envOf(passed), true)).toEqual([...own, ...entries]);
      expect(ask(broken)).toEqual([...user, ...own, ...entries]);
    },
  );

  it("answers isIgnored for the paths no reading of the user's broken file changes", () => {
    const paths = ["x.o", "x.tmp", "x.log", "x.bak", "x"];
    const made = (user: string, own = "", more: Record<string, string> = {}): string =>
      tree(own, {
        "home/.gitconfig": user,
        "home/logs": "*.log\n",
        "xdg/git/ignore": "*.bak\n",
        ".gitignore": "*.o\n",
        ".git/info/exclude": "*.tmp\n",
        ...more,
      });
    const names = "[core]\nexcludesFile = ~/logs\n";
    const { rows, sound } = cases.kept(() => ({
      sound: { plain: made(""), own: made("", names) },
      rows: {
        "naming no key it rests on": made("[alias\n"),
        "naming core.excludesFile": made(`${names}[alias\n`),
        "after its broken line": made(`[alias\n${names.toUpperCase()}`),
        "core.excludesFile set after it": made(`${names}[alias\n`, names),
        "naming core.ignoreCase": made("[core]\nignoreCase = false\n[alias\n"),
        "core.ignoreCase set after it": made("[core]\nignoreCase = true\n[alias\n", "[core]\nignoreCase = false\n"),
        "an include in it": made("[alias\n[include]\npath = none\n"),
        "an include of its own": made("[include]\npath = inc\n", "", { "home/inc": "[alias\n" }),
        "a condition on the URLs beside it": made(
          "[alias\n",
          '[includeIf "hasconfig:remote.*.url:x"]\npath = none\n[remote "o"]\nurl = x\n',
        ),
        "a NUL": made("[a]\nb = \0\n"),
        "nothing broken, core.excludesFile refused": made("", "[core]\nexcludesFile\n"),
        "the repository's own": made("", "[alias\n"),
      },
    }));
    const byGit = (dir: string): boolean[] => {
      const out = cases.askSync(dir, ["check-ignore", "--no-index", ...paths], envOf(dir)).out.toString();
      return paths.map((path) => out.split("\n").includes(path));
    };
    const ignored = (dir: string): (boolean | null)[] =>
      new GitRepository({ root: dir, env: envOf(dir) }).isIgnoredSync(paths.map((path) => join(dir, path)));
    const known = [true, true, false, true, false];
    const excluded = [true, true, true, false, false];
    const unruled = [true, true, null, null, null];
    const none = paths.map(() => null);

    expect([byGit(sound.plain), byGit(sound.own)]).toEqual([known, excluded]);
    expect(Object.fromEntries(Object.entries(rows).map(([name, dir]) => [name, ignored(dir)]))).toEqual({
      "naming no key it rests on": known,
      "naming core.excludesFile": unruled,
      "after its broken line": unruled,
      "core.excludesFile set after it": excluded,
      "naming core.ignoreCase": none,
      "core.ignoreCase set after it": known,
      "an include in it": none,
      "an include of its own": known,
      "a condition on the URLs beside it": none,
      "a NUL": none,
      "nothing broken, core.excludesFile refused": unruled,
      "the repository's own": none,
    });
  });

  it("gives the key as git config spells it, the value unquoted, and null for a key with no =", () => {
    const dir = cases.kept(() =>
      tree('[Alias "St.X"]\n\tShort\n\tLong = " a" ; b\n[Core]\n\tBare = false\n', {
        "home/.gitconfig": "[user]\n\tname = Ada\n",
      }),
    );

    expect(ask(dir)).toEqual([
      ["user.name", "Ada"],
      ["alias.St.X.short", null],
      ["alias.St.X.long", " a"],
      ["core.bare", "false"],
    ]);
  });

  it("reads each include where it stands: by a relative, absolute or home path, a missing one skipped", () => {
    const dir = cases.kept(() => {
      const dir = tree("", {
        "home/.gitconfig": "[a]\nx = 1\n[include]\npath = sub/inc\npath = ~/other\npath = missing/inc\n[a]\nx = 9\n",
        "home/sub/inc": "[a]\nx = 2\n[include]\npath = deeper\n",
        "home/sub/deeper": "[a]\nx = 3\n",
        "home/other": "[a]\nx = 4\n",
        abs: "[a]\nx = 5\n",
      });
      writeFileSync(join(dir, ".git/config"), `[include]\npath = ${join(dir, "abs").replaceAll("\\", "/")}\n`);
      return dir;
    });

    expect(ask(dir)?.map(([key, value]) => (key === "a.x" ? value : key))).toEqual(
      ["1", "path", "2", "path", "3", "path", "4", "path", "9", "path", "5"].map((x) =>
        x.replace("path", "include.path"),
      ),
    );
    expect(ask(dir)).toEqual(gitSays(dir));
    expect(ask(dir, envOf(dir), true)).toEqual(gitSays(dir, envOf(dir), true));
    expect(ask(dir, envOf(dir), true)).toHaveLength(2);
  });

  it("lists an include git fails on, and answers null for a file that includes itself", () => {
    const include = (path: string): string => `[include]\n${path}\n`;
    const git = cases.kept(() => ({
      "no value": tree(include("path")),
      empty: tree(include("path =")),
      "a folder": tree(include("path = objects")),
      "the home itself": tree(include("path = ~"), { "home/x": "" }),
      "a file git cannot parse": tree(include("path = inc"), { ".git/inc": "[a\n" }),
      itself: tree(include("path = config")),
    }));
    const nulls = (names: object): Record<string, null> =>
      Object.fromEntries(Object.keys(names).map((name) => [name, null]));
    expect(Object.fromEntries(Object.entries(git).map(([name, dir]) => [name, gitSays(dir)]))).toEqual(nulls(git));
    expect(Object.fromEntries(Object.entries(git).map(([name, dir]) => [name, ask(dir)]))).toEqual({
      "no value": [["include.path", null]],
      empty: [["include.path", ""]],
      "a folder": [["include.path", "objects"]],
      "the home itself": [["include.path", "~"]],
      "a file git cannot parse": [["include.path", "inc"]],
      itself: null,
    });

    const both = {
      "a user's home": tree(include("path = ~root/x")),
      "no user's home": tree(include("path = ~no such user/x")),
      "an unknown condition": tree('[includeIf "later:x"]\npath = x\n'),
      "a user's folder": tree('[includeIf "gitdir:~root/x/"]\npath = x\n'),
      "a branch nothing can be on": tree('[includeIf "onbranch:main"]\npath = x\n', {}, "ref: refs/heads/.invalid\n"),
    };
    for (const [name, dir] of Object.entries(isWindows ? {} : both)) {
      expect(ask(dir), name).toEqual(gitSays(dir) ?? inFile(dir)); // one who is not root may not look in root's home
    }
    expect(gitSays(both["no user's home"])).toBeNull();

    const homeless = tree(include("path = ~/x"));
    expect(ask(homeless, envOf(homeless, { HOME: undefined, USERPROFILE: undefined }))).toEqual(inFile(homeless));
    const cut = tree("[a]\nb = x\0y\n");
    expect([gitSays(cut), ask(cut)]).toEqual([[["a.b", "x"]], null]); // git's own list, or none
  });

  it("follows includes as deep as git's limit, and answers null past it", () => {
    const chain = (length: number): string =>
      tree(
        "[include]\npath = i1\n",
        Object.fromEntries(
          Array.from({ length }, (_, i) => [
            `.git/i${i + 1}`,
            `[a]\nb = ${i + 1}\n${i + 1 < length ? `[include]\npath = i${i + 2}\n` : ""}`,
          ]),
        ),
      );
    const deepest = chain(10);
    const past = chain(11);

    expect(gitSays(deepest)).not.toBeNull();
    expect(ask(deepest)).toEqual(gitSays(deepest));
    expect(gitSays(past)).toBeNull();
    expect(ask(past)).toBeNull();
  });

  it.skipIf(isWindows)("takes the conditions git takes, each entry listed whether or not it holds", () => {
    const branch = "ref: refs/heads/feat/Xy\n";
    const inner = "[hit]\nn = ";
    const conditions = [
      "gitdir:~/w/",
      "gitdir:~/W/",
      "gitdir/i:~/W/",
      "gitdir:./w/",
      "gitdir:w/.git",
      "gitdir:/w/",
      "gitdir:w",
      "gitdir:~/[v-x]/.git",
      "gitdir/i:~/[@-_]/.git",
      "gitdir:~/w**/",
      "onbranch:feat/",
      "onbranch:feat/*",
      "onbranch:Xy",
      "onbranch:**/Xy",
      "onbranch:feat/[W-Z]y",
      "onbranch:main",
      "gitdir:~/w/**/w/.git",
      "onbranch:feat/**/feat/Xy",
      "hasconfig:remote.*.url:https://h/**",
      "hasconfig:remote.*.url:https://h/*",
      "hasconfig:remote.*.url:git@h:**",
    ];
    const dir = cases.kept(() => {
      const dir = tree("", {
        "home/.gitconfig": conditions.map((c, i) => `[includeIf "${c}"]\npath = c${i}\n`).join(""),
        ...Object.fromEntries(conditions.map((_, i) => [`home/c${i}`, `${inner}${i}\n`])),
      });
      gitDir(join(dir, "home/w/.git"), '[remote.O]\nurl = https://h/a/b\n[remote "p"]\nurl = git@h:x/y\n', branch);
      symlinkSync(join(dir, "home"), join(dir, "link"));
      return dir;
    });
    const root = join(dir, "home/w");
    const hits = (entries: Entries): string[] =>
      entries!.filter(([key]) => key === "hit.n").map(([, value]) => conditions[Number(value)]!);

    for (const home of ["home", "link"]) {
      const env = envOf(dir, { HOME: join(dir, home) });
      const expected = gitSays(root, env);
      expect(hits(expected)).toEqual(expect.arrayContaining(["gitdir:~/w/", "onbranch:feat/"]));
      expect(hits(expected).length).toBeLessThan(conditions.length);
      expect(hits(ask(root, env))).toEqual(hits(expected));
      expect(ask(root, env)).toEqual(expected);
    }
  });

  it("lists what it could read for a remote's URL in a file a condition includes once a hasconfig condition asks for them", () => {
    const url = '[remote "p"]\nurl = y\n';
    const files = { ".git/plain": "[i]\nj = 1\n", ".git/url": url, ".git/through": "[include]\npath = url\n" };
    const when = (path: string): string => `[includeIf "gitdir:**"]\npath = ${path}\n`;
    const asks = '[includeIf "hasconfig:remote.*.url:x"]\npath = plain\n[remote "o"]\nurl = x\n';

    for (const path of ["url", "through"]) {
      const refused = tree(when(path) + asks, files);
      expect(gitSays(refused)).toBeNull();
      expect(ask(refused)).toEqual([
        ["includeif.gitdir:**.path", path],
        ...(path === "through" ? [["include.path", "url"]] : []),
        ["remote.p.url", "y"],
        ["includeif.hasconfig:remote.*.url:x.path", "plain"],
        ["i.j", "1"],
        ["remote.o.url", "x"],
      ]);
    }
    const taken = tree(when("url"), files);
    expect(ask(taken)).toContainEqual(["remote.p.url", "y"]);
    expect(ask(taken)).toEqual(gitSays(taken));
    const held = tree(when("plain") + asks, files);
    expect(ask(held)).toHaveLength(5); // plain's entry after each of the two conditions
    expect(ask(held)).toEqual(gitSays(held));
  });

  it("lists with local the repository's own beside a broken config.worktree or user's file", () => {
    const own = "[core]\nrepositoryformatversion = 0\n[extensions]\nworktreeConfig\n";
    const { broken, user } = cases.kept(() => {
      const broken = tree(own, { ".git/config.worktree": "[a\n" });
      const user = tree(own, { "home/.gitconfig": "[a\n" });
      return { broken, user };
    });

    expect(gitSays(broken, envOf(broken), true)).toBeNull();
    expect(gitSays(user, envOf(user, { GIT_CONFIG_GLOBAL: "/dev/null" }), true)).toHaveLength(2);
    for (const local of [true, "worktree"] as const) {
      for (const dir of [broken, user]) {
        expect(ask(dir, envOf(dir), local), String(local)).toEqual([
          ["core.repositoryformatversion", "0"],
          ["extensions.worktreeconfig", null],
        ]);
      }
    }
  });

  it.each([
    ["a file its hasconfig condition includes is broken, the URL its own", "", '[remote "o"]\nurl = x\n', "bad"],
    ["a file its hasconfig condition includes is broken, no URL matching", '[remote "o"]\nurl = y\n', "", "bad"],
    ["a file its hasconfig condition includes names a remote", "", "", "url"],
  ])(
    "lists with local what it could read where git fails on config.worktree as it reads the URLs: %s",
    (_name, own, more, path) => {
      const version = "[core]\nrepositoryformatversion = 0\n[extensions]\nworktreeConfig\n";
      const dir = cases.kept(() =>
        tree(version + own, {
          ".git/config.worktree": `${more}[includeIf "hasconfig:remote.*.url:x"]\npath = ${path}\n`,
          ".git/bad": "[a\n",
          ".git/url": '[remote "p"]\nurl = y\n',
        }),
      );

      expect(gitSays(dir, envOf(dir), true)).toBeNull();
      expect(ask(dir, envOf(dir), true)).toEqual(inFile(dir));
      expect(ask(dir, envOf(dir), "worktree")).toEqual([...inFile(dir), ...inFile(dir, ".git/config.worktree")]);
    },
  );

  it("passes over a remote's URL of no value that a hasconfig condition asks for", () => {
    const asks = '[includeIf "hasconfig:remote.*.url:x"]\npath = plain\n';
    const bare = '[remote "o"]\nurl\n';
    const plain = { ".git/plain": "[i]\nj = 1\n" };
    const version = "[core]\nrepositoryformatversion = 0\n[extensions]\nworktreeConfig\n";
    const dir = cases.kept(() => tree(version + asks, { ...plain, ".git/config.worktree": bare }));

    for (const [at, local] of [
      [tree(bare + asks, plain), false],
      [tree(bare + '[remote "o"]\nurl = x\n' + asks, plain), false],
      [dir, true],
      [dir, "worktree"],
    ] as const) {
      const entries = ask(at, envOf(at), local);
      expect(entries?.length, String(local)).toBeGreaterThan(1);
      if (gitIs(98) && local !== "worktree") {
        expect(entries).toEqual(gitSays(at, envOf(at), local)); // an older git crashes
      }
    }
  });

  it('adds the entries of config.worktree to the repository\'s own with local: "worktree"', () => {
    const own = "[core]\nrepositoryformatversion = 0\n[extensions]\nworktreeConfig\n";
    const asks = '[includeIf "hasconfig:remote.*.url:x"]\npath = inc\n';
    const files = {
      ".git/config.worktree": '[remote "o"]\nurl = x\n[include]\npath = beside\n',
      ".git/beside": "[b]\nn = 1\n",
      ".git/inc": "[i]\nj = 1\n",
      "home/.gitconfig": "[user]\nname = x\n",
    };
    const { taken, untaken, noFile } = cases.kept(() => {
      const taken = tree(own + asks, files);
      const untaken = tree(asks, files); // no format version: git takes no extension
      const noFile = tree(null, files);
      return { taken, untaken, noFile };
    });
    const alone = (dir: string): Env => envOf(dir, { GIT_CONFIG_GLOBAL: "/dev/null" });

    expect(ask(taken, envOf(taken), "worktree")).toEqual(gitSays(taken, alone(taken)));
    expect(ask(taken, envOf(taken), "worktree")?.map(([key]) => key)).toEqual([
      "core.repositoryformatversion",
      "extensions.worktreeconfig",
      "includeif.hasconfig:remote.*.url:x.path",
      "i.j",
      "remote.o.url",
      "include.path",
      "b.n",
    ]);
    expect(ask(taken, envOf(taken), true)).toEqual(gitSays(taken, envOf(taken), true));
    expect(ask(taken, envOf(taken), true)).toHaveLength(3);
    expect(ask(untaken, envOf(untaken), "worktree")).toEqual(gitSays(untaken, alone(untaken)));
    expect(ask(noFile, envOf(noFile), "worktree")).toEqual([]);
  });

  it("asks a hasconfig condition of the local file's own URLs only with local", () => {
    const dir = cases.kept(() =>
      tree('[includeIf "hasconfig:remote.*.url:x"]\npath = inc\n', {
        ".git/inc": "[i]\nj = 1\n",
        "home/.gitconfig": '[remote "o"]\nurl = x\n',
      }),
    );

    expect(ask(dir)).toContainEqual(["i.j", "1"]);
    expect(ask(dir)).toEqual(gitSays(dir));
    expect(ask(dir, envOf(dir), true)).toHaveLength(1);
    expect(ask(dir, envOf(dir), true)).toEqual(gitSays(dir, envOf(dir), true));
  });

  it("reads the main repository's config from a linked worktree and a submodule's own, config.worktree with the first", () => {
    const at = (path: string): string => path.replaceAll("\\", "/");
    const { unversioned, linked, sub } = cases.kept(() => {
      const dir = tree("[core]\nrepositoryformatversion = 0\n[extensions]\nworktreeConfig = true\n[m]\nn = main\n");
      const unversioned = tree("[extensions]\nworktreeConfig = true\n", { ".git/config.worktree": "[m]\nn = own\n" });
      const top = at(realpathSync(dir));
      const under = (pattern: string): string => `[includeIf "gitdir:${pattern}/"]\npath = hit\n`;
      const linked = join(dir, "linked");
      gitDir(join(dir, ".git/worktrees/w"), null);
      writeFileSync(join(dir, ".git/worktrees/w/commondir"), "../..\n");
      writeFileSync(join(dir, ".git/worktrees/w/config.worktree"), "[m]\nn = linked\n");
      mkdirSync(linked);
      writeFileSync(join(linked, ".git"), `gitdir: ${top}/.git/worktrees/w\n`);
      const sub = join(top, "sub");
      // Git knows a submodule by its folder under .git/modules, never by the one its .git file stands in.
      gitDir(join(dir, ".git/modules/sub"), under(`${top}/sub`) + under(`${top}/.git/modules`));
      writeFileSync(join(dir, ".git/modules/sub/hit"), "[hit]\nn = 1\n");
      mkdirSync(sub);
      writeFileSync(join(sub, ".git"), "gitdir: ../.git/modules/sub\n");
      return { unversioned, linked, sub };
    });

    const main: GitConfigEntry[] = [
      ["core.repositoryformatversion", "0"],
      ["extensions.worktreeconfig", "true"],
      ["m.n", "main"],
    ];
    expect(ask(linked)).toEqual([...main, ["m.n", "linked"]]);
    expect(ask(linked)).toEqual(gitSays(linked));
    expect(ask(linked, envOf(linked), true)).toEqual(main);
    expect(ask(linked, envOf(linked), true)).toEqual(gitSays(linked, envOf(linked), true));
    expect(ask(linked, envOf(linked), "worktree")).toEqual([...main, ["m.n", "linked"]]);
    expect(ask(sub)).toHaveLength(3); // two conditions, and the entry of the one that holds
    expect(ask(sub)).toEqual(gitSays(sub));
    expect(ask(unversioned)).toEqual([["extensions.worktreeconfig", "true"]]); // as git, which then reads no extension
    expect(ask(unversioned)).toEqual(gitSays(unversioned));
    // The main repository's work tree is not a linked one's.
    const away = cases.kept(() => {
      const away = tree("[core]\nrepositoryformatversion = 0\nworktree = gone\n", { "linked/x": "" });
      gitDir(join(away, ".git/worktrees/w"), null);
      writeFileSync(join(away, ".git/worktrees/w/commondir"), "../..\n");
      writeFileSync(join(away, "linked/.git"), `gitdir: ${at(away)}/.git/worktrees/w\n`);
      return away;
    });
    expect(ask(away)).toEqual(inFile(away));
    expect(ask(join(away, "linked"), envOf(away))).toHaveLength(2);
    expect(ask(join(away, "linked"), envOf(away))).toEqual(gitSays(join(away, "linked"), envOf(away)));
  });

  it.skipIf(!asOurs)(
    "answers null for a repository format or an extension it does not know, and lists one git fails on",
    () => {
      const format = (version: string, ...lines: string[]): string =>
        ["[core]", `repositoryformatversion = ${version}`, "[extensions]", ...lines, ""].join("\n");
      const opened = [
        format("0", "partialClone = origin", "noop", "preciousObjects = no"),
        format("1", "objectFormat = sha1", "refStorage = files", "worktreeConfig"),
        format("0", "later = 1"),
      ];
      const openedByLaterGit = [
        format("1", "relativeWorktrees = true", "noop-v1"), // git 2.48
        format("1", "submodulePathConfig = true"),
        format("1", "objectStorage = files"),
        format("1", "objectStorage = files://"), // git 2.98
      ];
      const refusedByVersion0 = [
        "relativeWorktrees = true",
        "noop-v1",
        "submodulePathConfig = true",
        "objectStorage = files",
      ];
      const left = [
        format("2"),
        format("x"),
        format("0", "objectFormat = sha1"),
        format("0", "refStorage = files"),
        format("0", "compatObjectFormat = sha256"),
        format("1", "objectFormat = files"),
        format("1", "objectStorage = other"),
        format("1", "later = 1"),
        format("0", "worktreeConfig = maybe"),
        "[core]\nbare = maybe\n",
      ];

      for (const text of opened) {
        const dir = tree(text);
        expect(gitSays(dir)?.length, text).toBeGreaterThan(1);
        expect(ask(dir), text).toEqual(gitSays(dir));
      }
      for (const text of openedByLaterGit) {
        const dir = tree(text);
        const entries = ask(dir);
        expect(entries?.length, text).toBeGreaterThan(1);
        expect([entries, []], text).toContainEqual(gitSays(dir)); // an older git reads no repository
      }
      for (const extension of refusedByVersion0) {
        expect(ask(tree(format("0", extension))), extension).toBeNull(); // a git not knowing it yet opens it
      }
      for (const text of left) {
        const dir = tree(text, { "home/.gitconfig": "[g]\nh = 1\n" });
        const said = gitSays(dir);
        expect(said ?? [["g.h", "1"]], text).toEqual([["g.h", "1"]]); // git fails, or reads no repository
        expect(ask(dir), text).toEqual(said === null ? [["g.h", "1"], ...inFile(dir)] : null);
      }
      const compat = tree(format("1", "compatObjectFormat = sha256"));
      expect(ask(compat)).toBeNull(); // which gits take it, only they can tell
      const named = tree(format("1", "objectStorage = files://objects"));
      expect(ask(named)).toEqual(inFile(named)); // git 2.98 takes the folder, one before it fails
      const included = tree("[include]\npath = inc\n", { ".git/inc": format("2", "later = 1") });
      expect(ask(included)).toHaveLength(3); // git reads the format from the repository's own file alone
      expect(ask(included)).toEqual(gitSays(included));
    },
  );

  it("reads the repository git finds, a bare one, from its own folder or above a .git that is none, else null", () => {
    const { dir, noConfig, hollow, named } = cases.kept(() => {
      const dir = tree("[a]\nb = 1\n", { "home/.gitconfig": "[g]\nh = 1\n", "src/x": "" });
      gitDir(join(dir, "bare.git"), "[bare]\nb = 1\n");
      const noConfig = tree(null, { "home/.gitconfig": "[g]\nh = 1\n" });
      const hollow = join(dir, "hollow");
      mkdirSync(join(hollow, ".git"), { recursive: true });
      const named = join(dir, "named");
      mkdirSync(named);
      writeFileSync(join(named, ".git"), "gitdir: ../nowhere\n");
      return { dir, noConfig, hollow, named };
    });
    const env = envOf(dir);

    expect(ask(join(dir, "src"), env)).toEqual(gitSays(dir, env));
    expect({
      "no repository": ask(dirname(cases.dir), env),
      "a bare repository": ask(join(dir, "bare.git/refs"), env),
      "the .git folder": ask(join(dir, ".git"), env),
      "an empty .git folder": ask(hollow, env),
      "a .git file naming nothing": ask(named, env),
    }).toEqual({
      "no repository": null,
      "a bare repository": gitSays(join(dir, "bare.git/refs"), env),
      "the .git folder": gitSays(join(dir, ".git"), env),
      "an empty .git folder": gitSays(hollow, env),
      "a .git file naming nothing": null,
    });
    expect(ask(join(dir, "bare.git/refs"), env)).toEqual([
      ["g.h", "1"],
      ["bare.b", "1"],
    ]);
    expect(ask(noConfig)).toEqual([["g.h", "1"]]);
    expect(gitSays(noConfig, envOf(noConfig), true)).toBeNull();
    expect(ask(noConfig, envOf(noConfig), true)).toEqual([]);
  });

  it("lists the entries of GIT_CONFIG_COUNT last, and none where git refuses one", () => {
    const dir = cases.kept(() => tree("[a]\nb = file\n"));
    const counted = (...entries: [key: string | undefined, value: string | undefined][]): Env =>
      envOf(dir, {
        GIT_CONFIG_COUNT: String(entries.length),
        ...Object.fromEntries(entries.map(([key], i) => [`GIT_CONFIG_KEY_${i}`, key])),
        ...Object.fromEntries(entries.map(([, value], i) => [`GIT_CONFIG_VALUE_${i}`, value])),
      });
    const taken = counted(["A.B", "env"], ["Branch.Ma.in.Remote", ""], ["a..k", " x "]);
    const refused: [key: string | undefined, value: string | undefined][] = [
      [undefined, "1"],
      ["a.b", undefined],
      ["a", "1"],
      ["a.1b", "1"],
      ["a.b\nc.d", "1"],
      ["é.b", "1"],
    ];

    expect(ask(dir, taken)).toEqual([
      ["a.b", "file"],
      ["a.b", "env"],
      ["branch.Ma.in.remote", ""],
      ["a..k", " x "],
    ]);
    expect(ask(dir, taken)).toEqual(gitSays(dir, taken));
    expect(ask(dir, taken, true)).toEqual([["a.b", "file"]]);
    expect(ask(dir, envOf(dir, { GIT_CONFIG_COUNT: "" }))).toEqual([["a.b", "file"]]);
    for (const entry of refused) {
      for (const local of [false, true]) {
        expect(gitSays(dir, counted(entry), local), String(entry)).toBeNull();
        expect(ask(dir, counted(entry), local), String(entry)).toEqual([["a.b", "file"]]);
      }
    }
    for (const entry of [
      ["include.path", "x"],
      ["includeIf.gitdir:/.path", "x"],
      ["includeIf.gitdir:none/.path", "x"],
      ["remote.o.url", "x"],
    ] as const) {
      expect(ask(dir, counted([...entry])), entry[0]).toEqual(
        gitSays(dir, counted([...entry])) ?? [
          ["a.b", "file"],
          [entry[0].replace("If", "if"), "x"],
        ],
      );
    }
    expect(ask(dir, envOf(dir, { GIT_CONFIG_PARAMETERS: "a.b=1" }))).toEqual([["a.b", "file"]]);
    expect(ask(dir, envOf(dir, { GIT_CONFIG: join(dir, "x") }))).toEqual([]);
  });

  it.skipIf(isWindows)("reads the system's file first, GIT_CONFIG_GLOBAL in place of the user's two", () => {
    const dir = cases.kept(() => {
      const dir = tree("[o]\nrder = local\n", {
        "sys/bin/git": "\u{7f}ELF", // a program, where a script may name another git
        "sys/etc/gitconfig": "[o]\nrder = system\n",
        "xdg/git/config": "[o]\nrder = xdg\n",
        "home/.gitconfig": "[o]\nrder = home\n",
        named: "[o]\nrder = named\n",
      });
      chmodSync(join(dir, "sys/bin/git"), 0o755);
      return dir;
    });
    const order = (more: Env): unknown => ask(dir, envOf(dir, more))?.map(([, value]) => value);
    const onPath = { GIT_CONFIG_NOSYSTEM: undefined, PATH: join(dir, "sys/bin") };

    expect(order(onPath)).toEqual(["system", "xdg", "home", "local"]);
    expect(order({})).toEqual(["xdg", "home", "local"]);
    expect(order({ ...onPath, GIT_CONFIG_SYSTEM: join(dir, "named") })).toEqual(["named", "xdg", "home", "local"]);
    expect(order({ GIT_CONFIG_GLOBAL: join(dir, "named") })).toEqual(["named", "local"]);
    expect(order({ GIT_CONFIG_GLOBAL: "/dev/null" })).toEqual(["local"]);
    expect(order({ GIT_CONFIG_GLOBAL: "" })).toEqual(["local"]);
    const etc = { GIT_CONFIG_NOSYSTEM: undefined, PATH: join(dir, "nowhere") };
    expect(order(etc)).toEqual(order({ ...etc, GIT_CONFIG_SYSTEM: "/etc/gitconfig" }));
    expect(ask(dir, envOf(dir, { GIT_CONFIG_NOSYSTEM: undefined, PATH: "" }), true)).toEqual([["o.rder", "local"]]);
  });

  it.runIf(isWindows)("answers null where Git for Windows' system file may add entries", () => {
    const dir = tree("[a]\nb = 1\n");
    const env = envOf(dir, { GIT_CONFIG_NOSYSTEM: undefined });

    expect(ask(dir, env)).toBeNull();
    expect(ask(dir, env, true)).toEqual([["a.b", "1"]]);
    expect(ask(dir)).toEqual([["a.b", "1"]]);
  });

  it.skipIf(isWindows || process.getuid?.() === 0)("skips only the user's own file when it may not be read", () => {
    const { user, local, included } = cases.kept(() => {
      const unreadable = (dir: string, name: string): string => {
        chmodSync(join(dir, name), 0);
        return dir;
      };
      const user = unreadable(tree("[a]\nb = 1\n", { "home/.gitconfig": "[g]\nh = 1\n" }), "home/.gitconfig");
      const local = unreadable(tree("[a]\nb = 1\n"), ".git/config");
      const included = unreadable(
        tree("", { "home/.gitconfig": "[include]\npath = inc\n", "home/inc": "" }),
        "home/inc",
      );
      return { user, local, included };
    });

    expect([user, local, included].map((dir) => gitSays(dir))).toEqual([[["a.b", "1"]], null, null]);
    expect([user, local, included].map((dir) => ask(dir))).toEqual([[["a.b", "1"]], [], [["include.path", "inc"]]]);
  });

  it("reads the repository git finds from the folder a symlinked root leads to, and answers null for no folder", () => {
    const { led, links } = cases.kept(() => {
      const outer = tree("[which]\nis = outer\n");
      const led = tree("[which]\nis = led\n", { "sub/file": "" });
      const links = [join(outer, "link"), join(cases.dir, "link")]; // in a repository, and in none
      links.forEach((link) => symlinkSync(join(led, "sub"), link, "junction"));
      return { led, links };
    });
    for (const link of links) {
      for (const local of [false, true]) {
        expect(ask(link, envOf(led), local)).toEqual([["which.is", "led"]]);
        expect(gitSays(link, envOf(led), local)).toEqual([["which.is", "led"]]);
      }
    }
    for (const none of ["gone", "sub/file"]) {
      expect(cases.askSync(led, ["-C", none, "config", "--list"], envOf(led)).code).toBe(128);
      expect(ask(join(led, none), envOf(led))).toBeNull();
    }
  });

  it("reads the repository above a folder whose .git holds no valid HEAD, as git", () => {
    const heads = ["", "garbage\n", "ref: foo\n", "0123\n"];
    const outer = cases.kept(() => {
      const outer = tree("[which]\nis = outer\n");
      heads.forEach((head, i) => gitDir(join(outer, `inner${i}/.git`), "[which]\nis = inner\n", head));
      return outer;
    });
    for (const [i, head] of heads.entries()) {
      const inner = join(outer, `inner${i}`);
      expect(gitSays(inner, envOf(outer)), head).toEqual([["which.is", "outer"]]);
      expect(ask(inner, envOf(outer)), head).toEqual([["which.is", "outer"]]);
    }
    const detached = tree("[which]\nis = detached\n", {}, `${"0123456789".repeat(4)}\n`);
    expect(ask(detached)).toEqual([["which.is", "detached"]]);
    expect(ask(detached)).toEqual(gitSays(detached));
  });

  it("lists what the files hold where git fails on core.worktree or core.bare as it opens the repository", () => {
    const version = "[core]\nrepositoryformatversion = 0\n";
    const own = `${version}[extensions]\nworktreeConfig = TRUE\n`;
    const worktree = (text: string): Record<string, string> => ({ ".git/config.worktree": text });
    const { failing, opened } = cases.kept(() => {
      const failing = {
        "no value": tree(`${version}worktree\n`),
        empty: tree(`${version}worktree =\n`),
        "a missing folder": tree(`${version}worktree = gone\n`),
        "a file": tree(`${version}worktree = HEAD\n`),
        "a missing absolute one": tree(`${version}worktree = /gone/gone/x\n`),
        "config.worktree, no boolean": tree(own, worktree("[core]\nbare = maybe\n")),
        "config.worktree, no value": tree(own, worktree("[core]\nworktree\n")),
        "config.worktree, a missing folder": tree(own, worktree("[core]\nworktree = gone\n")),
      };
      const opened = {
        "a folder": tree(`${version}worktree = ../\n`),
        "no version, so not read": tree("[core]\nworktree = gone\n"),
        "in an include": tree(`${version}[include]\npath = inc\n`, {
          ".git/inc": "[core]\nworktree = gone\nbare = maybe\n",
        }),
        "the user's": tree(version, { "home/.gitconfig": "[core]\nworktree\n" }),
        "config.worktree, another version": tree(own, worktree("[core]\nrepositoryformatversion = 9\n")),
        "config.worktree, a folder": tree(own, worktree("[core]\nworktree = ../\nbare = False\n")),
      };
      return { failing, opened };
    });
    for (const local of [false, true]) {
      for (const [name, dir] of Object.entries(failing)) {
        expect(gitSays(dir, envOf(dir), local), name).toBeNull();
        const beside = !local && name.startsWith("config.worktree") ? inFile(dir, ".git/config.worktree") : [];
        expect(ask(dir, envOf(dir), local), name).toEqual([...inFile(dir), ...beside]);
      }
      for (const [name, dir] of Object.entries(opened)) {
        expect(gitSays(dir, envOf(dir), local), name).not.toBeNull();
        expect(ask(dir, envOf(dir), local), name).toEqual(gitSays(dir, envOf(dir), local));
      }
    }
  });

  it("takes an onbranch condition of the branch HEAD resolves to, none by a ref git cannot read", () => {
    const config = '[includeIf "onbranch:main"]\npath = main\n[includeIf "onbranch:alias"]\npath = alias\n';
    const files = { ".git/main": "[on]\nmain = 1\n", ".git/alias": "[on]\nalias = 1\n" };
    const oid = `${"0123456789".repeat(4)}\n`;
    for (const head of ["ref:refs/heads/main\n", "ref: \t refs/heads/main \t\n", "ref: refs/heads/main"]) {
      const dir = tree(config, { ...files, ".git/refs/heads/main": oid }, head);
      expect(ask(dir), head).toContainEqual(["on.main", "1"]);
      expect(ask(dir), head).toEqual(gitSays(dir));
    }
    const aliased = tree(
      config,
      { ...files, ".git/refs/heads/alias": "ref: refs/heads/main\n", ".git/refs/heads/main": oid },
      "ref: refs/heads/alias\n",
    );
    expect(gitSays(aliased)).toContainEqual(["on.main", "1"]);
    expect(ask(aliased)).toEqual(gitSays(aliased));
    const broken = tree(config, { ...files, ".git/refs/heads/main": "garbage\n" });
    expect(gitSays(broken)).not.toContainEqual(["on.main", "1"]);
    expect(ask(broken)).toEqual(gitSays(broken));
  });

  it.skipIf(isWindows)("takes an onbranch condition of the branch a HEAD that is a symlink names", () => {
    const dir = cases.kept(() => {
      const dir = tree('[includeIf "onbranch:main"]\npath = main\n', {
        ".git/main": "[on]\nmain = 1\n",
        ".git/refs/heads/main": `${"0123456789".repeat(4)}\n`,
      });
      rmSync(join(dir, ".git/HEAD"));
      symlinkSync("refs/heads/main", join(dir, ".git/HEAD"));
      return dir;
    });

    expect(gitSays(dir)).toContainEqual(["on.main", "1"]);
    expect(ask(dir)).toEqual(gitSays(dir));
  });

  it.skipIf(isWindows)("matches a gitdir condition on the real path, and on the one PWD spells", () => {
    const { dir, link } = cases.kept(() => {
      const dir = realpathSync(tree("", { "src/file": "" }));
      const link = join(cases.dir, "top");
      symlinkSync(dir, link);
      writeFileSync(join(dir, ".git/config"), `[includeIf "gitdir:${link}/"]\npath = hit\n`);
      writeFileSync(join(dir, ".git/hit"), "[hit]\nn = 1\n");
      return { dir, link };
    });
    const env = envOf(dir);

    expect(ask(join(link, "src"), env)).toHaveLength(1);
    expect(ask(join(link, "src"), env)).toEqual(gitSays(join(link, "src"), env));
    expect(ask(dir, env)).toEqual(gitSays(dir, env));
    expect(gitSays(link, env)).toHaveLength(1);
    expect(ask(link, env)).toEqual(gitSays(link, env));
    const named = { ...env, PWD: link };
    expect(gitSays(link, named)).toHaveLength(2);
    for (const root of [link, dir, join(link, "src")]) {
      expect(ask(root, named), root).toEqual(gitSays(root, named));
      expect(ask(root, named, true), root).toEqual(gitSays(root, named, true));
    }

    const moved = cases.kept(() => {
      const moved = realpathSync(tree(""));
      const there = `${moved}.git`;
      renameSync(join(moved, ".git"), there);
      symlinkSync(there, join(moved, ".git"));
      writeFileSync(join(there, "config"), `[includeIf "gitdir:${moved}/"]\npath = hit\n`);
      writeFileSync(join(there, "hit"), "[hit]\nn = 1\n");
      mkdirSync(join(moved, "src"));
      return moved;
    });
    expect(gitSays(moved)).toHaveLength(2);
    expect(ask(moved)).toEqual(gitSays(moved));
    expect(gitSays(join(moved, "src"), envOf(moved))).toHaveLength(2);
    expect(ask(join(moved, "src"), envOf(moved))).toEqual(gitSays(join(moved, "src"), envOf(moved)));
  });

  it("answers null for a key or a value that is not UTF-8, which a string cannot hold", () => {
    const inLatin1 = (text: string): string =>
      cases.kept(() => {
        const dir = tree("");
        writeFileSync(join(dir, ".git/config"), Buffer.from(text, "latin1"));
        return dir;
      });
    for (const text of [
      "[a]\nb = Jos\u{e9}\n",
      '[a "\u{e9}"]\nb = 1\n',
      "[a]\nb = \u{ed}\u{a0}\u{80}\n",
      "[a]\nb = \u{c0}\u{80}\n",
    ]) {
      const dir = inLatin1(text);
      expect(gitSays(dir), text).toHaveLength(1);
      expect(ask(dir), text).toBeNull();
    }
    const comment = inLatin1("# Jos\u{e9}\n[a]\nb = 1\n");
    expect(ask(comment)).toEqual([["a.b", "1"]]);
    const valid = tree('[a "\u{e9}\u{20ac}"]\nb = \u{1f600}\u{fffd}\n');
    expect(ask(valid)).toEqual([["a.\u{e9}\u{20ac}.b", "\u{1f600}\u{fffd}"]]);
    expect(ask(valid)).toEqual(gitSays(valid));
  });

  it.skipIf(isWindows)("answers null where the git on PATH is a script, whose system file only it knows", () => {
    const dir = cases.kept(() => {
      const dir = tree("[a]\nb = 1\n", { "sys/bin/git": '#!/bin/sh\nexec git "$@"\n', system: "[s]\nt = 1\n" });
      chmodSync(join(dir, "sys/bin/git"), 0o755);
      return dir;
    });
    const more = { GIT_CONFIG_NOSYSTEM: undefined, PATH: join(dir, "sys/bin") };
    const env = envOf(dir, more);

    expect(ask(dir, env)).toBeNull();
    expect(ask(dir, env, true)).toEqual([["a.b", "1"]]);
    expect(ask(dir, { ...env, GIT_CONFIG_NOSYSTEM: "1" })).toEqual([["a.b", "1"]]);
    expect(ask(dir, { ...env, GIT_CONFIG_SYSTEM: join(dir, "system") })).toEqual([
      ["s.t", "1"],
      ["a.b", "1"],
    ]);
  });

  it.skipIf(isWindows)(
    "reads the system's file of the git a script runs in its place, and /etc's where PATH has none",
    () => {
      const script = (target: string) => `#!/bin/sh\n# runs ${target}\n\n  exec ${target} "$@"\n`;
      const dir = written("[a]\nb = 1\n", {
        "sys/bin/git": "\u{7f}ELF",
        "sys/etc/gitconfig": "[s]\nt = 1\n",
        "other/etc/gitconfig": "[s]\nt = 2\n",
        "none/file": "",
      });
      const at = (name: string) => ({ ...envOf(dir, { GIT_CONFIG_NOSYSTEM: undefined }), PATH: join(dir, name) });
      const put = (name: string, text: string) => {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text, { mode: 0o755 });
      };
      chmodSync(join(dir, "sys/bin/git"), 0o755);
      put("one/bin/git", script(join(dir, "sys/bin/git")));
      put("two/bin/git", script(`"${join(dir, "one/bin/git")}"`));
      put("itself/bin/git", script(join(dir, "itself/bin/git")));
      for (const name of ["sys/bin", "one/bin", "two/bin"]) {
        expect(ask(dir, at(name)), name).toEqual([
          ["s.t", "1"],
          ["a.b", "1"],
        ]);
      }
      const untold = [
        `#!/bin/sh\nexport GIT_CONFIG_SYSTEM=x\nexec ${join(dir, "sys/bin/git")} "$@"\n`,
        `#!/bin/sh\nexec ${join(dir, "sys/bin/git")} -c a.b=2 "$@"\n`,
        `#!/bin/sh\nexec $DIR/sys/bin/git "$@"\n`,
        `#!/usr/bin/perl\nexec ${join(dir, "sys/bin/git")} "$@"\n`,
        "#!/bin/sh\n",
        `#!/bin/sh\nexec ${join(dir, "sys/bin/git")} "$@"\r\n`, // git is given a carriage return too
        script(join(dir, "fifo")),
      ];
      execFileSync("mkfifo", ["-m", "755", join(dir, "fifo")]);
      for (const text of untold) {
        put("other/bin/git", text);
        expect(ask(dir, at("other/bin")), text).toBeNull();
      }
      expect(ask(dir, at("itself/bin"))).toBeNull();
      const none = ask(dir, at("none"));
      expect(none).toEqual(ask(dir, { ...at("none"), GIT_CONFIG_SYSTEM: "/etc/gitconfig" }));
      // With no such file here nothing shows which one is read, only that no other answers for it
      expect(none?.at(-1)).toEqual(["a.b", "1"]);

      const installed = process.env.PATH!.split(":").find((folder) => existsSync(join(folder, "git")))!;
      put("real/bin/git", script(join(installed, "git")));
      const real = { ...at("real/bin"), PATH: `${join(dir, "real/bin")}:${process.env.PATH}` };
      expect(ask(dir, real)).toEqual(gitSays(dir, real));
    },
  );

  it.skipIf(isWindows)(
    "reads the system's file of the git that exec finds, a relative or empty folder being from root",
    () => {
      const dir = cases.kept(() => {
        const dir = tree("[a]\nb = 1\n", { "sys/bin/git": "\u{7f}ELF", "sys/etc/gitconfig": "[s]\nt = 1\n" });
        chmodSync(join(dir, "sys/bin/git"), 0o755);
        return dir;
      });
      const at = (path: string | undefined) => envOf(dir, { GIT_CONFIG_NOSYSTEM: undefined, PATH: path });
      const sys = join(dir, "sys/bin");
      const read = [
        ["s.t", "1"],
        ["a.b", "1"],
      ];

      if (existsSync("/usr/bin/git") || existsSync("/bin/git")) {
        expect(ask(dir, at(undefined))).toEqual(gitSays(dir, at(undefined)));
      }
      const none = ask(dir, at("/none"));
      expect(none?.at(-1)).toEqual(["a.b", "1"]);
      for (const [path, entries, from = ""] of [
        [`${sys}:bin`, read],
        [`${sys}:`, read],
        [`/none:${sys}`, read],
        ["sys/bin", read],
        ["./sys/bin/:/none", read],
        ["bin", read, "sys"],
        ["../sys/bin", read, "sys"],
        ["", read, "sys/bin"],
        ["/none:", read, "sys/bin"],
        ["/none::/none", read, "sys/bin"],
        [`node_modules/.bin:${sys}`, read],
        [`:${sys}`, read],
        ["", none],
        ["bin", none],
        ["/none:./bin:/none", none],
      ] as const) {
        const root = join(dir, from);
        expect(ask(root, at(path)), `${path} from ${from}`).toEqual(entries);
        expect(ask(root, at(path), true), `${path} from ${from}`).toEqual([["a.b", "1"]]);
      }
      // A path from where that git is installed, asked by the same PATH from two folders of one repository
      const include = "%(prefix)/own.inc";
      const own = cases.next(dir, (dir) => {
        writeFileSync(join(dir, ".git/config"), `[include]\npath = ${include}\n`);
        writeFileSync(join(dir, "sys/own.inc"), "[p]\nq = 1\n");
      });
      const installed = [
        ["s.t", "1"],
        ["include.path", include],
        ["p.q", "1"],
      ];
      expect(["", "sys", ""].map((from) => ask(join(own, from), at("bin")))).toEqual([null, installed, null]);
      expect(ask(own, at(`sys/bin:${sys}`))).toEqual(installed);
      // A git found there is judged as any other
      const script = cases.next(dir, (dir) => {
        writeFileSync(join(dir, "git"), '#!/bin/sh\nexec git "$@"\n', { mode: 0o755 });
      });
      expect(ask(script, at(`:${sys}`))).toBeNull();
    },
  );

  it("answers null for an environment that leads to no repository, and lists the file under one git refuses, with local too", () => {
    const dir = cases.kept(() => tree("[a]\nb = 1\n"));
    const gone = join(dir, "gone/gone");
    for (const more of [
      { GIT_CONFIG_NOSYSTEM: "maybe" },
      { GIT_WORK_TREE: gone },
      { GIT_OBJECT_DIRECTORY: gone },
      { GIT_CONFIG_PARAMETERS: "x" },
    ]) {
      const leads = "GIT_CONFIG_PARAMETERS" in more || "GIT_CONFIG_NOSYSTEM" in more;
      for (const local of [false, true]) {
        const env = envOf(dir, more);
        expect(gitSays(dir, env, local) ?? [], JSON.stringify(more)).toEqual([]);
        // A system file may be listed too: git tells not whether it reads one
        expect(ask(dir, env, local), JSON.stringify(more)).toEqual(
          leads ? expect.arrayContaining([["a.b", "1"]]) : null,
        );
      }
    }
    for (const more of [{ GIT_CONFIG_PARAMETERS: "" }, { GIT_CONFIG_NOSYSTEM: "TRUE" }, { GIT_CONFIG_NOSYSTEM: "2" }]) {
      const env = envOf(dir, more);
      expect(ask(dir, env), JSON.stringify(more)).toEqual([["a.b", "1"]]);
      expect(gitSays(dir, env), JSON.stringify(more)).toEqual([["a.b", "1"]]);
    }
  });

  it.skipIf(isWindows)("takes a drive or a backslash for a relative path where git does", () => {
    const { include, conditional, dotted } = cases.kept(() => {
      const include = tree('[include]\npath = c:/x\npath = "\\\\y"\n', {
        ".git/c:/x": "[x]\nn = 1\n",
        ".git/\\y": "[y]\nn = 1\n[include]\npath = beside\n",
        ".git/beside": "[z]\nn = 1\n",
      });
      const conditional = join(include, "deep/a");
      gitDir(join(conditional, ".git"), '[includeIf "gitdir/i:\\\\a/"]\npath = hit\n');
      writeFileSync(join(conditional, ".git/hit"), "[hit]\nn = 1\n");
      const dotted = join(include, ".src/a");
      gitDir(join(dotted, ".git"), '[includeIf "gitdir:.\\\\src/"]\npath = hit\n');
      writeFileSync(join(dotted, ".git/hit"), "[hit]\nn = 1\n");
      return { include, conditional, dotted };
    });

    expect(ask(include)).toContainEqual(["x.n", "1"]);
    expect(ask(include)).toContainEqual(["z.n", "1"]);
    expect(ask(include)).toEqual(gitSays(include));
    expect(ask(conditional)).toContainEqual(["hit.n", "1"]);
    expect(ask(conditional)).toEqual(gitSays(conditional));
    expect(ask(dotted)).toContainEqual(["hit.n", "1"]); // a name with an escaped letter, no folder of the file's own
    expect(ask(dotted)).toEqual(gitSays(dotted));
  });

  it("asks for every remote's URL at each hasconfig condition, whatever its key", () => {
    const url = { ".git/url": '[remote "p"]\nurl = y\n' };
    const refused = cases.kept(() =>
      tree('[includeIf "gitdir:**"]\npath = url\n[includeIf "hasconfig:remote.*.url:x"]\nother = 1\n', url),
    );
    expect(gitSays(refused)).toBeNull();
    expect(ask(refused)).toEqual([
      ["includeif.gitdir:**.path", "url"],
      ["remote.p.url", "y"],
      ["includeif.hasconfig:remote.*.url:x.other", "1"],
    ]);
    for (const text of ['[remote "o"]\nurl\n', '[includeIf "hasconfig:remote.*.url:x"]\nother = 1\n']) {
      const dir = tree(text, url);
      expect(ask(dir), text).toHaveLength(1);
      expect(ask(dir), text).toEqual(gitSays(dir));
    }
  });

  it("lists a condition in a home that does not resolve", () => {
    const dir = cases.kept(() => tree('[includeIf "gitdir:~/x/"]\npath = x\n'));
    const env = envOf(dir, { HOME: join(dir, "no/no") });

    expect(gitSays(dir, env)).toBeNull();
    expect(ask(dir, env)).toEqual(inFile(dir));
  });

  it("lists under every spelling of a boolean, an extension with no format version, and an empty section", () => {
    const version = "[core]\nrepositoryformatversion = 0\n";
    for (const text of [
      `${version}bare = False\n`,
      `${version}bare = 2\n`,
      `${version}[extensions]\nworktreeConfig = TRUE\npreciousObjects = 10\n`,
      "[extensions]\nobjectFormat = sha1\nlater = 1\n",
    ]) {
      const dir = tree(text, { ".git/config.worktree": "[w]\nt = 1\n" });
      expect(gitSays(dir), text).not.toBeNull();
      expect(ask(dir), text).toEqual(gitSays(dir));
    }
    const dir = tree("");
    const counted = (key: string): Env =>
      envOf(dir, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: "1" });
    for (const key of [".A.B", "..b"]) {
      expect(ask(dir, counted(key)), key).toHaveLength(1);
      expect(ask(dir, counted(key)), key).toEqual(gitSays(dir, counted(key)));
    }
    expect(gitSays(dir, counted(".b"))).toBeNull();
    expect(ask(dir, counted(".b"))).toEqual(inFile(dir));
  });

  it.skipIf(isWindows)("takes a user's file that links to the null device for an empty one", () => {
    const dir = cases.kept(() => {
      const dir = tree("[a]\nb = 1\n", { "home/x": "" });
      symlinkSync("/dev/null", join(dir, "home/.gitconfig"));
      return dir;
    });

    expect(ask(dir)).toEqual([["a.b", "1"]]);
    expect(ask(dir)).toEqual(gitSays(dir));
  });

  it("resolves to what configSync() returns, read again at each call", async () => {
    const dir = written("[a]\nb = 1\n"); // the row changes it
    const options = {
      root: dir,
      env: envOf(dir, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "c.d", GIT_CONFIG_VALUE_0: "e" }),
    };

    expect(await new GitRepository(options).config()).toEqual([
      ["a.b", "1"],
      ["c.d", "e"],
    ]);
    writeFileSync(join(dir, ".git/config"), "[a]\nb = 2\n");
    expect(await new GitRepository(options).config()).toEqual(new GitRepository(options).configSync());
    expect(new GitRepository(options).configSync()).toEqual([
      ["a.b", "2"],
      ["c.d", "e"],
    ]);
    writeFileSync(join(dir, ".git/config"), "[a\n");
    expect(await new GitRepository(options).config()).toEqual([["c.d", "e"]]);
    expect(await new GitRepository({ ...options, env: { ...options.env, GIT_CONFIG: "x" } }).config()).toEqual([]);
  });
});
