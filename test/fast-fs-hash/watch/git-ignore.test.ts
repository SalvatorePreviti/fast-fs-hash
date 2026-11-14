import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import type { WatchBatch } from "fast-fs-hash";
import { GitIgnore, Watcher } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "../_tmp-root";

const TMP_DIR = tmpRoot(join(__dirname, ".."), "git-ignore");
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
      w.close();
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
    expect(leftOut(dir, rels, (p) => new GitIgnore({ root: dir, gitignore: false, depth: 0 }).isIgnored(p))).toEqual([
      "a/x.txt",
      "a/b",
      "a/b/y.txt",
    ]);
    const nested = new Watcher({ paths: [dir, join(dir, "a")], gitignore: false, depth: 0 });
    expect(leftOut(dir, rels, (p) => nested.isIgnored(p))).toEqual(["a/b/y.txt"]);
  });
});

describe("GitIgnore", () => {
  it("answers as a tree watcher on its root, the .gitignore files above the root and the defaults included", () => {
    const repo = tree({ ".git/": "", ".gitignore": "*.tmp\n/pkg/gen/\n", "pkg/": "" });
    const plain = realpathSync(mkdtempSync(join(tmpdir(), "ffh-gitignore-"))); // outside every work tree
    try {
      const rules = new GitIgnore({ root: join(repo, "pkg"), ignore: ["dist"], ignoreRules: ["!keep.tmp"] });
      const rels = ["pkg/a.tmp", "pkg/keep.tmp", "pkg/gen/b.js", "pkg/dist/c.js", "pkg/c.txt", "pkg/.git/x", "a.tmp"];
      expect(leftOut(repo, rels, (p) => rules.isIgnored(p))).toEqual([
        "pkg/a.tmp",
        "pkg/gen/b.js",
        "pkg/dist/c.js",
        "pkg/.git/x",
      ]);

      const outside = new GitIgnore({ root: plain });
      const off = new GitIgnore({ root: repo, gitignore: false });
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

  it("keeps every git file it read until clear(), then reads each again", () => {
    const dir = tree({ ".git/info/exclude": "*.a\n", ".git/config": "", "sub/.gitignore": "*.log\n", ign: "*.tmp\n" });
    writeFileSync(join(dir, "cfg"), `[core]\n\texcludesFile = ${join(dir, "ign").replaceAll("\\", "/")}\n`);
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = join(dir, "cfg");
    try {
      const rules = new GitIgnore({ root: dir });
      const rels = ["sub/a.log", "sub/b.md", "c.tmp", "c.txt", "x.a", "x.b", "sub/A.LOG"];
      const verdicts = () => leftOut(dir, rels, (p) => rules.isIgnored(p));
      expect(verdicts()).toEqual(["sub/a.log", "c.tmp", "x.a"]);

      writeFileSync(join(dir, "sub", ".gitignore"), "*.md\n*.log\n");
      writeFileSync(join(dir, "ign"), "*.txt\n");
      writeFileSync(join(dir, ".git", "info", "exclude"), "*.b\n");
      writeFileSync(join(dir, ".git", "config"), "[core]\n\tignorecase = true\n");
      expect(verdicts()).toEqual(["sub/a.log", "c.tmp", "x.a"]);

      rules.clear();
      expect(verdicts()).toEqual(["sub/a.log", "sub/b.md", "c.txt", "x.b", "sub/A.LOG"]);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = saved;
    }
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

    expect(leftOut(dir, rels, (p) => new GitIgnore({ root: dir }).isIgnored(p, false))).toEqual(matched);
    writeFileSync(join(dir, ".git", "config"), "[core]\n\tignorecase = true\n");
    expect(leftOut(dir, rels, (p) => new GitIgnore({ root: dir }).isIgnored(p, false))).toEqual([
      ...matched,
      "keep/agents.md",
      "keep/BUILD-1.ZIP",
      "keep/a/SUB/X.TXT",
    ]);
  });

  // A name cannot end in `\` on Windows.
  it.skipIf(process.platform === "win32")(
    "matches nothing by a rule ending in an escape before its '/', as git",
    () => {
      const dir = tree({ ".git/": "", ".gitignore": "a\\/\nd/\n" });
      const query = new GitIgnore({ root: dir });

      expect([query.isIgnored(join(dir, "a\\"), true), query.isIgnored(join(dir, "d"), true)]).toEqual([false, true]);
    },
  );

  it("resolves a relative root and path against the working directory", () => {
    const dir = tree({ ".git/": "", ".gitignore": "*.log\n" });
    const rules = new GitIgnore({ root: relative(process.cwd(), dir) });

    expect(rules.isIgnored(relative(process.cwd(), join(dir, "a.log")))).toBe(true);
    expect(rules.isIgnored(relative(process.cwd(), join(dir, "a.txt")))).toBe(false);
  });
});
