import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { askGitSync } from "../_run-git";
import { tmpRoot } from "../_tmp-root";
import { WATCH_BACKENDS } from "./_backends";

const TMP_DIR = tmpRoot("git-ignore");
let seq = 0;

beforeEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

/** A fresh folder holding each `relative path: content` (a trailing `/` makes a folder). */
function tree(entries: Record<string, string>): string {
  const dir = join(TMP_DIR, `d${seq++}`);
  for (const [rel, text] of Object.entries(entries)) {
    if (rel.endsWith("/")) {
      mkdirSync(join(dir, rel), { recursive: true });
    } else {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
  }
  return dir;
}

/** The paths of `rels` under `dir` that `test` leaves out. */
function leftOut(dir: string, rels: readonly string[], test: (path: string) => boolean): string[] {
  return rels.filter((rel) => test(join(dir, rel)));
}

describe("Watcher.isIgnored", () => {
  it("tells which paths the watcher leaves out, before start, while watching and after close", async () => {
    const dir = tree({ ".git/": "", ".gitignore": "dist/\n*.log\n", "sub/.gitignore": "!keep.log\n" });
    const rels = ["dist/a.js", "a.log", "sub/keep.log", "sub/x.log", "src/a.js", ".git/x", "node_modules/m.js"];
    const batches: WatchBatch[] = [];
    const w = new Watcher({ paths: dir, ignoreRules: ["!a.log"], debounceMs: 0, onChange: (b) => batches.push(b) });
    const expected = ["dist/a.js", "sub/x.log", ".git/x"];
    try {
      expect(leftOut(dir, rels, (p) => w.isIgnored(p))).toEqual(expected);
      await w.start().flush();
      for (const rel of rels) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), "x");
      }
      await w.flush();
      expect(leftOut(dir, rels, (p) => w.isIgnored(p))).toEqual(expected);
      const delivered = new Set(
        batches.flatMap((b) => b.events.map((e) => relative(dir, e.path).replaceAll("\\", "/"))),
      );
      expect(rels.filter((rel) => !delivered.has(rel))).toEqual(expected);
    } finally {
      void w.close();
    }
    expect(leftOut(dir, rels, (p) => w.isIgnored(p))).toEqual(expected);
  });

  it("leaves out a root, a files member or a path outside every root only by an absolute ignore path, roots in any order", () => {
    const dir = tree({ ".git/": "", ".gitignore": "gen/\n*.log\n", "gen/root/": "", "out/": "" });
    const out = join(dir, "out");
    const trees = new Watcher({ paths: [join(dir, "gen", "root"), dir], ignore: [out] });
    const files = [join(dir, "a.log"), join(out, "b.txt")];
    const set = new Watcher({ files, paths: dir, ignore: [out], ignoreRules: ["*.log"] });
    const elsewhere = join(TMP_DIR, "elsewhere.log");

    expect([trees.isIgnored(join(dir, "gen", "root")), trees.isIgnored(join(dir, "gen", "root", "x.txt"))]).toEqual([
      false,
      false,
    ]);
    expect([trees.isIgnored(out), trees.isIgnored(elsewhere), trees.isIgnored(join(out, "..", "out", "z"))]).toEqual([
      true,
      false,
      true,
    ]);
    expect([set.isIgnored(join(dir, "a.log")), set.isIgnored(join(out, "b.txt")), set.isIgnored(elsewhere)]).toEqual([
      false,
      true,
      false,
    ]);
  });

  it("reads a path's kind from disk only when a folder-only rule decides, as given otherwise", () => {
    const dir = tree({ ".git/": "", ".gitignore": "out/\n*.tmp\n", "a/out/": "", "b/out": "f" });
    const w = new Watcher({ paths: dir });

    expect([w.isIgnored(join(dir, "a/out")), w.isIgnored(join(dir, "b/out")), w.isIgnored(join(dir, "c/out"))]).toEqual(
      [true, false, false],
    );
    expect([w.isIgnored(join(dir, "a/out"), false), w.isIgnored(join(dir, "b/out"), true)]).toEqual([false, true]);
    expect(w.isIgnored(join(dir, "missing.tmp"))).toBe(true);
  });

  it("judges a link to a folder by its target's kind only with followSymlinks", () => {
    const dir = tree({ ".git/": "", ".gitignore": "out/\n", "t/": "" });
    symlinkSync(join(dir, "t"), join(dir, "out"));

    expect(new Watcher({ paths: dir, followSymlinks: true }).isIgnored(join(dir, "out"))).toBe(true);
    expect(new Watcher({ paths: dir }).isIgnored(join(dir, "out"))).toBe(false);
  });

  it("judges paths under the roots setPaths() gives", () => {
    const dir = tree({ "a/": "", "b/": "" });
    const w = new Watcher({ paths: join(dir, "a"), gitignore: false, ignoreRules: ["*.log"] });
    const path = join(dir, "b", "x.log");

    expect(w.isIgnored(path)).toBe(false);
    w.setPaths(join(dir, "b"));
    expect(w.isIgnored(path)).toBe(true);
  });

  it("leaves out what lies deeper than depth below a root; a depth that is no level count limits nothing", () => {
    const dir = tree({ "a/b/": "" });
    const rels = ["x.txt", "a/x.txt", "a/b", "a/b/y.txt"];
    const ignoredAt = (depth: number | undefined) =>
      leftOut(dir, rels, (p) => new Watcher({ paths: dir, gitignore: false, depth }).isIgnored(p));

    expect([ignoredAt(0), ignoredAt(1), ignoredAt(1.7), ignoredAt(2)]).toEqual([
      ["a/x.txt", "a/b", "a/b/y.txt"],
      ["a/b/y.txt"],
      ["a/b/y.txt"],
      [],
    ]);
    expect([undefined, Number.NaN, -1, Number.POSITIVE_INFINITY, 40_000].map(ignoredAt)).toEqual([[], [], [], [], []]);
    expect(leftOut(dir, rels, (p) => new Watcher({ paths: dir, gitignore: false, depth: 0 }).isIgnored(p))).toEqual([
      "a/x.txt",
      "a/b",
      "a/b/y.txt",
    ]);
    const nested = new Watcher({ paths: [dir, join(dir, "a")], gitignore: false, depth: 0 });
    expect(leftOut(dir, rels, (p) => nested.isIgnored(p))).toEqual(["a/b/y.txt"]);
  });
});

describe("Watcher.isIgnored by git's rules, before start", () => {
  it("answers as a tree watcher on its root, the .gitignore files above the root and the defaults included", () => {
    const repo = tree({ ".git/": "", ".gitignore": "*.tmp\n/pkg/gen/\n", "pkg/": "" });
    const plain = realpathSync(mkdtempSync(join(tmpdir(), "ffh-gitignore-"))); // outside every work tree
    try {
      const rules = new Watcher({ paths: join(repo, "pkg"), ignore: ["dist"], ignoreRules: ["!keep.tmp"] });
      const rels = ["pkg/a.tmp", "pkg/keep.tmp", "pkg/gen/b.js", "pkg/dist/c.js", "pkg/c.txt", "pkg/.git/x", "a.tmp"];
      expect(leftOut(repo, rels, (p) => rules.isIgnored(p))).toEqual([
        "pkg/a.tmp",
        "pkg/gen/b.js",
        "pkg/dist/c.js",
        "pkg/.git/x",
      ]);

      const outside = new Watcher({ paths: plain });
      const off = new Watcher({ paths: repo, gitignore: false });
      expect([outside.isIgnored(join(plain, "node_modules", "m.js")), outside.isIgnored(join(plain, "a.tmp"))]).toEqual(
        [true, false],
      );
      expect([off.isIgnored(join(repo, "node_modules", "m.js")), off.isIgnored(join(repo, "a.tmp"))]).toEqual([
        true,
        false,
      ]);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("judges by the rules files it reads where git dies on another: an info/exclude that is a folder", () => {
    const dir = tree({ ".git/info/exclude/x": "*.txt\n", ".gitignore": "*.tmp\n", "sub/.gitignore": "*.bak\n" });
    const rules = new Watcher({ paths: dir });

    expect(leftOut(dir, ["a.tmp", "sub/b.bak", "sub/c.tmp", "c.txt"], (p) => rules.isIgnored(p))).toEqual([
      "a.tmp",
      "sub/b.bak",
      "sub/c.tmp",
    ]);
  });

  it("finds git's config by the env option, not process.env", () => {
    const dir = tree({ ".git/": "", ign: "*.tmp\n" });
    writeFileSync(join(dir, "cfg"), `[core]\n\texcludesFile = ${join(dir, "ign").replaceAll("\\", "/")}\n`);
    const rules = new Watcher({ paths: dir, env: { GIT_CONFIG_GLOBAL: join(dir, "cfg") } });

    expect(leftOut(dir, ["a.tmp", "b.txt"], (p) => rules.isIgnored(p))).toEqual(["a.tmp"]);
  });

  it("reads core.excludesFile behind :(optional), a missing one as unset", () => {
    const dir = tree({ ".git/": "", ign: "*.tmp\n", "xdg/git/ignore": "*.bak\n" });
    const ignored = (file: string): string[] => {
      writeFileSync(join(dir, "cfg"), `[core]\n\texcludesFile = :(optional)${file}\n`);
      const env = { GIT_CONFIG_GLOBAL: join(dir, "cfg"), XDG_CONFIG_HOME: join(dir, "xdg") };
      const rules = new Watcher({ paths: dir, env });
      return leftOut(dir, ["a.tmp", "a.bak"], (p) => rules.isIgnored(p));
    };

    expect([ignored("ign"), ignored("absent")]).toEqual([["a.tmp"], ["a.bak"]]);
  });

  it("follows include.path as git does: from the including file's folder or HOME, nested, in place of the line", () => {
    const dir = tree({ "repo/.git/": "", "home/": "", "home/sub/": "", tmp: "*.tmp\n", bak: "*.bak\n" });
    const repo = join(dir, "repo");
    const posix = (rel: string) => join(dir, rel).replaceAll("\\", "/");
    const home = join(dir, "home");
    const env = { HOME: home, GIT_CONFIG_GLOBAL: join(home, "cfg") };
    const verdict = (global: string, others: Record<string, string>) => {
      writeFileSync(join(home, "cfg"), global);
      for (const [rel, text] of Object.entries(others)) {
        writeFileSync(join(home, rel), text);
      }
      const rules = new Watcher({ paths: repo, env });
      return leftOut(repo, ["a.tmp", "a.bak", "a.txt"], (p) => rules.isIgnored(p));
    };

    expect({
      relative: verdict("[include]\n\tpath = inc\n", { inc: `[core]\n\texcludesFile = ${posix("tmp")}\n` }),
      home: verdict("[include]\n\tpath = ~/sub/inc\n", { "sub/inc": `[core]\n\texcludesFile = ${posix("bak")}\n` }),
      nested: verdict("[include]\n\tpath = sub/outer\n", {
        "sub/outer": "[include]\n\tpath = inner\n",
        "sub/inner": `[core]\n\texcludesFile = ${posix("tmp")}\n`,
      }),
      laterLineWins: verdict(`[include]\n\tpath = inc\n[core]\n\texcludesFile = ${posix("bak")}\n`, {
        inc: `[core]\n\texcludesFile = ${posix("tmp")}\n`,
      }),
      includedLaterWins: verdict(`[core]\n\texcludesFile = ${posix("bak")}\n[include]\n\tpath = inc\n`, {
        inc: `[core]\n\texcludesFile = ${posix("tmp")}\n`,
      }),
      missing: verdict(`[include]\n\tpath = absent\n[core]\n\texcludesFile = ${posix("bak")}\n`, {}),
      cycle: verdict(`[core]\n\texcludesFile = ${posix("bak")}\n[include]\n\tpath = cfg\n`, {}),
      cycles: verdict(`[core]\n\texcludesFile = ${posix("bak")}\n${"[include]\n\tpath = cfg\n".repeat(4)}`, {}),
    }).toEqual({
      relative: ["a.tmp"],
      home: ["a.bak"],
      nested: ["a.tmp"],
      laterLineWins: ["a.bak"],
      includedLaterWins: ["a.tmp"],
      missing: ["a.bak"],
      cycle: ["a.bak"],
      cycles: ["a.bak"],
    });
  }, 20_000); // each cycle followed anew at every depth is a million reads

  it("follows includeIf gitdir: and worktree: where the git directory or the work tree matches, as git does", () => {
    const dir = tree({ "work/repo/.git/": "", "other/repo/.git/": "", "home/repo/.git/": "", tmp: "*.tmp\n" });
    const home = join(dir, "home");
    const posix = (rel: string) => join(dir, rel).replaceAll("\\", "/");
    writeFileSync(join(home, "inc"), `[core]\n\texcludesFile = ${posix("tmp")}\n`);
    symlinkSync(join(dir, "work"), join(dir, "linked"));
    const verdict = (condition: string, root: string) => {
      writeFileSync(join(home, "cfg"), `[includeIf "${condition}"]\n\tpath = inc\n`);
      const env = { HOME: home, GIT_CONFIG_GLOBAL: join(home, "cfg") };
      const rules = new Watcher({ paths: join(dir, root), env });
      return rules.isIgnored(join(dir, root, "a.tmp"));
    };

    expect({
      absolute: [verdict(`gitdir:${posix("work")}/`, "work/repo"), verdict(`gitdir:${posix("work")}/`, "other/repo")],
      exactDir: verdict(`gitdir:${posix("work/repo/.git")}`, "work/repo"),
      home: [verdict("gitdir:~/repo/", "home/repo"), verdict("gitdir:~/../work/", "work/repo")],
      unanchored: [verdict("gitdir:work/repo/", "work/repo"), verdict("gitdir:work/repo/", "other/repo")],
      glob: verdict(`gitdir:${posix("*/repo")}/`, "other/repo"),
      fromConfigFolder: [verdict("gitdir:./repo/", "home/repo"), verdict("gitdir:./../work/", "work/repo")],
      caseFolded: [
        verdict(`gitdir/i:${posix("WORK")}/`, "work/repo"),
        verdict(`gitdir:${posix("WORK")}/`, "work/repo"),
      ],
      byLinkSpelling: verdict(`gitdir:${posix("linked")}/`, "linked/repo"),
      byRealPath: verdict(`gitdir:${posix("work")}/`, "linked/repo"),
      workTree: [
        verdict(`worktree:${posix("work")}/`, "work/repo"),
        verdict(`worktree:${posix("work")}/`, "other/repo"),
        verdict(`worktree/i:${posix("WORK/REPO")}`, "work/repo"),
        verdict(`worktree:${posix("work/repo")}`, "linked/repo"),
        verdict(`worktree:${posix("linked/repo")}`, "linked/repo"),
      ],
      otherCondition: verdict("nosuch:x", "work/repo"),
    }).toEqual({
      absolute: [true, false],
      exactDir: true,
      home: [true, false],
      unanchored: [true, false],
      glob: true,
      fromConfigFolder: [true, false],
      caseFolded: [true, false],
      byLinkSpelling: true,
      byRealPath: true,
      workTree: [true, false, true, true, false],
      otherCondition: false,
    });
  });

  it("follows includeIf onbranch: where HEAD's branch matches, as git does", () => {
    const dir = tree({ "repo/.git/": "", "home/": "", tmp: "*.tmp\n" });
    const home = join(dir, "home");
    writeFileSync(join(home, "inc"), `[core]\n\texcludesFile = ${join(dir, "tmp").replaceAll("\\", "/")}\n`);
    const verdict = (condition: string, head: string) => {
      writeFileSync(join(home, "cfg"), `[includeIf "onbranch:${condition}"]\n\tpath = inc\n`);
      writeFileSync(join(dir, "repo", ".git", "HEAD"), head);
      const rules = new Watcher({
        paths: join(dir, "repo"),
        env: { HOME: home, GIT_CONFIG_GLOBAL: join(home, "cfg") },
      });
      return rules.isIgnored(join(dir, "repo", "a.tmp"));
    };

    expect({
      branch: [verdict("main", "ref: refs/heads/main\n"), verdict("main", "ref: refs/heads/dev\n")],
      folder: [verdict("feature/", "ref: refs/heads/feature/x\n"), verdict("feature/", "ref: refs/heads/main\n")],
      starStopsAtSlash: [verdict("f*", "ref: refs/heads/feature/x\n"), verdict("f*", "ref: refs/heads/fix\n")],
      detached: verdict("main", "0123456789abcdef0123456789abcdef01234567\n"),
    }).toEqual({
      branch: [true, false],
      folder: [true, false],
      starStopsAtSlash: [false, true],
      detached: false,
    });
  });

  it("follows includeIf hasconfig:remote.*.url: where a remote's URL anywhere in the config matches, as git does", () => {
    const dir = tree({ "repo/.git/": "", "home/": "", tmp: "*.tmp\n" });
    const home = join(dir, "home");
    writeFileSync(join(home, "inc"), `[core]\n\texcludesFile = ${join(dir, "tmp").replaceAll("\\", "/")}\n`);
    const verdict = (pattern: string, local: string, global = "") => {
      writeFileSync(join(home, "cfg"), `${global}[includeIf "hasconfig:remote.*.url:${pattern}"]\n\tpath = inc\n`);
      writeFileSync(join(dir, "repo", ".git", "config"), local);
      const rules = new Watcher({
        paths: join(dir, "repo"),
        env: { HOME: home, GIT_CONFIG_GLOBAL: join(home, "cfg") },
      });
      return rules.isIgnored(join(dir, "repo", "a.tmp"));
    };
    const origin = '[remote "origin"]\n\turl = https://example.com/acme/tool.git\n';

    expect({
      inLaterRepoConfig: [
        verdict("https://example.com/acme/**", origin),
        verdict("https://example.com/other/**", origin),
      ],
      inGlobalBefore: verdict("https://example.com/acme/**", "", origin),
      starStopsAtSlash: [verdict("https://example.com/*", origin), verdict("https://example.com/acme/*", origin)],
      noRemote: verdict("**", ""),
    }).toEqual({
      inLaterRepoConfig: [true, false],
      inGlobalBefore: true,
      starStopsAtSlash: [false, true],
      noRemote: false,
    });
  });

  it("reads the system config GIT_CONFIG_SYSTEM names, below the global one, none under GIT_CONFIG_NOSYSTEM", () => {
    const dir = tree({ "repo/.git/": "", tmp: "*.tmp\n", bak: "*.bak\n" });
    const repo = join(dir, "repo");
    writeFileSync(join(dir, "system"), `[core]\n\texcludesFile = ${join(dir, "tmp").replaceAll("\\", "/")}\n`);
    writeFileSync(join(dir, "global"), `[core]\n\texcludesFile = ${join(dir, "bak").replaceAll("\\", "/")}\n`);
    const verdict = (env: Record<string, string>) =>
      leftOut(repo, ["a.tmp", "a.bak"], (p) => new Watcher({ paths: repo, env: { HOME: dir, ...env } }).isIgnored(p));

    expect({
      system: verdict({ GIT_CONFIG_SYSTEM: join(dir, "system") }),
      globalOver: verdict({ GIT_CONFIG_SYSTEM: join(dir, "system"), GIT_CONFIG_GLOBAL: join(dir, "global") }),
      noSystem: verdict({ GIT_CONFIG_SYSTEM: join(dir, "system"), GIT_CONFIG_NOSYSTEM: "1" }),
    }).toEqual({ system: ["a.tmp"], globalOver: ["a.bak"], noSystem: [] });
  });

  it("takes the config entries of the environment after the files', as git does, and none where git fails on them", () => {
    const dir = tree({
      "repo/.git/objects/": "",
      "repo/.git/refs/": "",
      "repo/.git/HEAD": "ref: refs/heads/main\n",
      "repo/.git/config": "[core]\n\texcludesFile = file.ign\n",
      "repo/.gitignore": "UP.txt\n",
      "repo/file.ign": "a.file\n",
      "repo/one.ign": "a.one\n",
      "repo/two.ign": "a.two\n",
      inc: "[core]\n\texcludesFile = two.ign\n",
      "xdg/": "",
    });
    const repo = join(dir, "repo");
    const inc = join(dir, "inc").replaceAll("\\", "/");
    const base = {
      // A test runner may hand its own entries on
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_CONFIG_"))),
      XDG_CONFIG_HOME: join(dir, "xdg"),
      GIT_CONFIG_GLOBAL: "",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const counted = (...entries: readonly (readonly [string, string])[]) => ({
      GIT_CONFIG_COUNT: String(entries.length),
      ...Object.fromEntries(
        entries.flatMap(([key, value], i) => [
          [`GIT_CONFIG_KEY_${i}`, key],
          [`GIT_CONFIG_VALUE_${i}`, value],
        ]),
      ),
    });
    const one = ["core.excludesFile", "one.ign"] as const;
    const two = "'core.excludesFile'='two.ign'";
    const rows: readonly (readonly [Record<string, string>, readonly string[], "refused"?])[] = [
      [{}, ["a.file"]],
      [counted(one), ["a.one"]],
      [{ GIT_CONFIG_PARAMETERS: two }, ["a.two"]],
      [{ ...counted(one), GIT_CONFIG_PARAMETERS: two }, ["a.two"]],
      [counted(["core.ignoreCase", "true"]), ["a.file", "up.txt"]],
      [counted(["include.path", inc]), ["a.two"]],
      [counted(["includeIf.onbranch:main.path", inc]), ["a.two"]],
      [counted(["includeIf.onbranch:other.path", inc]), ["a.file"]],
      [counted(one, ["nodot", "x"]), ["a.file"], "refused"],
      [{ GIT_CONFIG_PARAMETERS: `${two} unquoted` }, ["a.file"], "refused"],
      [{ ...counted(one), GIT_CONFIG_COUNT: "2" }, ["a.file"], "refused"],
      [counted(one, ["core.bare", "maybe"]), ["a.file"], "refused"],
      [{ ...counted(one), GIT_CONFIG_NOSYSTEM: "maybe" }, ["a.file"], "refused"],
      [counted(["include.path", "inc"], one), ["a.one"], "refused"], // git has no file to start from: that entry alone
    ];
    const rels = ["a.file", "a.one", "a.two", "up.txt"];
    const answers = rows.map(([entries]) => {
      const env = { ...base, ...entries };
      const said = askGitSync(repo, ["check-ignore", "--no-index", ...rels], { env });
      const rules = new Watcher({ paths: repo, env });
      return {
        git: said.code === 128 ? "refused" : said.out.toString().trim().split("\n"),
        own: leftOut(repo, rels, (p) => rules.isIgnored(p, false)),
      };
    });

    expect(answers).toEqual(rows.map(([, own, refused]) => ({ git: refused ?? own, own })));
  });

  it("matches a '*' never across a '/', and '**/' before a name or path in every folder, as gitignore(5) says", () => {
    const rules =
      "/*\n!/keep\n**/sub/x.txt\nbuild-*.zip\nab*ba\n**/AGENTS.md\nkeep/lib/*.js\nz\n*.b?k\n[xy].tmp\n\\!a\n*.min.*\n**/gen?/out.txt\n**/cache/*.tmp\n??\n";
    const dir = tree({ ".git/": "", ".gitignore": rules, "keep/.gitignore": "**/lib2/y.txt\n**/keep/deep.txt\n" });
    const matched = [
      "top.txt",
      "keep/sub/x.txt",
      "keep/a/sub/x.txt",
      "keep/build-1.zip",
      "keep/build-.zip",
      "keep/abba",
      "keep/AGENTS.md",
      "keep/a/b/AGENTS.md",
      "keep/lib/a.js",
      "keep/z",
      "keep/x.bak",
      "keep/x.tmp",
      "keep/!a",
      "keep/ab",
      "keep/a.min.js",
      "keep/gen1/out.txt",
      "keep/a/cache/c.tmp",
      "keep/lib2/y.txt", // keep/.gitignore's rules match from keep/
      "keep/keep/deep.txt",
    ];
    const kept = [
      "keep/agents.md", // these three matched only under core.ignoreCase
      "keep/BUILD-1.ZIP",
      "keep/a/SUB/X.TXT",
      "keep/a.txt",
      "keep/xsub/x.txt",
      "keep/xbuild-1.zip",
      "keep/build-1.zip.old",
      "keep/aba",
      "keep/AGENTS.md.txt",
      "keep/AGENTS",
      "keep/MY_AGENTS.md",
      "keep/xgents.md",
      "keep/lib/b/c.js",
      "keep/y",
      "keep/x.bk",
      "keep/z.tmp",
      "keep/amin.js",
      "keep/gen/out.txt",
      "keep/cache/b/c.tmp",
      "keep/deep.txt",
    ];
    const rels = [...matched, ...kept];

    expect(leftOut(dir, rels, (p) => new Watcher({ paths: dir }).isIgnored(p, false))).toEqual(matched);
    writeFileSync(join(dir, ".git", "config"), "[core]\n\tignorecase = true\n");
    expect(leftOut(dir, rels, (p) => new Watcher({ paths: dir }).isIgnored(p, false))).toEqual([
      ...matched,
      "keep/agents.md",
      "keep/BUILD-1.ZIP",
      "keep/a/SUB/X.TXT",
    ]);
  });

  it("matches the names around a '**' each with a part of the path of its own, as git does", () => {
    const dir = tree({
      ".git/objects/": "",
      ".git/refs/": "",
      ".git/HEAD": "ref: refs/heads/main\n",
      ".gitignore": "a/c/**/c/d\n",
    });
    const rels = ["a/c/d", "a/c/c/d", "a/c/x/c/d"];
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" };
    const said = askGitSync(dir, ["check-ignore", "--no-index", ...rels], { env });
    const ignored = said.out.toString().trim().split("\n");

    expect(ignored).toEqual(["a/c/c/d", "a/c/x/c/d"]);
    expect(leftOut(dir, rels, (p) => new Watcher({ paths: dir }).isIgnored(p, false))).toEqual(ignored);
  });

  it("takes extensions.worktreeConfig only under a core.repositoryformatversion, as git", () => {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" };
    const ignored = ["", "[core]\nrepositoryformatversion = 0\n"].map((version) => {
      const dir = tree({
        ".git/objects/": "",
        ".git/refs/": "",
        ".git/HEAD": "ref: refs/heads/main\n",
        ".git/config": `[extensions]\nworktreeConfig = true\n${version}`,
        ".git/config.worktree": "[core]\nexcludesFile = w.ign\n",
        "w.ign": "*.tmp\n",
      });
      const said = askGitSync(dir, ["check-ignore", "a.tmp", "b.txt"], { env });
      const own = leftOut(dir, ["a.tmp", "b.txt"], (p) => new Watcher({ paths: dir, env }).isIgnored(p, false));
      return { git: said.out.toString().trim(), own };
    });

    expect(ignored).toEqual([
      { git: "", own: [] },
      { git: "a.tmp", own: ["a.tmp"] },
    ]);
  });

  it("reads brackets as git does: a reversed range is its first character, a '/' no member, an unclosed one never matches", () => {
    const dir = tree({ ".git/": "", ".gitignore": "x[c-a]\nt/y[a/b]\nz[\n" });
    const query = new Watcher({ paths: dir });

    const rels = ["xa", "xb", "xc", "t/ya", "t/yc", "z[", "z[q"];
    expect(leftOut(dir, rels, (p) => query.isIgnored(p, false))).toEqual(["xc", "t/ya"]);
  });

  // A name cannot end in `\` on Windows.
  it.skipIf(process.platform === "win32")(
    "matches nothing by a rule ending in an escape before its '/', as git",
    () => {
      const dir = tree({ ".git/": "", ".gitignore": "a\\/\nd/\n" });
      const query = new Watcher({ paths: dir });

      expect([query.isIgnored(join(dir, "a\\"), true), query.isIgnored(join(dir, "d"), true)]).toEqual([false, true]);
    },
  );

  it("takes no work tree past GIT_CEILING_DIRECTORIES, nor one another user owns unless safe.directory names it, as git", () => {
    const dir = tree({ ".gitignore": "*.log\n", "in/a.log": "" });
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" };
    askGitSync(dir, ["init", "-q"], { env });
    const root = join(dir, "in");
    const other = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
    const safe = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };
    const cells = [{}, { GIT_CEILING_DIRECTORIES: dir }, other, { ...other, ...safe }].map((cell) => {
      const cellEnv = { ...env, ...cell };
      const said = askGitSync(root, ["check-ignore", "--no-index", "a.log"], { env: cellEnv });
      return {
        git: said.code === 128 ? "refused" : said.out.toString().trim(),
        own: new Watcher({ paths: root, env: cellEnv }).isIgnored(join(root, "a.log"), false),
      };
    });

    expect(cells).toEqual([
      { git: "a.log", own: true },
      { git: "refused", own: false },
      { git: "refused", own: false },
      { git: "a.log", own: true },
    ]);
  });

  /** A started watcher on `paths` and its events since the last read, each "<type> <path from dir>", sorted. */
  async function watching(dir: string, options: WatchOptions) {
    const batches: WatchBatch[] = [];
    const w = new Watcher({ debounceMs: 0, ...options, onChange: (b) => batches.push(b) });
    await w.start().flush();
    const events = async (): Promise<string[]> => {
      await w.flush();
      return batches
        .splice(0)
        .flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/")}`))
        .sort();
    };
    return { w, events };
  }

  it.each(WATCH_BACKENDS)(
    "follows a ceiling that is a link moved since, on a running watcher, as git: what it now ignores deleted, the rest updated (%s)",
    async (backend) => {
      const dir = tree({ ".gitignore": "*.log\n", "a/b/x.log": "", "a/b/y.txt": "", "elsewhere/": "" });
      const link = join(TMP_DIR, `l${seq++}`);
      symlinkSync(join(dir, "a"), link);
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: link };
      askGitSync(dir, ["init", "-q"], { env });
      const root = join(dir, "a/b");
      const { w, events } = await watching(dir, { paths: root, backend, env });
      const asked = () => [
        askGitSync(root, ["check-ignore", "x.log"], { env }).code,
        w.isIgnored(join(root, "x.log"), false),
      ];
      try {
        const before = asked();
        await events();
        rmSync(link);
        symlinkSync(join(dir, "elsewhere"), link);

        expect([before, await events(), asked()]).toEqual([
          [128, false],
          ["delete a/b/x.log", "update a/b/y.txt"],
          [0, true],
        ]);
      } finally {
        await w.close();
      }
    },
  );

  it.each(WATCH_BACKENDS)(
    "follows a safe.directory added to the global config on a running watcher, as git: what it now ignores deleted, the rest updated (%s)",
    async (backend) => {
      const dir = tree({ ".gitignore": "*.log\n", "a.log": "", "a.txt": "" });
      const global = join(TMP_DIR, `g${seq++}`);
      writeFileSync(global, "");
      const env = {
        ...process.env,
        GIT_CONFIG_GLOBAL: global,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
      };
      askGitSync(dir, ["init", "-q"], { env });
      const { w, events } = await watching(dir, { paths: dir, backend, env });
      const asked = () => [
        askGitSync(dir, ["check-ignore", "a.log"], { env }).code,
        w.isIgnored(join(dir, "a.log"), false),
      ];
      try {
        const before = asked();
        await events();
        writeFileSync(global, "[safe]\n\tdirectory = *\n");

        expect([before, await events(), asked()]).toEqual([
          [128, false],
          ["delete a.log", "update .gitignore", "update a.txt"],
          [0, true],
        ]);
      } finally {
        await w.close();
      }
    },
  );

  it.each(WATCH_BACKENDS)(
    "judges a nested root's walk by the work tree git finds from it, as its events and isIgnored do (%s)",
    async (backend) => {
      const dir = tree({ ".gitignore": "*.log\n", "a/b/x.log": "" });
      const env = {
        ...process.env,
        GIT_CONFIG_GLOBAL: "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CEILING_DIRECTORIES: join(dir, "a"),
      };
      askGitSync(dir, ["init", "-q"], { env });
      const { w, events } = await watching(dir, { paths: [dir, join(dir, "a/b")], backend, env });
      try {
        await events();
        writeFileSync(join(dir, "a/b/x.log"), "x");
        writeFileSync(join(dir, "a/b/y.log"), "");

        expect([
          askGitSync(join(dir, "a/b"), ["check-ignore", "x.log"], { env }).code,
          w.isIgnored(join(dir, "a/b/x.log"), false),
          await events(),
        ]).toEqual([128, false, ["create a/b/y.log", "update a/b/x.log"]]);
      } finally {
        await w.close();
      }
    },
  );

  it.each(WATCH_BACKENDS)(
    "reports nothing when the work tree of a root no longer watched moves, setPaths to a root below it (%s)",
    async (backend) => {
      const dir = tree({ ".gitignore": "*.log\n", "b/x.txt": "" });
      const global = join(TMP_DIR, `g${seq++}`);
      writeFileSync(global, "[safe]\n\tdirectory = .\n");
      const env = {
        ...process.env,
        GIT_CONFIG_GLOBAL: global,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
      };
      askGitSync(dir, ["init", "-q"], { env });
      const inner = join(dir, "b");
      const { w, events } = await watching(dir, { paths: dir, backend, env });
      try {
        await w.setPaths(inner);
        await events();
        const before = [
          askGitSync(dir, ["status", "-s"], { env }).code,
          askGitSync(inner, ["status", "-s"], { env }).code,
        ];
        writeFileSync(global, "");
        const after = [
          askGitSync(dir, ["status", "-s"], { env }).code,
          askGitSync(inner, ["status", "-s"], { env }).code,
        ];

        expect([before, after, await events()]).toEqual([[0, 128], [128, 128], []]);
      } finally {
        await w.close();
      }
    },
  );

  it.each(WATCH_BACKENDS)(
    "judges a root by the repository git init makes there on a running watcher, with waitForGit (%s)",
    async (backend) => {
      const dir = tree({ ".gitignore": "*.log\n", "r/.gitignore": "*.tmp\n" });
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" };
      askGitSync(dir, ["init", "-q"], { env });
      const root = join(dir, "r");
      const { w, events } = await watching(dir, { paths: root, backend, env, waitForGit: true });
      try {
        await events();
        askGitSync(root, ["init", "-q"], { env });
        await events();
        writeFileSync(join(root, "x.log"), "");
        writeFileSync(join(root, "y.tmp"), "");

        expect([
          askGitSync(root, ["check-ignore", "x.log"], { env }).code,
          askGitSync(root, ["check-ignore", "y.tmp"], { env }).code,
          await events(),
        ]).toEqual([1, 0, ["create r/x.log"]]);
      } finally {
        await w.close();
      }
    },
  );

  it.each(WATCH_BACKENDS)(
    "judges the entries of a folder moved into a repository nested below the root by its rules (%s)",
    async (backend) => {
      const dir = tree({ "n/.gitignore": "*.log\n", "staged/x.log": "", "staged/y.txt": "" });
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" };
      askGitSync(dir, ["init", "-q"], { env });
      askGitSync(join(dir, "n"), ["init", "-q"], { env });
      const { w, events } = await watching(dir, { paths: dir, backend, env, ignore: ["staged"] });
      try {
        await events();
        renameSync(join(dir, "staged"), join(dir, "n/sub"));

        expect([askGitSync(join(dir, "n"), ["check-ignore", "sub/x.log"], { env }).code, await events()]).toEqual([
          0,
          ["create n/sub/y.txt"],
        ]);
      } finally {
        await w.close();
      }
    },
  );

  it("judges two roots in one work tree by what git started in each finds: safe.directory = . names the outer alone", async () => {
    const dir = tree({ ".gitignore": "*.log\n", "x.log": "", "in/x.log": "" });
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: ".",
    };
    askGitSync(dir, ["init", "-q"], { env });
    const inner = join(dir, "in");
    const w = new Watcher({ paths: [dir, inner], env, debounceMs: 0 });
    const asked = () => [
      [askGitSync(dir, ["check-ignore", "x.log"], { env }).code, w.isIgnored(join(dir, "x.log"), false)],
      [askGitSync(inner, ["check-ignore", "x.log"], { env }).code, w.isIgnored(join(inner, "x.log"), false)],
    ];
    try {
      await w.start().flush();
      const first = asked();
      await w.flush();

      expect([first, asked()]).toEqual([
        [
          [0, true],
          [128, false],
        ],
        [
          [0, true],
          [128, false],
        ],
      ]);
    } finally {
      await w.close();
    }
  });

  it("resolves a relative root and path against the working directory", () => {
    const dir = tree({ ".git/": "", ".gitignore": "*.log\n" });
    const rules = new Watcher({ paths: relative(process.cwd(), dir) });

    expect(rules.isIgnored(relative(process.cwd(), join(dir, "a.log")))).toBe(true);
    expect(rules.isIgnored(relative(process.cwd(), join(dir, "a.txt")))).toBe(false);
  });
});

// Discovery bounds (a ceiling, a volume's edge) stop git only on its way up from the root. A mount: a disk image on
// macOS, a tmpfs on Linux as root (the container given FFH_TEST_AT_ROOT=1, run --privileged).
const MOUNTS =
  process.platform === "darwin" ||
  (process.platform === "linux" && process.env["FFH_TEST_AT_ROOT"] === "1" && process.getuid?.() === 0);

describe("a discovery bound below a watched root", () => {
  const IMAGES = tmpRoot("git-ignore-volume");
  const IMAGE = join(IMAGES, "v.dmg");

  beforeAll(() => {
    if (MOUNTS && process.platform === "darwin") {
      rmSync(IMAGES, { recursive: true, force: true });
      mkdirSync(IMAGES, { recursive: true });
      execFileSync("hdiutil", ["create", "-quiet", "-size", "2m", "-fs", "HFS+", "-volname", "ffh", IMAGE]);
    }
  });

  afterAll(() => {
    rmSync(IMAGES, { recursive: true, force: true });
  });

  /** An empty volume mounted on the folder `at`; the unmount it returns. */
  function mount(at: string): () => void {
    const darwin = process.platform === "darwin";
    if (darwin) {
      execFileSync("hdiutil", ["attach", "-quiet", "-nobrowse", "-noverify", "-noautoopen", "-mountpoint", at, IMAGE]);
    } else {
      execFileSync("mount", ["-t", "tmpfs", "tmpfs", at]);
    }
    const unmount = () => {
      execFileSync(darwin ? "hdiutil" : "umount", darwin ? ["detach", "-quiet", "-force", at] : [at]);
    };
    try {
      for (const name of readdirSync(at)) {
        rmSync(join(at, name), { recursive: true, force: true }); // the image's files from the row before
      }
    } catch (error) {
      unmount();
      throw error;
    }
    return unmount;
  }

  const BOUNDS = MOUNTS ? (["ceiling", "volume"] as const) : (["ceiling"] as const);

  it.each(BOUNDS.flatMap((bound) => WATCH_BACKENDS.map((backend) => [bound, backend] as const)))(
    "judges the files below a %s inside the work tree by the root's rules, as git started at the root (%s)",
    async (bound, backend) => {
      const dir = tree({ ".gitignore": "*.log\n", "sub/": "" });
      const sub = join(dir, "sub");
      const env = {
        ...process.env,
        GIT_CONFIG_GLOBAL: "",
        GIT_CONFIG_NOSYSTEM: "1",
        ...(bound === "ceiling" ? { GIT_CEILING_DIRECTORIES: sub } : {}),
      };
      askGitSync(dir, ["init", "-q"], { env });
      const unmount = bound === "volume" ? mount(sub) : () => {};
      const batches: WatchBatch[] = [];
      let w: Watcher | undefined;
      try {
        writeFileSync(join(sub, "a.log"), "");
        writeFileSync(join(sub, "a.txt"), "");
        const git = [
          askGitSync(dir, ["check-ignore", "sub/a.log", "sub/a.txt"], { env }).out.toString().trim(),
          askGitSync(dir, ["status", "--porcelain", "-uall", "--ignored", "--", "sub"], { env })
            .out.toString()
            .trim()
            .split("\n")
            .sort(),
        ];
        w = new Watcher({ paths: dir, backend, env, debounceMs: 0, onChange: (b) => batches.push(b) });
        const unstarted = [w.isIgnored(join(sub, "a.log"), false), w.isIgnored(join(sub, "a.txt"), false)];
        await w.start().flush();
        const started = [w.isIgnored(join(sub, "a.log"), false), w.isIgnored(join(sub, "a.txt"), false)];
        writeFileSync(join(sub, "a.log"), "x");
        writeFileSync(join(sub, "a.txt"), "x");
        writeFileSync(join(sub, "n.log"), "");
        writeFileSync(join(sub, "n.txt"), "");
        await w.flush();
        const first = new Map<string, string>(); // each path's first event: an inotify create may come with an update
        for (const e of batches.flatMap((b) => b.events)) {
          const rel = relative(dir, e.path).replaceAll("\\", "/");
          if (!first.has(rel)) {
            first.set(rel, e.type);
          }
        }

        expect([git, unstarted, started, Object.fromEntries(first)]).toEqual([
          ["sub/a.log", ["!! sub/a.log", "?? sub/a.txt"]],
          [true, false],
          [true, false],
          { "sub/a.txt": "update", "sub/n.txt": "create" },
        ]);
      } finally {
        try {
          await w?.close();
        } finally {
          unmount();
        }
      }
    },
  );

  /** A watched folder's path below `dir` for a mount: plain; on Linux also one mountinfo escapes (\040, \134) and one
   *  whose mountinfo line is longer than the 4 KiB block it is read by. */
  const MOUNT_PLACES = ["plain", ...(process.platform === "linux" ? ["escaped", "past a block"] : [])] as const;
  function mountPlace(dir: string, place: (typeof MOUNT_PLACES)[number]): string {
    if (place === "plain") {
      return "mnt";
    }
    if (place === "escaped") {
      return "m n\\t";
    }
    const parts: string[] = [];
    for (let left = 4060 - dir.length; left > 1; left -= 251) {
      parts.push("d".repeat(Math.min(250, left - 1)));
    }
    return parts.join("/");
  }

  it.each(MOUNTS ? WATCH_BACKENDS.flatMap((backend) => MOUNT_PLACES.map((place) => [backend, place] as const)) : [])(
    "reports a volume mounted on a watched folder: the files it covers deleted, its own watched, and the covered ones created again at its unmount (%s, %s)",
    async (backend, place) => {
      const dir = tree({ "kept.txt": "k" });
      const name = mountPlace(dir, place);
      const at = join(dir, name);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "covered.txt"), "c");
      const events: string[] = [];
      const w = new Watcher({
        paths: dir,
        backend,
        debounceMs: 0,
        onChange: (b) => events.push(...b.events.map((e) => `${e.type} ${relative(dir, e.path)}`)),
      });
      /** The events of a step, all reported by the flush that follows it. */
      const step = async () => {
        await w.flush();
        return events.splice(0).sort();
      };
      let unmount = () => {};
      try {
        await w.start().flush();
        unmount = mount(at);
        const mounted = await step();
        writeFileSync(join(at, "vol.txt"), "v");
        const written = await step();
        unmount();
        unmount = () => {};
        const unmounted = await step();

        expect([mounted, written, unmounted]).toEqual([
          [`delete ${name}/covered.txt`],
          [`create ${name}/vol.txt`],
          [`create ${name}/covered.txt`, `delete ${name}/vol.txt`],
        ]);
      } finally {
        try {
          await w.close();
        } finally {
          unmount();
        }
      }
    },
  );

  it.each(MOUNTS && process.platform === "linux" ? WATCH_BACKENDS : [])(
    "reports a volume mounted on another at the same folder, the table listing that folder twice (%s)",
    async (backend) => {
      const dir = tree({ "kept.txt": "k" });
      const at = join(dir, "mnt");
      mkdirSync(at);
      const events: string[] = [];
      const w = new Watcher({
        paths: dir,
        backend,
        debounceMs: 0,
        onChange: (b) => events.push(...b.events.map((e) => `${e.type} ${relative(dir, e.path)}`)),
      });
      const step = async () => {
        await w.flush();
        return events.splice(0).sort();
      };
      const unmounts: (() => void)[] = [];
      try {
        unmounts.push(mount(at));
        writeFileSync(join(at, "first.txt"), "1");
        await w.start().flush();
        unmounts.push(mount(at));
        const stacked = await step();
        unmounts.pop()!();
        const unstacked = await step();

        expect([stacked, unstacked]).toEqual([["delete mnt/first.txt"], ["create mnt/first.txt"]]);
      } finally {
        try {
          await w.close();
        } finally {
          for (const unmount of unmounts.reverse()) {
            unmount();
          }
        }
      }
    },
  );

  it.runIf(MOUNTS && process.platform === "linux")(
    "reports the covered files at a volume's unmount with no flush asked, as inotify tells it (IN_UNMOUNT)",
    async () => {
      const dir = tree({ "mnt/covered.txt": "c" });
      const at = join(dir, "mnt");
      let heard = (_events: readonly string[]) => {};
      const w = new Watcher({
        paths: dir,
        debounceMs: 0,
        onChange: (b) => heard(b.events.map((e) => `${e.type} ${relative(dir, e.path)}`)),
      });
      let unmount = () => {};
      try {
        await w.start().flush();
        unmount = mount(at);
        await w.flush();
        const told = new Promise<readonly string[]>((resolve) => {
          heard = resolve;
        });
        unmount();
        unmount = () => {};

        expect(await told).toEqual(["create mnt/covered.txt"]);
      } finally {
        try {
          await w.close();
        } finally {
          unmount();
        }
      }
    },
    10_000, // unheard, it is never told
  );
  it.each(MOUNTS ? WATCH_BACKENDS : [])(
    "reports a volume mounted on a watched folder before setPaths() adds another root by the flush after both (%s)",
    async (backend) => {
      const dir = tree({ "mnt/covered.txt": "c" });
      const other = tree({ "o.txt": "o" });
      const events: string[] = [];
      const w = new Watcher({
        paths: dir,
        backend,
        debounceMs: 0,
        onChange: (b) => events.push(...b.events.map((e) => `${e.type} ${relative(dir, e.path)}`)),
      });
      let unmount = () => {};
      try {
        await w.start().flush();
        unmount = mount(join(dir, "mnt"));
        w.setPaths([dir, other]);
        await w.flush();

        expect(events.sort()).toEqual(["delete mnt/covered.txt"]);
      } finally {
        try {
          await w.close();
        } finally {
          unmount();
        }
      }
    },
  );
});

// A work tree at / needs a /.git, which only root can make, and which every git run on the machine would then find:
// only in a throwaway container (uid 0) given FFH_TEST_AT_ROOT=1, this file run alone.
describe.runIf(process.env["FFH_TEST_AT_ROOT"] === "1" && process.getuid?.() === 0)("a work tree at /", () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" };

  beforeEach(() => {
    askGitSync("/", ["init", "-q"], { env });
    writeFileSync("/.git/info/exclude", "excl.txt\n");
    writeFileSync("/.gitignore", "*.log\n");
  });

  afterEach(() => {
    rmSync("/.git", { recursive: true, force: true });
    rmSync("/.gitignore", { force: true });
  });

  it("takes / for the top as git does, its .gitignore and info/exclude judging a folder below with no .git", async () => {
    const dir = tree({ ".gitignore": "!keep.log\n", "sub/a.log": "", "sub/keep.log": "", "sub/excl.txt": "" });
    const rels = ["sub/a.log", "sub/keep.log", "sub/excl.txt", "sub/b.txt"];
    const said = askGitSync(dir, ["check-ignore", "--no-index", ...rels], { env });
    const git = said.out.toString().trim().split("\n");
    const batches: WatchBatch[] = [];
    const w = new Watcher({ paths: dir, env, debounceMs: 0, onChange: (b) => batches.push(b) });
    const first = new Map<string, string>(); // each path's first event: an inotify create may come with an update
    try {
      await w.start().flush();
      for (const rel of rels) {
        writeFileSync(join(dir, rel), "x");
      }
      await w.flush();
      for (const e of batches.flatMap((b) => b.events)) {
        const rel = relative(dir, e.path);
        if (!first.has(rel)) {
          first.set(rel, e.type);
        }
      }
    } finally {
      await w.close();
    }

    expect(git).toEqual(["sub/a.log", "sub/excl.txt"]);
    expect(leftOut(dir, rels, (p) => new Watcher({ paths: dir, env }).isIgnored(p, false))).toEqual(git);
    expect(Object.fromEntries(first)).toEqual({ "sub/b.txt": "create", "sub/keep.log": "update" });
  });

  it("takes no top at / for a folder on another volume, as git stops there", () => {
    const dir = mkdtempSync("/dev/shm/t436-"); // tmpfs, another volume than the container's /
    try {
      writeFileSync(join(dir, "a.log"), "");
      const said = askGitSync(dir, ["check-ignore", "--no-index", "a.log"], { env });

      expect(said.code).toBe(128); // not a git repository
      expect(new Watcher({ paths: dir, env }).isIgnored(join(dir, "a.log"), false)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(WATCH_BACKENDS)("reads /.gitignore again when info/exclude ignores it (%s)", async (backend) => {
    writeFileSync("/.git/info/exclude", ".gitignore\n");
    mkdirSync("/t436", { recursive: true });
    writeFileSync("/t436/a.x", "");
    // Every entry of / but these two left out, so the walk lists / alone.
    const w = new Watcher({ paths: "/", backend, env, ignoreRules: ["/*", "!/.gitignore", "!/t436/"], debounceMs: 0 });
    try {
      await w.start().flush();
      const before = w.isIgnored("/t436/a.x", false);
      writeFileSync("/.gitignore", "*.x\n");
      await w.flush();

      expect([before, w.isIgnored("/t436/a.x", false)]).toEqual([false, true]);
    } finally {
      await w.close();
      rmSync("/t436", { recursive: true, force: true });
    }
  });
});
