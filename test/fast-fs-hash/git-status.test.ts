import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GitRepositoryOptions, GitStatusOptions } from "fast-fs-hash";
import { GitRepository, GitRepositoryDamagedError } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { commitFirst } from "./_git-import";
import { addIndexExtension, setFirstIndexedSize } from "./_git-index";
import { gitIs } from "./_git-version";
import { keeper, madeIn } from "./_kept";
import { askGit, askGitSync, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const TMP_DIR = tmpRoot("git-status");
const isWindows = process.platform === "win32";

const kept = keeper(import.meta.filename).kept;
let dirSeq = 0;

beforeEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

/** git with no user or system config, a fixed identity; the status calls read config by the same environment. */
const GIT_ENV = {
  ...process.env,
  HOME: TMP_DIR,
  XDG_CONFIG_HOME: join(TMP_DIR, "xdg"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

function git(cwd: string, ...args: string[]): string {
  return runGit(cwd, args, { env: GIT_ENV }).toString().trim();
}

const PAST = new Date(Date.now() - 60_000);
const FUTURE = new Date(Date.now() + 60_000);
/** Before 1901-12-13: git keeps the low 32 bits of a negative second, below the index's, so it trusts the stat. */
const ANCIENT = new Date("1850-01-01T00:00:00Z");

/** A work tree committing each of `files` (written with an mtime a minute ago, so the index is written after them). */
function repo(files: Record<string, string>, init: readonly string[] = []): string {
  const dir = join(madeIn(TMP_DIR), `r${dirSeq++}`);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main", ...init);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
    utimesSync(join(dir, name), PAST, PAST);
  }
  commitFirst(dir, files, { env: GIT_ENV });
  appendFileSync(join(dir, ".git", "config"), '[filter "x"]\n\tclean = cat\n');
  return realpathSync(dir);
}

/** Attributes putting the filter each {@link repo} configures on every .txt file: no answer where filters is false. */
const FILTER = "*.txt filter=x\n";

/** A work tree committing a.txt (and `files`), then a.txt written with other content of another size. */
function changed(files: Record<string, string> = {}): string {
  const dir = repo({ "a.txt": "one\n", ...files });
  writeFileSync(join(dir, "a.txt"), "two more\n");
  return dir;
}

/** Each path's status (sync), the names given relative to `dir`; "unknown" where a filter's program would tell. */
function statuses(
  dir: string,
  names: string[],
  options: GitStatusOptions & GitRepositoryOptions = {},
): Record<string, string> {
  const answers = new GitRepository({ root: dir, env: GIT_ENV, filters: false, ...options }).statusSync(
    names.map((name) => join(dir, name)),
    { ...options },
  );
  return Object.fromEntries(names.map((name, i) => [name, answers[i]!]));
}

/** Files of five kinds in three folders below each of `tops`, half of them .psd, each committed, then left, touched or
 *  written again. */
function kinds(tops: readonly string[] = [""]): { dir: string; names: string[] } {
  const now = [
    ["kept", "one\n"],
    ["touched", "one\n"],
    ["longer", "two more\n"],
    ["other", "two\n"],
    ["crlf", "one\r\n"],
  ] as const;
  const folders = tops.flatMap((top) => ["", "sub/", "sub/deep/"].map((folder) => top + folder));
  const files = folders.flatMap((folder) =>
    now.flatMap(([kind, text]) => [".txt", ".psd"].map((ext) => ({ name: folder + kind + ext, text }))),
  );
  const names = files.map((each) => each.name);
  const dir = repo({
    ...Object.fromEntries(names.map((name) => [name, "one\n"])),
    ...Object.fromEntries(tops.map((top) => [`${top}.gitattributes`, "# none\n"])),
    ...Object.fromEntries(tops.map((top) => [`${top}sub/.gitattributes`, "# none\n"])),
  });
  for (const each of files.filter((one) => !one.name.includes("kept"))) {
    writeFileSync(join(dir, each.name), each.text);
  }
  return { dir, names };
}

/**
 * What status() owes each of `names` under each of `envs`: modified where git diff lists it, but unknown for a file
 * touched whose filter is x.
 */
async function gitSays(
  dir: string,
  names: string[],
  envs: readonly Record<string, string | undefined>[],
): Promise<Record<string, string>[]> {
  const run = async (env: Record<string, string | undefined>, ...args: string[]) => {
    const { code, out, said } = await askGit(dir, args, { env });
    expect(code, said).toBe(0);
    return out.toString().split("\0");
  };
  const [fields, ...listed] = await Promise.all([
    run(envs[0]!, "check-attr", "-z", "filter", "--", ...names),
    // An index each, as old as the repository's: git diff writes to it what it finds clean, which the others would read
    ...envs.map((env, i) => {
      const own = join(dir, `.git/index-${i}`);
      const index = join(dir, ".git/index");
      const { atime, mtime } = statSync(index);
      copyFileSync(index, own);
      utimesSync(own, atime, mtime);
      return run({ ...env, GIT_INDEX_FILE: own }, "diff", "--name-only", "-z");
    }),
  ]);
  return listed.map((modified) =>
    Object.fromEntries(
      names.map((name, i) => {
        const runs = fields[i * 3 + 2] === "x" && !name.includes("kept.");
        return [name, runs ? "unknown" : modified.includes(name) ? "modified" : "clean"];
      }),
    ),
  );
}

/** Each of `names` git lists as untracked or ignored, git ls-files, status --ignored and check-ignore telling alike. */
function gitRules(dir: string, names: string[], env: NodeJS.ProcessEnv = GIT_ENV): Record<string, string> {
  const run = (...args: string[]) =>
    askGitSync(dir, args, { env, input: names.join("\0") })
      .out.toString()
      .split("\0");
  const listed = run("ls-files", "-z", "--others", "--exclude-standard");
  const left = run("ls-files", "-z", "--others", "--ignored", "--exclude-standard");
  const checked = run("check-ignore", "-z", "--stdin");
  const status = run("--no-optional-locks", "status", "--porcelain", "-z", "-uall", "--ignored=matching");
  const marked = (mark: string, name: string) =>
    status.some((line) => line === `${mark} ${name}` || (line.endsWith("/") && `${mark} ${name}`.startsWith(line)));
  const says = names.flatMap((name): [string, string][] => {
    const below = [...listed, ...left].filter((each) => each.startsWith(`${name}/`));
    if (below.length > 0) {
      return [[name, below.every((each) => left.includes(each)) ? "ignored" : "untracked"]];
    }
    const ignored = left.includes(name);
    if (!ignored && !listed.includes(name)) {
      return [];
    }
    expect([name, checked.includes(name), marked("!!", name), marked("??", name)]).toEqual([
      name,
      ignored,
      ignored,
      !ignored,
    ]);
    return [[name, ignored ? "ignored" : "untracked"]];
  });
  return Object.fromEntries(says);
}

const RULES = `*.log
!keep.log
out/
!out/back.js
/anchored.txt
folder-only/
deep/**/x.txt
!by-exclude-kept.txt
`;

/** Rules of every file git reads, and what they judge, laid over the work tree `dir`; each name to ask. */
function layRules(dir: string): string[] {
  const texts: Record<string, string> = {
    "t.log": "1",
    "changed.log": "1",
    "out/t.js": "1",
    ".gitignore": RULES,
    "src/.gitignore": "!again.log\n*.gen\n/only.txt\n",
    "out/.gitignore": "!again.js\n",
    "linked/rules": "*.skip\n",
    "global-rules": "by-global.txt\n",
  };
  const untracked = [
    "a.log",
    "keep.log",
    "UPPER.LOG",
    "a.txt",
    "anchored.txt",
    "folder-only",
    "deep/x.txt",
    "deep/1/2/x.txt",
    "by-global.txt",
    "by-exclude.txt",
    "by-exclude-kept.txt",
    "out/new.js",
    "out/back.js",
    "out/again.js",
    "out/sub/x.ts",
    "src/a.log",
    "src/again.log",
    "src/b.gen",
    "src/only.txt",
    "src/anchored.txt",
    "src/sub/again.log",
    "src/sub/only.txt",
    "src/folder-only/in.txt",
    "linked/a.skip",
  ];
  for (const [name, text] of [...Object.entries(texts), ...untracked.map((name) => [name, "1"] as const)]) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, "add", "-f", "t.log", "changed.log", "out/t.js");
  writeFileSync(join(dir, "changed.log"), "two");
  symlinkSync("rules", join(dir, "linked/.gitignore"));
  symlinkSync("../src", join(dir, "linked/folder-only"), "dir");
  symlinkSync("a.txt", join(dir, "link.log"));
  const exclude = git(dir, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
  mkdirSync(join(exclude, ".."), { recursive: true });
  writeFileSync(exclude, "by-exclude*.txt\n");
  git(dir, "config", "core.excludesFile", join(dir, "global-rules"));
  return [
    ...Object.keys(texts),
    ...untracked,
    "linked/.gitignore",
    "linked/folder-only",
    "link.log",
    "out/sub",
    "none.log",
  ];
}

/** An executable `git` at `path` (its content never runs): the git on PATH whose system files are read. */
function fakeGit(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
  chmodSync(path, 0o755);
}

describe("GitRepository.status", () => {
  it.skipIf(isWindows)(
    "reads the system attributes of the git on PATH, its prefix's etc (on macOS Apple's developer folder's too), unless GIT_ATTR_NOSYSTEM; a file naming no conversion converts nothing",
    () => {
      const dir = repo({ "a.txt": "one\n" });
      writeFileSync(join(dir, "a.txt"), "one\r\n"); // modified, unless a filter or a line-ending rule converts it
      const sys = join(TMP_DIR, "sys");
      fakeGit(join(sys, "pre", "bin", "git"));
      mkdirSync(join(sys, "pre", "etc"));
      writeFileSync(join(sys, "pre", "etc", "gitattributes"), "*.txt filter=x\n");
      const xcode = join(sys, "X.app", "Contents", "Developer");
      fakeGit(join(xcode, "usr", "bin", "git"));
      mkdirSync(join(xcode, "usr", "share", "git-core"), { recursive: true });
      writeFileSync(join(xcode, "usr", "share", "git-core", "gitattributes"), "*.txt filter=x\n");
      fakeGit(join(sys, "inert", "bin", "git"));
      mkdirSync(join(sys, "inert", "etc"));
      // Converts nothing, as Apple's own: no filter, no line-ending rule.
      writeFileSync(join(sys, "inert", "etc", "gitattributes"), "*.m diff=objc\n*.txt export-ignore\n*.txt binary\n");
      for (const rule of ["text", "eol=lf", "crlf"]) {
        fakeGit(join(sys, rule, "bin", "git")); // a line-ending rule alone: a CR may be converted away
        mkdirSync(join(sys, rule, "etc"));
        writeFileSync(join(sys, rule, "etc", "gitattributes"), `*.txt ${rule}\n`);
      }
      const status = (env: Record<string, string | undefined>) =>
        new GitRepository({
          root: dir,
          env: { ...GIT_ENV, GIT_CONFIG_NOSYSTEM: undefined, GIT_ATTR_NOSYSTEM: undefined, ...env },
          filters: false,
        }).statusSync([join(dir, "a.txt")])[0];
      const pre = join(sys, "pre", "bin");
      // Off macOS, /usr/bin/git is the host's: its /etc files left out, as no Apple developer folder is read there.
      const host = process.platform === "darwin" ? {} : { GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1" };

      expect({
        prefix: status({ PATH: `${join(sys, "none")}:${pre}` }),
        configOff: status({ PATH: pre, GIT_CONFIG_NOSYSTEM: "1" }),
        off: status({ PATH: pre, GIT_ATTR_NOSYSTEM: "1" }),
        noGit: status({ PATH: join(sys, "none") }),
        developer: status({ PATH: join(xcode, "usr", "bin") }),
        shim: status({ PATH: "/usr/bin", DEVELOPER_DIR: xcode, ...host }),
        // The bundle, as xcrun takes it (Contents/Developer added), a trailing slash too.
        shimBundle: status({ PATH: "/usr/bin", DEVELOPER_DIR: `${join(sys, "X.app")}/`, ...host }),
        inert: status({ PATH: join(sys, "inert", "bin") }),
        text: status({ PATH: join(sys, "text", "bin") }),
        eol: status({ PATH: join(sys, "eol=lf", "bin") }),
        crlf: status({ PATH: join(sys, "crlf", "bin") }),
      }).toEqual({
        prefix: "unknown",
        configOff: "unknown",
        off: "modified",
        noGit: "modified",
        developer: process.platform === "darwin" ? "unknown" : "modified",
        shim: process.platform === "darwin" ? "unknown" : "modified",
        shimBundle: process.platform === "darwin" ? "unknown" : "modified",
        inert: "modified",
        text: "clean",
        eol: "clean",
        crlf: "clean",
      });
    },
  );

  it("tells each named file's state against the index, as git diff and ls-files do, in the order asked", async () => {
    const dir = kept(() => {
      const dir = repo({
        "clean.txt": "one\n",
        "touched.txt": "one\n",
        "ctime.txt": "one\n",
        "same-size.txt": "one\n",
        "other-size.txt": "one\n",
        "deleted.txt": "one\n",
        "now-folder.txt": "one\n",
        "now-link.txt": "one\n",
        "exec.txt": "one\n",
        "assumed.txt": "one\n",
        "skipped.txt": "one\n",
        "staged.txt": "one\n",
        "deep/er/f.txt": "one\n",
        ".gitignore": "*.log\n",
      });
      symlinkSync("clean.txt", join(dir, "link"));
      git(dir, "add", "link");
      git(dir, "commit", "-qm", "link");
      git(dir, "update-index", "--assume-unchanged", "assumed.txt");
      git(dir, "update-index", "--skip-worktree", "skipped.txt");
      git(dir, "update-index", "--add", "--cacheinfo", `160000,${git(dir, "rev-parse", "HEAD")},sub`);
      writeFileSync(join(dir, "ita.txt"), "x");
      git(dir, "add", "-N", "ita.txt");
      writeFileSync(join(dir, "staged.txt"), "ONE\n"); // its mtime moved, so git add reads the new bytes
      git(dir, "add", "staged.txt");

      utimesSync(join(dir, "touched.txt"), new Date(), new Date());
      chmodSync(join(dir, "ctime.txt"), 0o600);
      chmodSync(join(dir, "ctime.txt"), 0o644);
      writeFileSync(join(dir, "same-size.txt"), "ONE\n");
      writeFileSync(join(dir, "other-size.txt"), "one more\n");
      unlinkSync(join(dir, "deleted.txt"));
      unlinkSync(join(dir, "now-folder.txt"));
      mkdirSync(join(dir, "now-folder.txt"));
      unlinkSync(join(dir, "now-link.txt"));
      symlinkSync("clean.txt", join(dir, "now-link.txt"));
      unlinkSync(join(dir, "link"));
      symlinkSync("touched.txt", join(dir, "link"));
      chmodSync(join(dir, "exec.txt"), 0o755);
      writeFileSync(join(dir, "assumed.txt"), "ONE\n");
      writeFileSync(join(dir, "skipped.txt"), "ONE\n");
      writeFileSync(join(dir, "new.txt"), "x");
      writeFileSync(join(dir, "x.log"), "x");
      return dir;
    });
    const outside = mkdtempSync(join(tmpdir(), "ffh-git-status-"));

    const names = [
      "clean.txt",
      "touched.txt",
      "ctime.txt",
      "same-size.txt",
      "other-size.txt",
      "deleted.txt",
      "now-folder.txt",
      "now-link.txt",
      "link",
      "exec.txt",
      "assumed.txt",
      "skipped.txt",
      "new.txt",
      "x.log",
      "ita.txt",
      "staged.txt",
      "deep/er/f.txt",
      "sub",
      "sub/inside.txt",
      "clean.txt",
    ];
    try {
      const sync = statuses(dir, names);
      const asked = [...names.map((name) => join(dir, name)), join(outside, "f.txt")];
      expect({
        sync,
        async: await new GitRepository({ root: dir, env: GIT_ENV }).status(asked),
      }).toEqual({
        sync: {
          "clean.txt": "clean",
          "touched.txt": "clean",
          "ctime.txt": "clean",
          "same-size.txt": "modified",
          "other-size.txt": "modified",
          "deleted.txt": "deleted",
          "now-folder.txt": "deleted",
          "now-link.txt": "modified",
          link: isWindows ? "unknown" : "modified", // git for Windows reads a link's target by its readlink
          "exec.txt": isWindows ? "clean" : "modified",
          "assumed.txt": "clean",
          "skipped.txt": "clean",
          "new.txt": "untracked",
          "x.log": "untracked",
          "ita.txt": "added",
          "staged.txt": "clean",
          "deep/er/f.txt": "clean",
          sub: "deleted",
          "sub/inside.txt": "unknown",
        },
        async: [
          "clean",
          "clean",
          "clean",
          "modified",
          "modified",
          "deleted",
          "deleted",
          "modified",
          isWindows ? "unknown" : "modified",
          isWindows ? "clean" : "modified",
          "clean",
          "clean",
          "untracked",
          "untracked",
          "added",
          "clean",
          "clean",
          "deleted",
          "unknown",
          "clean",
          "unknown", // outside the work tree
        ],
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("follows core.fileMode false: answers clean for a file made executable", () => {
    const modes = kept(() => {
      const modes = repo({ "exec.txt": "one\n" });
      git(modes, "config", "core.fileMode", "false");
      chmodSync(join(modes, "exec.txt"), 0o755);
      return modes;
    });

    expect(statuses(modes, ["exec.txt"])).toEqual({ "exec.txt": "clean" });
  });

  it("follows an index entry whose stat git trusts or cannot: racy, smudged, written before 1901", () => {
    // core.trustctime off: a rewrite with its mtime put back leaves the stat git compares equal.
    const racy = join(madeIn(TMP_DIR), `r${dirSeq++}`);
    mkdirSync(racy);
    git(racy, "init", "-q");
    git(racy, "config", "core.trustctime", "false");
    for (const [name, at] of [
      ["racy.txt", FUTURE],
      ["trusted.txt", PAST],
      ["ancient.txt", ANCIENT],
      ["smudged.txt", FUTURE],
    ] as const) {
      writeFileSync(join(racy, name), "one\n");
      utimesSync(join(racy, name), at, at);
    }
    git(racy, "add", "-A"); // racy.txt and smudged.txt are newer than the index: git writes their size as 0
    for (const [name, at] of [
      ["racy.txt", FUTURE],
      ["trusted.txt", PAST],
      ["ancient.txt", ANCIENT],
    ] as const) {
      writeFileSync(join(racy, name), "TWO\n");
      utimesSync(join(racy, name), at, at);
    }

    expect(statuses(racy, ["racy.txt", "trusted.txt", "ancient.txt", "smudged.txt"])).toEqual({
      "racy.txt": "modified",
      "trusted.txt": "clean",
      // where the disk keeps no such time (ext4 clamps it to 1901), it reads as newer than the index: compared
      "ancient.txt": git(racy, "diff-files", "--name-only").includes("ancient.txt") ? "modified" : "clean",
      "smudged.txt": "clean",
    });
  });

  it("compares a file now empty whose size git recorded as 0, not its own, but trusts an empty file's", () => {
    const dir = kept(() => {
      const dir = repo({ "a.txt": "one\n", "empty.txt": "" });
      git(dir, "config", "core.trustctime", "false");
      setFirstIndexedSize(join(dir, ".git", "index"), 0);
      truncateSync(join(dir, "a.txt"));
      utimesSync(join(dir, "a.txt"), PAST, PAST);
      return dir;
    });

    expect(git(dir, "diff-files", "--name-only")).toBe("a.txt");
    expect(statuses(dir, ["a.txt", "empty.txt"])).toEqual({ "a.txt": "modified", "empty.txt": "clean" });
  });

  it("follows core.autocrlf: answers clean for a CRLF git converts back, modified for another content", () => {
    const crlf = kept(() => {
      const crlf = repo({ "a.txt": "one\n", "b.txt": "one\n", "c.txt": "one\n" });
      git(crlf, "config", "core.autocrlf", "true");
      writeFileSync(join(crlf, "a.txt"), "one\r\n");
      writeFileSync(join(crlf, "c.txt"), "one more\n");
      return crlf;
    });

    expect(statuses(crlf, ["a.txt", "b.txt", "c.txt"])).toEqual({
      "a.txt": "clean",
      "b.txt": "clean",
      "c.txt": "modified",
    });
  });

  it("follows .gitattributes: converts a CRLF back, and answers unknown for a filter whose program may not start", () => {
    const attributed = kept(() => {
      const attributed = repo({
        "a.txt": "one\n",
        "b.txt": "one\n",
        ".gitattributes": "* text=auto eol=lf\n",
        "f/c.txt": "one\n",
        "f/.gitattributes": "*.txt filter=x\n",
      });
      writeFileSync(join(attributed, "a.txt"), "ONE\n");
      writeFileSync(join(attributed, "b.txt"), "one\r\n");
      writeFileSync(join(attributed, "f/c.txt"), "ONE\n");
      return attributed;
    });

    expect(statuses(attributed, ["a.txt", "b.txt", "f/c.txt"])).toEqual({
      "a.txt": "modified",
      "b.txt": "clean",
      "f/c.txt": "unknown",
    });
  });

  it("answers each file by its own attributes as git resolves them, unknown only for a filter whose program may not start", async () => {
    const user = join(TMP_DIR, "user-attributes");
    const info = ".git/info/attributes";
    const files: Record<string, Record<string, string>> = {
      none: {},
      "a filter matching none": { "": "*.zip filter=lfs\n" },
      "a filter matching some": { "": "*.psd filter=lfs diff=lfs merge=lfs -text\n" },
      "a filter matching all": { "": "* filter=x\n" },
      "a folder's": { "": "/sub/*.psd filter=lfs\n/sub/** -text\n" },
      "info/attributes": { [info]: "*.psd filter=lfs\n*.txt !filter\n", "": "* filter=x\n" },
      "the user's file": { user: "*.psd filter=lfs\n" },
      "the user's, taken back": { user: "* filter=lfs\n", "": "*.txt -filter\n", "sub/": "* !filter\n" },
      "a nested file": { "": "*.txt -filter\n", "sub/": "*.txt filter=lfs\n*.psd text\n" },
      "a nested file taking back": { "": "* filter=lfs\n* text\n", "sub/": "*.txt -filter -text\n" },
      "no name": { "": "*.psd filter\n*.txt -filter\n" },
      "ident and an encoding": { "": "*.psd ident\n", "sub/": "*.psd -ident\n*.txt working-tree-encoding=UTF-16\n" },
      "an encoding that is none": {
        "": "*.psd working-tree-encoding=UTF-8\n*.txt -working-tree-encoding\n",
        "sub/": "*.psd working-tree-encoding=\n*.txt working-tree-encoding=utf8 text\n",
      },
      "a macro": { "": "[attr]lfs filter=lfs -text\n*.psd lfs\n", "sub/": "*.psd -lfs\n*.txt lfs !filter\n" },
      "a macro below the top": { "sub/": "[attr]lfs filter=lfs\n*.psd lfs\n" },
      "a macro the info file defines again": { [info]: "[attr]lfs -text\n", "": "[attr]lfs filter=lfs\n* lfs\n" },
      binary: { "": "* text\n*.psd binary\n" },
      text: { "": "*.txt text\n" },
      "text=auto": { "": "* text=auto\n*.psd -text\n" },
      "text of no known value, crlf asked": { "": "* text=on -crlf\n", "sub/": "* crlf=input\n" },
      eol: { "": "*.txt eol=lf\n*.psd eol=native\n", "sub/": "*.psd -text eol=crlf\n" },
      "the old crlf": { "": "*.txt crlf\n*.psd -text crlf\n", "sub/": "*.txt -crlf\n*.psd crlf=auto\n" },
    };
    const configs = [
      "autocrlf = false",
      "autocrlf = true",
      "autocrlf = Input", // a word git reads in any letters
      "eol = crlf\nautocrlf = false",
    ].map((line, i) => {
      const config = join(madeIn(TMP_DIR), `config${i}`);
      const head = `[core]\nattributesFile = ${user.replaceAll("\\", "/")}\nsafecrlf = false\n`;
      writeFileSync(config, `${head}${line}\n`);
      return { env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: config }, line };
    });
    // Rules of the work tree's top alone are its whole state; the other sets are each a folder of one work tree
    const needsTop = (texts: Record<string, string>) =>
      "user" in texts || info in texts || Boolean(texts[""]?.includes("[attr]"));
    const sets = Object.entries(files);
    const inFolders = sets.filter(([, texts]) => !needsTop(texts));
    const alone = kinds();
    const together = kinds(inFolders.map((_, i) => `set${i}/`));
    const states = [
      { ...together, sets: inFolders.map(([, texts], i): [string, Record<string, string>] => [`set${i}/`, texts]) },
      ...sets.filter(([, texts]) => needsTop(texts)).map(([, texts]) => ({ ...alone, sets: [["", texts]] as const })),
    ];
    expect([inFolders.length, states.length]).toEqual([17, 6]);
    const seen = new Set<string>();
    for (const { dir, names, sets: laid } of states) {
      writeFileSync(user, laid[0]![1].user ?? "");
      writeFileSync(join(dir, info), laid[0]![1][info] ?? "");
      for (const [top, texts] of laid) {
        writeFileSync(join(dir, top, ".gitattributes"), texts[""] ?? "# none\n");
        writeFileSync(join(dir, top, "sub", ".gitattributes"), texts["sub/"] ?? "# none\n");
      }
      const paths = names.map((name) => join(dir, name));
      const answers = configs.map((config) =>
        new GitRepository({ root: dir, env: config.env, filters: false }).statusSync(paths),
      );
      const expected = await gitSays(
        dir,
        names,
        configs.map((config) => config.env),
      );
      for (const [i, { line }] of configs.entries()) {
        const ours = Object.fromEntries(names.map((name, k) => [name, answers[i]![k]]));
        expect(ours, `${JSON.stringify(laid.map(([, texts]) => texts))} ${line}`).toEqual(expected[i]);
      }
      for (const answer of answers.flat()) {
        seen.add(answer);
      }
    }
    expect([...seen].sort()).toEqual(["clean", "modified", "unknown"]);
  });

  it("converts from a working-tree-encoding, unless it names none or UTF-8; on Windows, with no iconv, answers unknown", () => {
    const states = ["-", "!", ...["", "UTF-8", "Utf8", "UTF-16LE"].map((name) => `=${name}`)];
    const names = states.map((_, i) => `f${i}.txt`);
    const dir = repo(Object.fromEntries(names.map((name) => [name, "one\n"])));
    const lines = states.map((state, i) => {
      const attribute = "working-tree-encoding";
      return `${names[i]} ${state.startsWith("=") ? attribute + state : state + attribute}\n`;
    });
    writeFileSync(join(dir, ".gitattributes"), lines.join(""));
    for (const name of names) {
      writeFileSync(join(dir, name), "one\n", "utf16le");
    }

    const converted = isWindows ? "unknown" : "clean";
    expect(Object.values(statuses(dir, names))).toEqual([...Array.from({ length: 5 }, () => "modified"), converted]);
    expect(git(dir, "diff", "--name-only").split("\n")).toEqual(names.slice(0, 5));
  });

  it("answers the files no filter line matches, and the matched ones whose stat git trusts", () => {
    const dir = kept(() => {
      const dir = kinds().dir;
      writeFileSync(join(dir, ".gitattributes"), "*.psd filter=x\n*.zip filter=set\nlonger.txt filter=set\n");
      git(dir, "config", "filter.set.clean", "cat");
      return dir;
    });

    expect(statuses(dir, ["kept.psd", "touched.psd", "other.psd", "touched.txt", "other.txt", "longer.txt"])).toEqual({
      "kept.psd": "clean",
      "touched.psd": "unknown",
      "other.psd": "unknown",
      "touched.txt": "clean",
      "other.txt": "modified",
      "longer.txt": "unknown", // a filter named set
    });
  });

  it("answers alike below a folder whose .gitattributes is in the index alone, or read from attr.tree's tree", () => {
    const dir = kinds().dir;
    const names = ["other.txt", "sub/other.txt", "sub/deep/other.txt", "sub/kept.txt"];
    const onDisk = statuses(dir, names);
    unlinkSync(join(dir, "sub", ".gitattributes"));
    const below = statuses(dir, names);
    writeFileSync(join(dir, ".gitattributes"), "*.txt filter=x\n"); // not read under attr.tree
    git(dir, "config", "attr.tree", "HEAD");

    expect([below, statuses(dir, names)]).toEqual([onDisk, onDisk]);
  });

  it("reads a conflict", () => {
    const conflict = kept(() => {
      const conflict = repo({ "a.txt": "one\n" });
      git(conflict, "checkout", "-qb", "x");
      writeFileSync(join(conflict, "a.txt"), "x\n");
      git(conflict, "commit", "-qam", "x");
      git(conflict, "checkout", "-q", "main");
      writeFileSync(join(conflict, "a.txt"), "y\n");
      git(conflict, "commit", "-qam", "y");
      try {
        git(conflict, "merge", "-q", "x");
      } catch {
        // the conflict this row wants
      }
      return conflict;
    });

    expect(statuses(conflict, ["a.txt"])).toEqual({ "a.txt": "unmerged" });
  });

  it("reads a split index, its split part over the shared entries", () => {
    const split = kept(() => {
      const split = repo({ "a.txt": "one\n", "b.txt": "one\n", "c.txt": "one\n", "d.txt": "one\n" });
      git(split, "update-index", "--split-index");
      writeFileSync(join(split, "b.txt"), "ONE\n");
      writeFileSync(join(split, "c.txt"), "TWO\n");
      writeFileSync(join(split, "d.txt"), "TWO\n");
      git(split, "add", "c.txt", "d.txt"); // the split part replaces their shared entries
      writeFileSync(join(split, "d.txt"), "one\n");
      return split;
    });

    expect(statuses(split, ["a.txt", "b.txt", "c.txt", "d.txt"])).toEqual({
      "a.txt": "clean",
      "b.txt": "modified",
      "c.txt": "clean",
      "d.txt": "modified",
    });
  });

  it.each([
    ["git 2", ["--object-format=sha1"]],
    ...(gitIs(45) ? [["git 3", ["--object-format=sha256", "--ref-format=reftable"]] as const] : []),
  ] as const)("answers for what a sparse index holds as one folder, in %s's formats", (_, init) => {
    const committed = ["in/a.txt", "out/changed.txt", "out/gone.txt", "out/deep/b.txt"];
    const sparse = repo(Object.fromEntries(committed.map((name) => [name, "one\n"])), init);
    git(sparse, "sparse-checkout", "set", "--cone", "--sparse-index", "in");
    mkdirSync(join(sparse, "out"));
    writeFileSync(join(sparse, "out", "changed.txt"), "two\n");
    writeFileSync(join(sparse, "out", "new.txt"), "new\n");
    const names = [...committed, "out/new.txt", "out/nowhere.txt", "out/deep"];
    const answers = {
      "in/a.txt": "clean",
      "out/changed.txt": "modified",
      "out/gone.txt": "clean",
      "out/deep/b.txt": "clean",
      "out/new.txt": "untracked",
      "out/nowhere.txt": "absent",
      "out/deep": "tracked",
    };

    expect(statuses(sparse, names)).toEqual(answers);
    expect(statuses(sparse, ["out", ...names])).toEqual({ out: "tracked", ...answers }); // its folder asked too
    // Last, as git writes the index whole once it meets a file there.
    expect(git(sparse, "status", "--porcelain", "-uall").split("\n")).toEqual(["M out/changed.txt", "?? out/new.txt"]);
  });

  it("answers deleted for a file meant to be added and gone from disk, as git does", () => {
    const names = ["gone.txt", "folder.txt", "in/gone.txt", "here.txt"];
    const dir = kept(() => {
      const dir = repo({ "kept.txt": "one\n" });
      mkdirSync(join(dir, "in"));
      for (const name of names) {
        writeFileSync(join(dir, name), "new\n");
      }
      git(dir, "add", "-N", ".");
      rmSync(join(dir, "gone.txt"));
      rmSync(join(dir, "in"), { recursive: true });
      rmSync(join(dir, "folder.txt"));
      mkdirSync(join(dir, "folder.txt"));
      return dir;
    });
    const letters: Record<string, string> = { A: "added", D: "deleted" };
    const gitSays = git(dir, "diff", "--name-status")
      .split("\n")
      .map((line) => line.split("\t"))
      .map(([letter, name]) => [name, letters[letter!]]);

    expect(gitSays).toHaveLength(names.length);
    expect(statuses(dir, names)).toEqual(Object.fromEntries(gitSays));
  });

  it("tells a tracked file where a nested repository is now, whose commit git compares", () => {
    const { dir, names } = kept(() => {
      const dir = repo({ "committed.txt": "one\n" });
      writeFileSync(join(dir, "meant.txt"), "new\n");
      git(dir, "add", "-N", "meant.txt");
      const names = ["committed.txt", "meant.txt"];
      for (const name of names) {
        rmSync(join(dir, name));
        mkdirSync(join(dir, name));
        git(join(dir, name), "init", "-q");
        git(join(dir, name), "commit", "-q", "--allow-empty", "-m", "c");
      }
      return { dir, names };
    });

    expect(git(dir, "diff", "--name-status").split("\n")).toEqual(["T\tcommitted.txt", "A\tmeant.txt"]);
    expect(statuses(dir, names)).toEqual({ "committed.txt": "modified", "meant.txt": "added" });
  });

  it("takes a size git records as 0x80000000, a multiple of 4 GiB, for unchanged", () => {
    const dir = kept(() => {
      const dir = repo({ "big.bin": "one\n" });
      const big = join(dir, "big.bin");
      git(dir, "config", "core.checkStat", "minimal"); // the size and mtime alone, as the index is written here
      truncateSync(big, 2 ** 32);
      utimesSync(big, PAST, PAST);
      setFirstIndexedSize(join(dir, ".git", "index"), 0x80000000);
      return dir;
    });

    if (gitIs(43)) {
      expect(git(dir, "diff", "--name-only")).toBe(""); // an older git records 0, and reads the file each time
    }
    expect(statuses(dir, ["big.bin"])).toEqual({ "big.bin": "clean" });
  });

  it("reads a SHA-256 repository", () => {
    const sha256 = kept(() => {
      const sha256 = repo({ "a.txt": "one\n", "b.txt": "one\n" }, ["--object-format=sha256"]);
      utimesSync(join(sha256, "a.txt"), new Date(), new Date());
      writeFileSync(join(sha256, "b.txt"), "ONE\n");
      return sha256;
    });

    expect(statuses(sha256, ["a.txt", "b.txt"])).toEqual({ "a.txt": "clean", "b.txt": "modified" });
  });

  it("reads a case-folding repository, its names sorted as git folds them", () => {
    // B.txt and C.txt sort before a.txt bytewise, after it folded
    const { folding, found } = kept(() => {
      const folding = repo({ "Name.txt": "one\n", "B.txt": "one\n", "C.txt": "one\n", "a.txt": "one\n" });
      git(folding, "config", "core.ignoreCase", "true");

      // tracked in any case; on a disk that tells cases apart, no file of that name
      const found = existsSync(join(folding, "NAME.TXT")) ? "clean" : "deleted";
      return { folding, found };
    });
    expect(statuses(folding, ["NAME.TXT", "A.txt", "b.txt"])).toEqual({
      "NAME.TXT": found,
      "A.txt": found,
      "b.txt": found,
    });
  });

  it("answers untracked with no index yet, unknown with no work tree, and throws GitRepositoryDamagedError for an index that does not parse", async () => {
    const fresh = join(madeIn(TMP_DIR), `r${dirSeq++}`);
    mkdirSync(fresh);
    git(fresh, "init", "-q");
    git(fresh, "config", "core.precomposeUnicode", "true");
    writeFileSync(join(fresh, "a.txt"), "1");
    const accented = `${String.fromCharCode(0xe9)}.txt`; // no index: no other spelling of it to miss
    writeFileSync(join(fresh, accented), "1");
    const broken = repo({ "a.txt": "one\n" });
    const index = join(broken, ".git", "index");
    writeFileSync(index, readFileSync(index).subarray(0, 40));
    const bare = mkdtempSync(join(tmpdir(), "ffh-git-status-"));
    writeFileSync(join(bare, "a.txt"), "1");
    try {
      expect({
        fresh: statuses(realpathSync(fresh), ["a.txt", accented]),
        bare: statuses(realpathSync(bare), ["a.txt"]),
        none: new GitRepository({ root: broken }).statusSync([]),
      }).toEqual({
        fresh: { "a.txt": "untracked", [accented]: "untracked" },
        bare: { "a.txt": "unknown" },
        none: [],
      });
      expect(() => statuses(broken, ["a.txt"])).toThrow(
        expect.objectContaining({
          code: "EDAMAGED",
          path: index.replaceAll("\\", "/"),
          object: null,
        }),
      );
      await expect(
        new GitRepository({ root: broken, env: GIT_ENV }).status([join(broken, "a.txt")]),
      ).rejects.toBeInstanceOf(GitRepositoryDamagedError);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it("hashes content past many blocks in both object formats", () => {
    const big = "x".repeat(200_000);
    const { sha1, sha256 } = kept(() => {
      const sha1 = repo({ "big.txt": big, "edited.txt": big });
      const sha256 = repo({ "big.txt": big, "edited.txt": big }, ["--object-format=sha256"]);
      for (const dir of [sha1, sha256]) {
        utimesSync(join(dir, "big.txt"), new Date(), new Date());
        writeFileSync(join(dir, "edited.txt"), `${big.slice(0, -1)}y`);
      }
      return { sha1, sha256 };
    });

    expect({
      sha1: statuses(sha1, ["big.txt", "edited.txt"]),
      sha256: statuses(sha256, ["big.txt", "edited.txt"]),
    }).toEqual({
      sha1: { "big.txt": "clean", "edited.txt": "modified" },
      sha256: { "big.txt": "clean", "edited.txt": "modified" },
    });
  });

  it("reads a symlink git keeps as a file under core.symlinks false", () => {
    const links = kept(() => {
      const links = repo({ "a.txt": "one\n" });
      symlinkSync("a.txt", join(links, "l"));
      symlinkSync("a.txt", join(links, "m"));
      git(links, "add", "l", "m");
      git(links, "commit", "-qm", "links");
      git(links, "config", "core.symlinks", "false");
      for (const [name, text] of [
        ["l", "a.txt"],
        ["m", "b.txt"],
      ]) {
        unlinkSync(join(links, name));
        writeFileSync(join(links, name), text); // git writes a link's target as a plain file under core.symlinks false
      }
      return links;
    });

    expect(statuses(links, ["l", "m"])).toEqual({ l: "clean", m: "modified" });
  });

  it("composes a name under core.precomposeUnicode, as git for macOS does; untracked, as git lists it, where the index holds another normalization of it", () => {
    const nfc = `${String.fromCharCode(0xe9)}.txt`;
    const nfd = nfc.normalize("NFD");
    const unicode = kept(() => {
      const unicode = repo({ [nfc]: "one\n", "f/g.txt": "one\n" });
      git(unicode, "config", "core.precomposeUnicode", "true");
      return unicode;
    });
    // git composes on macOS alone: elsewhere no file on disk has that name
    const composed = process.platform === "darwin" ? "clean" : "absent";

    expect(statuses(unicode, [nfc, nfd, "f"])).toEqual({ [nfc]: "clean", [nfd]: composed, f: "tracked" });
    expect(statuses(unicode, [nfd])).toEqual({ [nfd]: composed });

    const decomposed = repo({ "f/g.txt": "one\n" });
    git(decomposed, "config", "core.precomposeUnicode", "false");
    writeFileSync(join(decomposed, nfd), "one\n");
    git(decomposed, "add", "-A");
    git(decomposed, "config", "core.precomposeUnicode", "true");
    // git status -- é.txt: "?? é.txt", the entry spelled otherwise naming another file to git for macOS
    // elsewhere no file and no entry has that name: git lists nothing, ls-files --error-unmatch fails
    expect(statuses(decomposed, [nfc])).toEqual({ [nfc]: process.platform === "darwin" ? "untracked" : "absent" });
    if (process.platform === "darwin") {
      expect(statuses(decomposed, [nfd])).toEqual({ [nfd]: "untracked" });
    }
  });

  it.skipIf(isWindows)(
    "answers tracked for a path with index entries below it, as git ls-files lists them: a folder, a symlink over one, one gone; names fold as for files; not for a folder with none",
    () => {
      const { dir, folding } = kept(() => {
        const dir = repo({ "a/b.txt": "1", "c/z.txt": "1", "e/f/g.txt": "1", "gone/h.txt": "1", "file/k.txt": "1" });
        mkdirSync(join(dir, "d"));
        writeFileSync(join(dir, "d", "u.txt"), "1"); // untracked
        writeFileSync(join(dir, "u.txt"), "1");
        execFileSync("mv", [join(dir, "a"), join(dir, "a-real")]);
        symlinkSync("a-real", join(dir, "a")); // a link where git tracks a folder
        rmSync(join(dir, "gone"), { recursive: true });
        rmSync(join(dir, "file"), { recursive: true });
        writeFileSync(join(dir, "file"), "1"); // a file where git tracks a folder: answered as a file
        const folding = repo({ "c/z.txt": "1" });
        git(folding, "config", "core.ignoreCase", "true");
        return { dir, folding };
      });

      expect(statuses(folding, ["C"])).toEqual({ C: "tracked" }); // names fold, as the file answers do
      expect(statuses(dir, ["a", "c", "c/z.txt", "d", "e", "e/f", "gone", "file", "u.txt", "a-real"])).toEqual({
        a: "tracked",
        c: "tracked",
        "c/z.txt": "clean",
        d: "untracked",
        e: "tracked",
        "e/f": "tracked",
        gone: "tracked",
        file: "untracked",
        "u.txt": "untracked",
        "a-real": "untracked",
      });
    },
  );

  it("reads a case-sensitive index", () => {
    const { caseful, found } = kept(() => {
      const caseful = repo({ "a.txt": "one\n" });
      git(caseful, "config", "core.ignoreCase", "false");
      const blob = git(caseful, "rev-parse", ":a.txt");
      git(caseful, "rm", "-q", "--cached", "a.txt");
      git(caseful, "update-index", "--add", "--cacheinfo", `100644,${blob},A.txt`);

      const found = existsSync(join(caseful, "A.txt")) ? "clean" : "deleted";
      return { caseful, found };
    });
    expect(statuses(caseful, ["a.txt", "A.txt"])).toEqual({ "a.txt": "untracked", "A.txt": found });
  });

  it("reads a symlink made again, and a file now a symlink", () => {
    const links = kept(() => {
      const links = repo({ "a.txt": "one\n", "b.txt": "two\n", "t.txt": "a.txt" });
      unlinkSync(join(links, "t.txt"));
      symlinkSync("a.txt", join(links, "t.txt")); // a file now a link whose target is the file's content: another type
      git(links, "config", "core.fileMode", "false"); // a link's exec bit tells nothing then
      symlinkSync("a.txt", join(links, "l"));
      symlinkSync("a.txt", join(links, "m"));
      git(links, "add", "l", "m");
      git(links, "commit", "-qm", "links");
      for (const [name, target] of [
        ["l", "a.txt"],
        ["m", "b.txt"],
      ]) {
        unlinkSync(join(links, name));
        symlinkSync(target, join(links, name)); // a new link: its stat no longer the index's, its target the same length
      }
      return links;
    });

    expect(statuses(links, ["l", "m", "t.txt"])).toEqual(
      // a link over a link: git for Windows compares the target's length, which it reads by its readlink
      isWindows
        ? { l: "unknown", m: "unknown", "t.txt": "modified" }
        : { l: "clean", m: "modified", "t.txt": "modified" },
    );
  });

  it("answers deleted for tracked files under a folder that is now a symlink, unknown for an untracked one", () => {
    const dir = kept(() => {
      const dir = repo({ "a/x.txt": "one\n", "a/b/y.txt": "two\n", "kept/z.txt": "three\n" });
      renameSync(join(dir, "a"), join(dir, "moved"));
      writeFileSync(join(dir, "moved", "new.txt"), "x");
      symlinkSync("moved", join(dir, "a"), "dir");
      return dir;
    });

    const names = ["a/x.txt", "a/b/y.txt", "a/new.txt", "kept/z.txt", "moved/x.txt"];
    expect({
      deleted: git(dir, "diff", "--name-only", "--diff-filter=D").split("\n").sort(),
      answers: statuses(dir, names),
    }).toEqual({
      deleted: ["a/b/y.txt", "a/x.txt"],
      answers: {
        "a/x.txt": "deleted",
        "a/b/y.txt": "deleted",
        "a/new.txt": "unknown",
        "kept/z.txt": "clean",
        "moved/x.txt": "untracked",
      },
    });
  });

  it("answers the same for a work tree named through a symlink above it", () => {
    const link = kept(() => {
      const dir = repo({ "a/x.txt": "one\n", "b/y.txt": "two\n" });
      renameSync(join(dir, "b"), join(dir, "moved"));
      symlinkSync("moved", join(dir, "b"), "dir");
      const link = join(madeIn(TMP_DIR), `l${dirSeq++}`);
      symlinkSync(dir, link, "dir");
      return link;
    });

    expect(statuses(link, ["a/x.txt", "b/y.txt"])).toEqual({ "a/x.txt": "clean", "b/y.txt": "deleted" });
  });

  it("reads a global attributes file core.attributesFile names, under HOME or absolute", () => {
    const attributes = join(TMP_DIR, "attributes");
    writeFileSync(attributes, "*.txt filter=x\n");
    const attributed = repo({ "a.txt": "one\n" });
    writeFileSync(join(attributed, "a.txt"), "two more\n");
    const attributedAs = (value: string, env: Record<string, string | undefined>) => {
      git(attributed, "config", "core.attributesFile", value);
      return new GitRepository({ root: attributed, env, filters: false }).statusSync([join(attributed, "a.txt")])[0];
    };

    expect({
      home: attributedAs("~/attributes", GIT_ENV),
      noHome: attributedAs("~/attributes", { ...GIT_ENV, HOME: undefined, USERPROFILE: undefined }),
      absolute: attributedAs(attributes, GIT_ENV),
    }).toEqual({ home: "unknown", noHome: "unknown", absolute: "unknown" });
  });

  it("answers unknown for an index holding an extension git must not skip", () => {
    const later = kept(() => {
      const later = repo({ "a.txt": "one\n" });
      addIndexExtension(join(later, ".git", "index"), "zzzz");
      return later;
    });
    expect(statuses(later, ["a.txt"])).toEqual({ "a.txt": "unknown" });
  });

  it("answers unknown for an index it cannot read", () => {
    const broken = join(TMP_DIR, "broken");
    mkdirSync(broken);
    git(broken, "init", "-q");
    mkdirSync(join(broken, ".git", "index"));
    writeFileSync(join(broken, "a.txt"), "one\n");

    expect(statuses(realpathSync(broken), ["a.txt"])).toEqual({ "a.txt": "unknown" });
  });

  it.skipIf(isWindows)(
    "answers unknown for a kind it cannot read and an untracked FIFO git does not list, modified for a file git cannot open to tell, and tracked for a FIFO or socket where git tracks a folder",
    () => {
      const special = repo({ "fifo.txt": "one\n", "locked.txt": "one\n" });
      unlinkSync(join(special, "fifo.txt"));
      execFileSync("mkfifo", [join(special, "fifo.txt")]);
      execFileSync("mkfifo", [join(special, "pipe")]); // untracked: git lists no FIFO
      mkdirSync(join(special, "gone"));
      writeFileSync(join(special, "gone", "a.txt"), "one\n");
      git(special, "add", "gone/a.txt");
      git(special, "commit", "-qm", "gone");
      rmSync(join(special, "gone"), { recursive: true });
      execFileSync("mkfifo", [join(special, "gone")]); // a FIFO where git tracks a folder: as a path gone
      mkdirSync(join(special, "sock"));
      writeFileSync(join(special, "sock", "a.txt"), "one\n");
      git(special, "add", "sock/a.txt");
      git(special, "commit", "-qm", "sock");
      rmSync(join(special, "sock"), { recursive: true });
      // Unix sockets, bound by relative name (a socket path is capped near 104 bytes) and left by the exiting process.
      const bind =
        "for (const p of process.argv.slice(1)) require('net').createServer().listen(p); setTimeout(() => process.exit(0), 50)";
      execFileSync(process.execPath, ["-e", bind, "sock", "socket"], { cwd: special });
      writeFileSync(join(special, "locked.txt"), "two\n");
      chmodSync(join(special, "locked.txt"), 0o000);

      try {
        expect(statuses(special, ["fifo.txt", "pipe", "gone", "sock", "socket", "locked.txt"])).toEqual({
          "fifo.txt": "modified",
          pipe: "unknown",
          gone: "tracked",
          sock: "tracked",
          socket: "unknown",
          "locked.txt": "modified", // its stat moved, its size the same: git diff opens it to tell
        });
      } finally {
        chmodSync(join(special, "locked.txt"), 0o644);
      }
    },
  );

  it("reads attributes from a core.attributesFile relative to the work tree's top", () => {
    const relative = kept(() => {
      const relative = changed();
      writeFileSync(join(relative, "attrs"), FILTER);
      git(relative, "config", "core.attributesFile", "attrs"); // against the work tree's top, as core.excludesFile
      return relative;
    });

    expect(statuses(relative, ["a.txt"])).toEqual({ "a.txt": "unknown" });
  });

  it("reads attributes from .git/info/attributes", () => {
    const info = kept(() => {
      const info = changed();
      writeFileSync(join(info, ".git", "info", "attributes"), FILTER);
      return info;
    });

    expect(statuses(info, ["a.txt"])).toEqual({ "a.txt": "unknown" });
  });

  it("reads attributes from git/attributes under XDG_CONFIG_HOME", () => {
    const xdg = changed();
    const xdgEnv = { ...GIT_ENV, XDG_CONFIG_HOME: join(TMP_DIR, "xdg-attributes") };
    mkdirSync(join(xdgEnv.XDG_CONFIG_HOME, "git"), { recursive: true });
    writeFileSync(join(xdgEnv.XDG_CONFIG_HOME, "git", "attributes"), FILTER);

    const repository = new GitRepository({ root: xdg, env: xdgEnv, filters: false });
    expect(repository.statusSync([join(xdg, "a.txt")])).toEqual(["unknown"]);
  });

  it("reads a .gitattributes git keeps only in the index", () => {
    const indexOnly = kept(() => {
      const indexOnly = changed({ ".gitattributes": FILTER });
      git(indexOnly, "update-index", "--skip-worktree", ".gitattributes");
      unlinkSync(join(indexOnly, ".gitattributes"));
      return indexOnly;
    });

    expect(statuses(indexOnly, ["a.txt"])).toEqual({ "a.txt": "unknown" });
  });

  it("reads a folder's .gitattributes git keeps only in the index, the folder asked too", () => {
    const indexOnlySub = kept(() => {
      const indexOnlySub = repo({ "sub/a.txt": "one\n", "sub/.gitattributes": FILTER });
      git(indexOnlySub, "update-index", "--skip-worktree", "sub/.gitattributes");
      unlinkSync(join(indexOnlySub, "sub", ".gitattributes"));
      writeFileSync(join(indexOnlySub, "sub", "a.txt"), "two more\n");
      return indexOnlySub;
    });

    expect({
      indexOnlySub: statuses(indexOnlySub, ["sub/a.txt"]),
      indexOnlySubFolderFirst: statuses(indexOnlySub, ["sub", "sub/a.txt"]),
    }).toEqual({
      indexOnlySub: { "sub/a.txt": "unknown" },
      indexOnlySubFolderFirst: { sub: "tracked", "sub/a.txt": "unknown" }, // its folder asked too: the same answer
    });
  });

  it("answers modified for a changed file no attributes name", () => {
    expect(statuses(changed(), ["a.txt"])).toEqual({ "a.txt": "modified" });
  });

  it("follows core.checkStat minimal: trusts the size and mtime alone, and compares the whole stat without it", () => {
    const minimal = repo({ "a.txt": "one\n", "b.txt": "one\n" });
    git(minimal, "config", "core.checkStat", "minimal");
    for (const dir of [minimal]) {
      for (const name of ["a.txt", "b.txt"]) {
        unlinkSync(join(dir, name)); // a new inode and ctime, the size and mtime the index holds
        writeFileSync(join(dir, name), "two\n");
        utimesSync(join(dir, name), PAST, PAST);
      }
    }
    git(minimal, "config", "--unset", "core.checkStat");
    const fullStat = statuses(minimal, ["b.txt"]);
    git(minimal, "config", "core.checkStat", "Minimal"); // a word git reads in any letters

    expect({
      minimal: statuses(minimal, ["a.txt"]),
      fullStat,
    }).toEqual({
      minimal: { "a.txt": "clean" }, // git trusts the stat it compares, as git diff does
      fullStat: { "b.txt": isWindows ? "clean" : "modified" }, // Windows: the name keeps its creation time (tunneling)
    });
  });

  it("follows core.checkStat minimal with core.autocrlf: answers modified for another size", () => {
    const minimalCrlf = kept(() => {
      const minimalCrlf = repo({ "a.txt": "one\n" });
      git(minimalCrlf, "config", "core.autocrlf", "true");
      git(minimalCrlf, "config", "core.checkStat", "minimal");
      writeFileSync(join(minimalCrlf, "a.txt"), "two more\n"); // another size, the mtime the index holds
      utimesSync(join(minimalCrlf, "a.txt"), PAST, PAST);
      return minimalCrlf;
    });

    expect(statuses(minimalCrlf, ["a.txt"])).toEqual({ "a.txt": "modified" });
  });

  it("reads a repository's object format from its own config, not the global one", () => {
    const globalConfig = join(TMP_DIR, "global-sha256");
    writeFileSync(globalConfig, "[extensions]\n\tobjectFormat = sha256\n");
    const sha1 = kept(() => repo({ "a.txt": "one\n" }));

    expect(
      new GitRepository({ root: sha1, env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: globalConfig } }).statusSync([
        join(sha1, "a.txt"),
      ]),
    ).toEqual(["clean"]);
  });

  it("reads a repository's object format from its own config file, not one it includes", () => {
    const includedSha256 = kept(() => {
      const includedSha256 = repo({ "a.txt": "one\n" });
      writeFileSync(join(includedSha256, ".git", "format.inc"), "[extensions]\n\tobjectFormat = sha256\n");
      git(includedSha256, "config", "include.path", "format.inc"); // git reads extensions from the repository's own file
      return includedSha256;
    });

    expect(statuses(includedSha256, ["a.txt"])).toEqual({ "a.txt": "clean" });
  });

  it("reads a repository's object format from its own config, not its config.worktree", () => {
    const worktreeSha256 = kept(() => {
      const worktreeSha256 = repo({ "a.txt": "one\n" });
      git(worktreeSha256, "config", "extensions.worktreeConfig", "true");
      writeFileSync(join(worktreeSha256, ".git", "config.worktree"), "[extensions]\n\tobjectFormat = sha256\n");
      return worktreeSha256;
    });

    expect(statuses(worktreeSha256, ["a.txt"])).toEqual({ "a.txt": "clean" });
  });

  it("takes extensions only under a core.repositoryformatversion of the repository's own file, wherever it stands, as git", () => {
    const VERSION = "[core]\nrepositoryformatversion = 0\n";
    const globalConfig = join(TMP_DIR, "versioned");
    writeFileSync(globalConfig, VERSION);
    writeFileSync(join(TMP_DIR, "empty"), "");
    const env = { ...GIT_ENV, GIT_CONFIG_GLOBAL: globalConfig };
    const answers = [
      "",
      "[include]\npath = ../../versioned\n",
      VERSION,
      `[include]\npath = ../../empty\n${VERSION}`,
    ].map((lines) => {
      const dir = repo({ "a.txt": "one\n" });
      git(dir, "config", "--unset", "core.repositoryformatversion");
      const config = join(dir, ".git", "config");
      const sha256 = lines.includes(VERSION) ? "" : "objectFormat = sha256\n"; // git opens no version 0 that names one
      writeFileSync(config, `${readFileSync(config, "utf8")}[extensions]\nworktreeConfig = true\n${sha256}${lines}`);
      writeFileSync(join(dir, ".git", "config.worktree"), "[core]\n\tattributesFile = .git/own\n");
      writeFileSync(join(dir, ".git", "own"), "a.txt filter=x\n");
      writeFileSync(join(dir, "a.txt"), "two\n");
      const file = join(dir, "a.txt");
      const options = { root: dir, env };
      const said = runGit(dir, ["check-attr", "filter", "a.txt"], { env }).toString();
      return {
        git: said.trim(),
        status: new GitRepository({ ...options, filters: false }).statusSync([file]),
        attribute: new GitRepository(options).attributeSync([file], "filter"),
      };
    });

    const without = { git: "a.txt: filter: unspecified", status: ["modified"], attribute: ["unspecified"] };
    const taken = { git: "a.txt: filter: x", status: ["unknown"], attribute: ["x"] };
    expect(answers).toEqual([without, without, taken, taken]);
  });

  it("reads a repository's object format from [extensions] alone", () => {
    const otherSectionSha256 = kept(() => {
      const otherSectionSha256 = repo({ "a.txt": "one\n" }); // objectFormat outside [extensions]: git reads SHA-1
      writeFileSync(
        join(otherSectionSha256, ".git", "config"),
        `${readFileSync(join(otherSectionSha256, ".git", "config"), "utf8")}[extensions "sub"]\n\tobjectFormat = sha256\n[other]\n\tobjectFormat = sha256\n`,
      );
      return otherSectionSha256;
    });

    expect(statuses(otherSectionSha256, ["a.txt"])).toEqual({ "a.txt": "clean" });
  });

  it("follows a global extensions.worktreeConfig: reads no config.worktree", () => {
    const globalWorktreeConfig = join(TMP_DIR, "global-worktree-config");
    // A global extensions.worktreeConfig: git reads no config.worktree
    writeFileSync(globalWorktreeConfig, "[extensions]\n\tworktreeConfig = true\n");
    const worktreeMode = kept(() => {
      const worktreeMode = repo({ "a.txt": "one\n" });
      writeFileSync(join(worktreeMode, ".git", "config.worktree"), "[core]\n\tfileMode = false\n");
      chmodSync(join(worktreeMode, "a.txt"), 0o755);
      return worktreeMode;
    });

    expect(
      new GitRepository({
        root: worktreeMode,
        env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: globalWorktreeConfig },
      }).statusSync([join(worktreeMode, "a.txt")]),
    ).toEqual([isWindows ? "clean" : "modified"]); // Windows: git init sets core.fileMode false
  });

  it.runIf(isWindows)("reads a junction as git for Windows does, a folder, and a symlink to a folder as a link", () => {
    const dir = repo({ "real/x.txt": "1", "was-file": "1", "was-file2": "1" });
    const junction = (name: string) => execFileSync("cmd.exe", ["/c", "mklink", "/J", name, "real"], { cwd: dir });
    junction("j");
    symlinkSync("real", join(dir, "s"), "dir");
    unlinkSync(join(dir, "was-file"));
    junction("was-file");
    unlinkSync(join(dir, "was-file2"));
    symlinkSync("real", join(dir, "was-file2"), "dir");

    // git ls-files --others lists j/x.txt and s; git diff-files: D was-file, T was-file2
    expect(statuses(dir, ["j", "j/x.txt", "s", "was-file", "was-file2"])).toEqual({
      j: "unknown",
      "j/x.txt": "untracked",
      s: "untracked",
      "was-file": "deleted",
      "was-file2": "modified",
    });
  });

  it("answers unknown for what git ls-files --others does not list, a pruned worktree, and a file it cannot stat; absent where nothing is", () => {
    const dir = repo({ "a.txt": "one\n", "locked/b.txt": "one\n" });
    mkdirSync(join(dir, "n"));
    git(join(dir, "n"), "init", "-q");
    writeFileSync(join(dir, "n", "x.txt"), "one\n");
    writeFileSync(join(dir, "new.txt"), "one\n");
    mkdirSync(join(dir, "real"));
    writeFileSync(join(dir, "real", "x.txt"), "one\n");
    symlinkSync("real", join(dir, "link"));
    chmodSync(join(dir, "locked"), 0o000);

    // a submodule not checked out (no .git in its folder), a file written there
    git(dir, "update-index", "--add", "--cacheinfo", `160000,${git(dir, "rev-parse", "HEAD")},mod`);
    mkdirSync(join(dir, "mod"));
    writeFileSync(join(dir, "mod", "x.txt"), "one\n");

    const worktree = join(TMP_DIR, "worktree");
    git(dir, "worktree", "add", "-q", worktree);

    const pruned = join(TMP_DIR, "pruned");
    mkdirSync(pruned);
    writeFileSync(join(pruned, ".git"), "gitdir: /nonexistent/worktree\n");
    writeFileSync(join(pruned, "a.txt"), "one\n");

    try {
      expect({
        dir: statuses(dir, [
          "new.txt",
          "gone.txt",
          "n",
          "n/x.txt",
          "locked/b.txt",
          ".git/config",
          "link/x.txt",
          "link",
          "mod/x.txt",
        ]),
        pruned: statuses(realpathSync(pruned), ["a.txt"]),
        worktree: statuses(realpathSync(worktree), [".git", "a.txt"]),
      }).toEqual({
        dir: {
          "new.txt": "untracked",
          "gone.txt": "absent",
          n: "untracked", // git status lists the folder of a repository, nothing in it
          "n/x.txt": "unknown",
          "locked/b.txt": isWindows ? "clean" : "unknown", // Windows: chmod leaves the folder readable
          ".git/config": "unknown",
          "link/x.txt": "unknown",
          link: "untracked",
          "mod/x.txt": "unknown",
        },
        pruned: { "a.txt": "unknown" },
        worktree: { ".git": "unknown", "a.txt": "clean" }, // its .git a file: git lists none
      });
    } finally {
      chmodSync(join(dir, "locked"), 0o755);
    }
  });

  it("answers ignored, when asked, for an untracked file the rules leave out, as git status --ignored and check-ignore", async () => {
    const { dir, names } = kept(() => {
      const dir = repo({ "kept.txt": "1" });
      const names = layRules(dir);
      git(dir, "config", "core.ignoreCase", "false");
      return { dir, names };
    });
    const plain = statuses(dir, names);
    const answers = statuses(dir, names, { ignored: true });
    const paths = [...names, "a.log"].map((name) => join(dir, name));

    expect({
      answers,
      async: await new GitRepository({ root: join(dir, "src"), env: GIT_ENV }).status(paths, { ignored: true }),
      git: gitRules(dir, names),
      off: statuses(dir, names, { ignored: false }),
    }).toEqual({
      answers: {
        "t.log": "clean",
        "changed.log": "modified",
        "out/t.js": "clean",
        ".gitignore": "untracked",
        "src/.gitignore": "untracked",
        "out/.gitignore": "ignored",
        "linked/rules": "untracked",
        "global-rules": "untracked",
        "a.log": "ignored",
        "keep.log": "untracked",
        "UPPER.LOG": "untracked",
        "a.txt": "untracked",
        "anchored.txt": "ignored",
        "folder-only": "untracked",
        "deep/x.txt": "ignored",
        "deep/1/2/x.txt": "ignored",
        "by-global.txt": "ignored",
        "by-exclude.txt": "ignored",
        "by-exclude-kept.txt": "untracked",
        "out/new.js": "ignored",
        "out/back.js": "ignored",
        "out/again.js": "ignored",
        "out/sub/x.ts": "ignored",
        "src/a.log": "ignored",
        "src/again.log": "untracked",
        "src/b.gen": "ignored",
        "src/only.txt": "ignored",
        "src/anchored.txt": "untracked",
        "src/sub/again.log": "untracked",
        "src/sub/only.txt": "untracked",
        "src/folder-only/in.txt": "ignored",
        "linked/a.skip": "untracked",
        "linked/.gitignore": "untracked",
        "linked/folder-only": "untracked",
        "link.log": "ignored",
        "out/sub": "ignored",
        "none.log": "absent",
      },
      async: [...Object.values(answers), "ignored"],
      git: Object.fromEntries(Object.entries(answers).filter(([, state]) => /^(?:ignored|untracked)$/.test(state))),
      off: plain,
    });
    expect(plain).toEqual(
      Object.fromEntries(names.map((name) => [name, answers[name] === "ignored" ? "untracked" : answers[name]])),
    );
  });

  it.each(["sha1", "sha256"])("tells a touched file from its %s blob whatever its size", (format) => {
    const dir = repo({ "a.txt": "1" }, [`--object-format=${format}`]);
    // Every length of a last block, one and two blocks of padding; reads of 64 KiB, of 65,525 ending with a block.
    const sizes = [...Array.from({ length: 200 }, (_, size) => size), 65_525, 65_536, 65_537, 131_072, 200_001];
    const names = sizes.map((size) => {
      const bytes = Buffer.from(Array.from({ length: size }, (_, i) => ((i * 2_654_435_761) >>> 24) ^ (size & 255)));
      writeFileSync(join(dir, `f${size}`), bytes);
      return `f${size}`;
    });
    git(dir, "-c", "core.bigFileThreshold=1", "add", "-A"); // into one pack: only their ids are compared
    const touch = () => names.forEach((name) => utimesSync(join(dir, name), PAST, PAST));
    touch();
    expect(statuses(dir, names)).toEqual(Object.fromEntries(names.map((name) => [name, "clean"])));
    for (const name of names.slice(1)) {
      const bytes = readFileSync(join(dir, name));
      bytes[bytes.length - 1]! ^= 1;
      writeFileSync(join(dir, name), bytes);
    }
    touch();
    expect(statuses(dir, names)).toEqual(
      Object.fromEntries(names.map((name) => [name, name === "f0" ? "clean" : "modified"])),
    );
  });

  it.each<[string, () => string, noIndex?: true]>([
    ["a SHA-256 repository", () => repo({ "kept.txt": "1" }, ["--object-format=sha256"])],
    [
      "a linked worktree",
      () => {
        git(repo({ "kept.txt": "1" }), "worktree", "add", "-q", join(TMP_DIR, "linked"));
        return realpathSync(join(TMP_DIR, "linked"));
      },
    ],
    [
      "a bare repository's worktree",
      () => {
        git(TMP_DIR, "clone", "-q", "--bare", repo({ "kept.txt": "1" }), "bare.git");
        git(join(TMP_DIR, "bare.git"), "worktree", "add", "-q", join(TMP_DIR, "of-bare"), "main");
        return realpathSync(join(TMP_DIR, "of-bare"));
      },
    ],
    [
      "a submodule",
      () => {
        const outer = repo({ "a.txt": "1" });
        writeFileSync(join(outer, ".gitignore"), "*\n"); // the outer repository's rules judge no file of it
        git(outer, "submodule", "--quiet", "add", "-f", repo({ "kept.txt": "1" }), "sub");
        return join(outer, "sub");
      },
    ],
    ["a repository with no index", () => repo({ "kept.txt": "1" }), true],
    [
      "a case-folding repository",
      () => {
        const dir = repo({ "kept.txt": "1" });
        git(dir, "config", "core.ignoreCase", "true");
        return dir;
      },
    ],
  ])("tells ignored from untracked as git does in %s", (_, make, noIndex) => {
    const dir = make();
    const names = layRules(dir);
    if (noIndex) {
      rmSync(join(dir, ".git", "index")); // what laying the rules added goes too
    }
    const says = gitRules(dir, names);
    const answers = statuses(dir, names, { ignored: true });

    expect(Object.values(says)).toContain("ignored");
    expect(answers).toEqual({ ...statuses(dir, names), ...says });
  });

  it("compares in a sparse checkout a file on disk outside it, unless git is told to expect files there", () => {
    const names = ["in/f.txt", "out/changed.txt", "out/same.txt", "out/gone.txt", "far/gone.txt"];
    const dir = repo(Object.fromEntries(names.map((name) => [name, "one\n"])));
    git(dir, "sparse-checkout", "set", "--cone", "--no-sparse-index", "in");
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "out", "changed.txt"), "two\n");
    writeFileSync(join(dir, "out", "same.txt"), "one\n");
    const clean = Object.fromEntries(names.map((name) => [name, "clean"]));

    // Without optional locks git does not save the marks it drops.
    const gitSays = (): string => git(dir, "--no-optional-locks", "status", "--porcelain");

    expect(gitSays()).toBe("M out/changed.txt");
    expect(statuses(dir, names)).toEqual({ ...clean, "out/changed.txt": "modified" });

    git(dir, "config", "sparse.expectFilesOutsideOfPatterns", "true");
    expect(gitSays()).toBe("");
    expect(statuses(dir, names)).toEqual(clean);
  });

  it("tells ignored from untracked as git does over a split index and one of version 4", () => {
    const dir = repo({ "kept.txt": "1" });
    const names = layRules(dir);
    const says = gitRules(dir, names);
    const tracked = statuses(dir, names);

    for (const to of ["--split-index", "--index-version=4"]) {
      git(dir, "update-index", to);
      expect([to, statuses(dir, names, { ignored: true })]).toEqual([to, { ...tracked, ...says }]);
    }
  });

  it("answers as git, asked for ignored, below a folder whose .gitignore git reads from the index", () => {
    const { dir, names } = kept(() => {
      const dir = repo({ "in/a.txt": "1", "out/.gitignore": "*.gen\n", "out/sub/a.txt": "1" });
      git(dir, "update-index", "--skip-worktree", "out/.gitignore");
      rmSync(join(dir, "out", ".gitignore"));
      const names = ["in/b.gen", "out/b.gen", "out/sub/b.gen", "out/sub/b.txt"];
      for (const name of names) {
        writeFileSync(join(dir, name), "1");
      }
      return { dir, names };
    });

    expect({
      git: gitRules(dir, names),
      answers: statuses(dir, [...names, "out/.gitignore", "out/sub/a.txt"], { ignored: true }),
    }).toEqual({
      git: {
        "in/b.gen": "untracked",
        "out/b.gen": "ignored",
        "out/sub/b.gen": "ignored",
        "out/sub/b.txt": "untracked",
      },
      answers: {
        "in/b.gen": "untracked",
        "out/b.gen": "ignored",
        "out/sub/b.gen": "ignored",
        "out/sub/b.txt": "untracked",
        "out/.gitignore": "clean",
        "out/sub/a.txt": "clean",
      },
    });
  });

  it("answers unknown for an untracked file, asked for ignored, where only git can tell the rules", () => {
    const names = ["a.log", "a.txt", "t.log"];
    const make = (...config: string[][]) => {
      const dir = repo({ "t.log": "1", "a.txt": "1" });
      git(dir, "rm", "-q", "--cached", "a.txt");
      writeFileSync(join(dir, "a.log"), "1");
      writeFileSync(join(dir, ".git", "info", "exclude"), "*.log\n");
      for (const each of config) {
        git(dir, "config", ...each);
      }
      return dir;
    };
    writeFileSync(join(TMP_DIR, "by-env"), "*.txt\n");
    const env = (...pairs: [key: string, value: string][]) => ({
      ...GIT_ENV,
      GIT_CONFIG_COUNT: `${pairs.length}`,
      ...Object.fromEntries(
        pairs.flatMap(([key, value], i) => [
          [`GIT_CONFIG_KEY_${i}`, key],
          [`GIT_CONFIG_VALUE_${i}`, value],
        ]),
      ),
    });
    const told = { "a.log": "ignored", "a.txt": "untracked", "t.log": "clean" };
    const none = { "a.log": "unknown", "a.txt": "unknown", "t.log": "unknown" };
    // `rules`: they alone are untold, which counts where ignored files are asked for
    const ask = (dir: string, options: GitStatusOptions & GitRepositoryOptions = {}, rules = false) => {
      const answer = statuses(dir, names, { ...options, ignored: true });
      const nothing = answer["t.log"] === "unknown" && !rules;
      expect(statuses(dir, names, options)).toEqual(nothing ? none : { ...told, "a.log": "untracked" });
      return answer;
    };
    const raw = (text: string) => {
      const dir = make();
      appendFileSync(join(dir, ".git", "config"), text);
      return dir;
    };
    const noHome = { ...GIT_ENV, HOME: undefined, USERPROFILE: undefined, HOMEDRIVE: undefined, HOMEPATH: undefined };
    const refused: [dir: string, env: NodeJS.ProcessEnv][] = [
      [raw("[core]\n\texcludesFile\n"), GIT_ENV],
      [raw("[core]\n\tignoreCase = maybe\n"), GIT_ENV],
      [make(["core.excludesFile", "~/rules"]), noHome],
    ];
    const headless = make();
    const plain = make();
    rmSync(join(headless, ".git", "HEAD")); // no git directory now: git looks further up
    const byEnv = env(["color.ui", "never"], ["Core.excludesFile", join(TMP_DIR, "by-env")]);

    expect(gitRules(plain, names, byEnv)).toEqual({ "a.log": "ignored", "a.txt": "ignored" });
    expect(refused.map(([dir, with_]) => askGitSync(dir, ["status"], { env: with_ }).code)).toEqual([128, 128, 128]);
    expect({
      refused: refused.map(([dir, with_], i) => ask(dir, { env: with_ }, i !== 1)),
      optionalNoHome: ask(make(["core.excludesFile", ":(optional)~/rules"]), { env: noHome }, true),
      told: ask(plain),
      otherEnv: ask(plain, { env: env(["color.ui", "never"]) }),
      byEnv: ask(plain, { env: byEnv }),
      byCommandLine: ask(plain, { env: { ...GIT_ENV, GIT_CONFIG_PARAMETERS: "'core.excludesFile'='/x'" } }),
      otherHome: ask(make(["core.excludesFile", "~nobody/rules"]), {}, isWindows),
      laterFormat: ask(make(["core.repositoryFormatVersion", "1"], ["extensions.later", "true"])),
      bare: ask(make(["core.bare", "true"])),
      elsewhere: ask(make(["core.worktree", "../../gone"])),
      headless: ask(headless),
    }).toEqual({
      refused: [none, none, none],
      optionalNoHome: none,
      told,
      otherEnv: told,
      byEnv: { ...told, "a.txt": "ignored" },
      byCommandLine: told,
      otherHome: isWindows ? none : told,
      laterFormat: none,
      bare: none,
      elsewhere: none,
      headless: none,
    });
  });

  it.skipIf(isWindows)(
    "answers unknown for every file, tracked ones too, where git fails on the config or only git can tell it whole",
    () => {
      const off = join(TMP_DIR, "mode-off");
      writeFileSync(off, "[core]\n\tfileMode = false\n");
      const link = join(TMP_DIR, "link");
      const global = join(TMP_DIR, "global");
      const env = { ...GIT_ENV, GIT_CONFIG_GLOBAL: global, PWD: link };
      const names = ["run.sh", "a.log", "a.txt"];
      const dir = repo({ "run.sh": "1" });
      git(dir, "config", "--unset", "core.fileMode");
      chmodSync(join(dir, "run.sh"), 0o755);
      writeFileSync(join(dir, ".git", "info", "exclude"), "*.log\n");
      writeFileSync(join(dir, "a.log"), "1");
      writeFileSync(join(dir, "a.txt"), "1");
      symlinkSync(dir, link);

      const asked = (config: string) => {
        writeFileSync(global, config);
        const says = askGitSync(link, ["status", "--porcelain", "--ignored"], { env });
        return {
          git: says.code === 0 ? says.out.toString() : says.code,
          off: statuses(link, names, { env }),
          on: statuses(link, names, { env, ignored: true }),
        };
      };
      const none = { "run.sh": "unknown", "a.log": "unknown", "a.txt": "unknown" };
      const status = "?? a.txt\n!! a.log\n";
      const modeOff = {
        git: status,
        off: { "run.sh": "clean", "a.log": "untracked", "a.txt": "untracked" },
        on: { "run.sh": "clean", "a.log": "ignored", "a.txt": "untracked" },
      };

      expect({
        modeOn: asked(""),
        byLink: asked(`[includeIf "gitdir:${link}/"]\n\tpath = ${off}\n`),
        otherHome: asked("[include]\n\tpath = ~nobody/none\n[core]\n\tfileMode = false\n"),
        byPrefix: asked("[include]\n\tpath = %(prefix)/none\n[core]\n\tfileMode = false\n"),
        noEndQuote: asked('[core]\n\teditor = "x\n\tfileMode = false\n'),
      }).toEqual({
        modeOn: {
          git: ` M run.sh\n${status}`,
          off: { "run.sh": "modified", "a.log": "untracked", "a.txt": "untracked" },
          on: { "run.sh": "modified", "a.log": "ignored", "a.txt": "untracked" },
        },
        byLink: modeOff,
        otherHome: modeOff,
        byPrefix: modeOff,
        noEndQuote: { git: 128, off: none, on: none },
      });
    },
  );

  it("answers ignored, as git for macOS composes it, for a non-ASCII name under core.precomposeUnicode with no index", () => {
    const dir = join(madeIn(TMP_DIR), `r${dirSeq++}`);
    mkdirSync(dir);
    git(dir, "init", "-q");
    git(dir, "config", "core.precomposeUnicode", "true");
    const composed = `${String.fromCharCode(0xe9)}.txt`;
    const decomposed = composed.normalize("NFD"); // the rule names it only once git composes it
    writeFileSync(join(dir, ".gitignore"), `${composed}\n`);
    writeFileSync(join(dir, decomposed), "1");

    expect(statuses(realpathSync(dir), [decomposed, ".gitignore"], { ignored: true })).toEqual({
      [decomposed]: process.platform === "darwin" ? "ignored" : "untracked", // git: !! é.txt; elsewhere none composes
      ".gitignore": "untracked",
    });
  });
});
