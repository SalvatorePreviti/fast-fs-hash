import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { GitChangesOptions, GitUntrackedMode } from "fast-fs-hash";
import { GitRepository, GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vite-plus/test";

import { FORMATS } from "./_git-cases";
import { gitIs } from "./_git-version";
import { keeper, madeIn } from "./_kept";
import { KeptGit } from "./_kept-git";
import { readGit, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const TMP_DIR = tmpRoot("git-changes");
const isWindows = process.platform === "win32";
const MODES: readonly GitUntrackedMode[] = ["all", "normal", "no"];

const ENV: Record<string, string | undefined> = { ...process.env };
for (const name of Object.keys(ENV)) {
  if (name.startsWith("GIT_")) {
    ENV[name] = undefined;
  }
}
Object.assign(ENV, {
  HOME: TMP_DIR,
  XDG_CONFIG_HOME: join(TMP_DIR, "xdg"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_OPTIONAL_LOCKS: "0", // git status would write the index, and with it which files it trusts
});

const git = (cwd: string, args: readonly string[], input?: string | Buffer) => runGit(cwd, args, { env: ENV, input });

const { kept, next, shared, copied, keepAnswers, answers } = keeper(import.meta.filename);
const keptGit = new KeptGit(TMP_DIR, answers);
let seq = 0;

function init(...args: readonly string[]): string {
  const dir = join(madeIn(TMP_DIR), `r${seq++}`);
  mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main", ...args]);
  return realpathSync(dir);
}

/** A kept repository of `format`, of the row that runs, that `change` made ready. */
const made = (format: readonly string[], change: (dir: string) => void): string =>
  kept(() => {
    const dir = init(...format);
    change(dir);
    return dir;
  });

function put(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function remove(dir: string, ...names: readonly string[]): void {
  for (const name of names) {
    rmSync(join(dir, name), { recursive: true });
  }
}

function commitAll(dir: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "c"]);
}

const lines = (list: Buffer | null) => list && list.toString().split("\0");

/** What git prints for the same options, an item per entry and an empty one, kept where `dir` is a kept fixture. Not
 *  through `git -c`, which would hand the commands git status runs a config of their own, so not by runGit. */
function printed(
  dir: string,
  { untracked = "normal", folders = [], ignoreSubmodules }: GitChangesOptions = {},
  env = ENV,
): string[] {
  const args = ["--literal-pathspecs", "status", "--porcelain", "-z", "--no-renames", `--untracked-files=${untracked}`];
  const submodules = ignoreSubmodules === undefined ? [] : [`--ignore-submodules=${ignoreSubmodules}`];
  const all = [...args, ...submodules, "--", ...folders];
  return lines(answers(dir) === undefined ? readGit(dir, all, { env }) : keptGit.run(dir, all, undefined, env))!;
}

const changed = (dir: string, options?: GitChangesOptions, env = ENV) =>
  lines(new GitRepository({ root: dir, env, filters: true }).changesSync(options));

/** ENV and the config `key` = `value` set in it: counted, or as `git -c` hands it on. */
const configured = (key: string, value: string, parameters = false): typeof ENV =>
  parameters
    ? { ...ENV, GIT_CONFIG_PARAMETERS: `'${key}'='${value}'` }
    : { ...ENV, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: value };

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

describe.each(FORMATS)("GitRepository.changes: %s", (name, format) => {
  describe("a work tree with every kind of change", () => {
    let dir: string;

    beforeAll(() => {
      dir = shared(`changes ${name}`, () => {
        const dir = init(...format);
        const files: Record<string, string> = {
          ".gitattributes": "*.crlf text\n",
          ".gitignore": "*.log\nignored/\n",
          a: "a\n",
          "a.c": "a.c\n",
          "Case/A.txt": "a\n",
          "conflict/both-deleted": "1\n",
          "deep/1/2/3/same": "same\n",
          "deep/1/2/3/worked": "1\n",
          "eol.crlf": "1\n2\n",
          "gone/only": "1\n",
          "h\u{e9}/e\u{301}": "1\n",
          mode: "1\n",
          "rules/.gitignore": "!kept.log\n*.tmp\n",
          "rules/below/x": "1\n",
          "same-size": "1\n",
          staged: "1\n",
          "staged-and-worked": "1\n",
          "staged-gone": "1\n",
          "staged-gone-back": "1\n",
          "staged-mode": "1\n",
          "staged-then-gone": "1\n",
          "swapped/old": "1\n",
          "swapped/same": "1\n",
          "unchecked/assumed": "1\n",
          "unchecked/skipped": "1\n",
          "under/becomes-file/x": "x\n",
          "becomes-folder": "file\n",
          "under/becomes-link/x": "x\n",
        };
        const many = Array.from({ length: 700 }, (_, i) => `many/${i % 30}/${i}`).sort();
        many.forEach((name, i) => {
          files[name] = `${i % 7}\n`; // unlike those beside it in the index
        });
        put(dir, files);
        if (!isWindows) {
          put(dir, { 'with space/"quote"\ttab': "1\n" });
          symlinkSync("a", join(dir, "link"));
          symlinkSync("a", join(dir, "link-to-file"));
          symlinkSync("a", join(dir, "link-to-staged-file"));
        }
        commitAll(dir);

        remove(dir, "a", "staged-gone", "staged-gone-back");
        put(dir, {
          "a/b": "b\n",
          "many/7/new": "1\n",
          "new-staged": "1\n",
          "new-staged-and-worked": "1\n",
          "new-staged-then-gone": "1\n",
          staged: "2\n",
          "staged-and-worked": "2\n",
          "staged-then-gone": "2\n",
        });
        if (!isWindows) {
          chmodSync(join(dir, "staged-mode"), 0o755);
          remove(dir, "link-to-staged-file");
          put(dir, { "link-to-staged-file": "a" });
        }
        git(dir, ["add", "-A"]);

        // What no change on disk makes: each set of an unmerged entry's stages, an entry with no content yet, the flags
        const blob = git(dir, ["hash-object", "-w", "--stdin"], "conflict\n").toString().trim();
        let index = `0 ${"0".repeat(blob.length)}\tconflict/both-deleted\n`;
        for (const [name, stages] of Object.entries({
          "conflict/both-deleted": [1],
          "conflict/added-by-us": [2],
          "conflict/deleted-by-them": [1, 2],
          "conflict/added-by-them": [3],
          "conflict/deleted-by-us": [1, 3],
          "conflict/both-added": [2, 3],
          "conflict/both-changed": [1, 2, 3],
          "conflict-swapped/old": [1, 2, 3],
        })) {
          index += stages.map((stage) => `100644 ${blob} ${stage}\t${name}\n`).join("");
        }
        git(dir, ["update-index", "--index-info"], index);
        put(dir, { intended: "1\n", "intended-gone/x": "1\n" });
        git(dir, ["rm", "-q", "--cached", "deep/1/2/3/same"]);
        git(dir, ["add", "-N", "intended", "intended-gone/x", "deep/1/2/3/same"]);
        git(dir, ["update-index", "--assume-unchanged", "unchecked/assumed"]);
        git(dir, ["update-index", "--skip-worktree", "unchecked/skipped"]);

        remove(
          dir,
          "gone/only",
          "intended-gone/x",
          "many/3/33",
          "many/4/34",
          "new-staged-then-gone",
          "staged-then-gone",
          "unchecked/skipped",
          "under/becomes-file",
          "becomes-folder",
        );
        renameSync(join(dir, "Case/A.txt"), join(dir, "Case/a.txt"));
        put(dir, {
          "a.log": "1\n",
          "conflict/both-changed": "1\n",
          "conflict/new": "1\n",
          "conflict-swapped/new": "1\n",
          "deep/1/2/3/worked": "2\n",
          "eol.crlf": "1\n3\n",
          "ignored/x": "1\n",
          "many/4/new": "1\n",
          "many/9/699": "another\n",
          "new-": "1\n",
          "new-empty-beside/x": "1\n",
          "new-ignored/a.log": "1\n",
          "new-ignored/ignored/x": "1\n",
          "new-mixed/1/a.log": "1\n",
          "new-mixed/2/another": "1\n",
          "new-mixed/2/file": "1\n",
          "new-staged-and-worked": "2\n",
          "new.file": "1\n",
          "new/1/2/file": "1\n",
          "new/a.log": "1\n",
          "rules/below/a.log": "1\n",
          "rules/below/a.tmp": "1\n",
          "rules/below/kept.log": "1\n",
          "same-size": "2\n",
          "staged-and-worked": "3\n",
          "staged-gone-back": "1\n",
          "unchecked/assumed": "another\n",
          "unchecked/new": "1\n",
          "under/becomes-file": "1\n",
          "becomes-folder/in/side": "1\n",
        });
        renameSync(join(dir, "swapped/old"), join(dir, "swapped/new"));
        mkdirSync(join(dir, "empty/1/2"), { recursive: true });
        mkdirSync(join(dir, "new-empty-beside/empty"));
        for (const name of ["nested", "new-nested/in"]) {
          mkdirSync(join(dir, name, ".git/objects"), { recursive: true });
          mkdirSync(join(dir, name, ".git/refs"));
          put(dir, { [`${name}/.git/HEAD`]: "ref: refs/heads/main\n", [`${name}/x`]: "1\n" });
        }
        if (!isWindows) {
          chmodSync(join(dir, "mode"), 0o755);
          remove(dir, "under/becomes-link", "link", "link-to-file");
          symlinkSync("../deep", join(dir, "under/becomes-link"));
          symlinkSync("b", join(dir, "link"));
          symlinkSync("deep", join(dir, "new-link"));
          put(dir, { "link-to-file": "a" });
        }
        // What git status reads for its other formats, and what its flags overrule
        appendFileSync(
          join(dir, ".git/config"),
          "[status]\n\tshort\n\tbranch\n\tshowStash\n\trenames = copies\n\trelativePaths\n\tshowUntrackedFiles = no\n",
        );
        return dir;
      });
    });

    it.each(MODES)("prints what git status does with untracked files: %s", async (untracked) => {
      const expected = printed(dir, { untracked });
      const pairs = [" M", " D", " A", "M ", "A ", "D ", "MM", "AM", "AD", "MD", "DA"];
      pairs.push("DD", "AU", "UD", "UA", "DU", "AA", "UU");
      if (!isWindows) {
        pairs.push(" T", "T ");
      }
      if (untracked !== "no") {
        pairs.push("??");
      }
      const missing = pairs.filter((pair) => !expected.some((entry) => entry.startsWith(pair)));
      expect(missing, "pairs of letters the work tree does not show").toEqual([]);

      const repository = new GitRepository({ root: dir, env: ENV });
      expect(lines(repository.changesSync({ untracked }))).toEqual(expected);
      expect(lines(await repository.changes({ untracked }))).toEqual(expected);
      expect(changed(join(dir, "deep/1"), { untracked })).toEqual(expected);
    });

    it.skipIf(isWindows).each([
      ["core.fileMode", "false"],
      ["core.excludesFile", "~/names"],
    ])("follows %s = %s of the environment", (key, value) => {
      writeFileSync(join(TMP_DIR, "names"), "new.file\nnew-mixed\n");
      const before = printed(dir);
      for (const env of [configured(key, value), configured(key, value, true)]) {
        const expected = printed(dir, {}, env);
        expect(expected).not.toEqual(before);
        expect(changed(dir, {}, env)).toEqual(expected);
      }
    });

    it.each<[folders: string[], untracked?: GitUntrackedMode]>([
      [["deep", "many/7", "swapped", "staged"]],
      [["a", "becomes-folder", "conflict/"], "all"],
      [["new/1"]],
      [["new"], "all"],
      [["new-ignored", "new-mixed", "new-nested", "empty"]],
      [["many", "unchecked"], "no"],
      [["no/such", "staged/", "new.file"]],
    ])("compares only the folders %j", (folders, untracked) => {
      const options = { folders, untracked };
      expect(changed(dir, options)).toEqual(printed(dir, options));
    });

    it("lists what an ignore rule matches after the untracked files, a folder as one", () => {
      const status = ["status", "--porcelain", "-z", "--no-renames", "--ignored=matching"];
      const ignored = [
        "a.log",
        "ignored/",
        "new-ignored/a.log",
        "new-ignored/ignored/",
        "new-mixed/1/a.log",
        "new/a.log",
      ];
      ignored.push("rules/below/a.log", "rules/below/a.tmp");
      for (const untracked of ["all", "normal"] as const) {
        const says = [...printed(dir, { untracked }).slice(0, -1), ...ignored.map((name) => `!! ${name}`), ""];
        expect(lines(git(dir, [...status, `--untracked-files=${untracked}`]))).toEqual(says);
        expect(changed(dir, { ignored: true, untracked })).toEqual(says);
        const renaming = status.filter((arg) => arg !== "--no-renames");
        const renamed = lines(git(dir, [...renaming, `--untracked-files=${untracked}`]))!;
        expect(renamed.join("\n"), "a renamed file").toMatch(/^R /m);
        expect(changed(dir, { ignored: true, renames: true, untracked })).toEqual(renamed);
      }
      expect(() => git(dir, [...status, "--untracked-files=no"])).toThrow("Unsupported combination");
      expect(changed(dir, { ignored: true, untracked: "no" })).toBeNull();
    });

    it("lists no untracked folder that holds no untracked file, and nothing for no folders", () => {
      const list = changed(dir);
      expect(list).toContain("?? new-mixed/");
      expect(list).not.toContain("?? new-ignored/");
      expect(list).not.toContain("?? empty/");
      expect(changed(dir, { folders: [] })).toEqual([""]);
    });

    it.each(["'core.fileMode'='false' 'core.precomposeUnicode'='false'", "'core.ignoreCase'='false'"])(
      "follows %s",
      (config) => {
        const env = { ...ENV, GIT_CONFIG_PARAMETERS: config };
        expect(changed(dir, {}, env)).toEqual(printed(dir, {}, env));
      },
    );

    it("reads the index GIT_INDEX_FILE names, one that is not there as empty", () => {
      const env = { ...ENV, GIT_INDEX_FILE: join(TMP_DIR, "no-index") };
      expect(changed(dir, { untracked: "no" }, env)).toEqual(printed(dir, { untracked: "no" }, env));
    });
  });

  it("gives every entry as added before the first commit, and nothing of an empty repository", () => {
    expect(changed(made(format, () => {}))).toEqual([""]);
    const dir = made(format, (dir) => {
      put(dir, { "a/b": "1\n", c: "1\n", d: "1\n", e: "1\n" });
      git(dir, ["add", "a", "c"]);
      git(dir, ["add", "-N", "d"]);
      put(dir, { c: "2\n" });
    });
    const expected = printed(dir);
    expect(expected).toEqual(["A  a/b", "AM c", " A d", "?? e", ""]);
    expect(changed(dir)).toEqual(expected);
  });

  // Where the volume folds them, the index's names are found all the same
  it.each(["all", "normal"] as const)(
    "finds a file or folder renamed to a name a volume may fold to its own: %s",
    (untracked) => {
      const dir = made(format, (dir) => {
        git(dir, ["config", "core.ignoreCase", "true"]);
        put(dir, {
          "in/fix": "1\n",
          "in/other": "1\n",
          "Kit/a": "1\n",
          "s/strasse": "1\n",
          "t/gross/a": "1\n",
          "u/a": "1\n",
          "v/Up/a": "1\n",
        });
        commitAll(dir);
        for (const [from, to] of [
          ["in/fix", "in/\u{fb01}x"],
          ["Kit", "\u{212a}it"],
          ["s/strasse", "s/stra\u{df}e"],
          ["t/gross", "t/gro\u{df}"],
          ["u/a", "u/A"],
          ["v/Up", "v/uP"],
        ] as const) {
          renameSync(join(dir, from), join(dir, "moving"));
          renameSync(join(dir, "moving"), join(dir, to));
        }
        put(dir, { "v/uP/new": "1\n" });
      });
      const expected = printed(dir, { untracked });
      expect(expected).toEqual(expect.arrayContaining(["?? in/\u{fb01}x", "?? s/stra\u{df}e"]));
      expect(changed(dir, { untracked })).toEqual(expected);
      const folders = ["in", "s/"];
      expect(changed(dir, { untracked, folders })).toEqual(printed(dir, { untracked, folders }));
    },
  );

  it("lists in name order, as git status does, where diff.orderFile names a file", () => {
    const dir = made(format, (dir) => {
      put(dir, { "a.c": "1\n", "b.h": "1\n", "c.c": "1\n" });
      commitAll(dir);
      put(dir, { "a.c": "22\n", "b.h": "22\n" });
      git(dir, ["add", "a.c", "b.h"]);
      put(dir, { "a.c": "333\n", ".git/ord": "*.h\n" });
      git(dir, ["config", "diff.orderFile", ".git/ord"]);
    });
    expect(printed(dir, { untracked: "no" })).toEqual(["MM a.c", "M  b.h", ""]);
    expect(changed(dir, { untracked: "no" })).toEqual(["MM a.c", "M  b.h", ""]);
  });

  it("reads git's default excludes file where core.excludesFile is an empty :(optional)", () => {
    const dir = init(...format);
    put(dir, { "x.log": "1\n", "../xdg/git/ignore": "*.log\n" });
    onTestFinished(() => rmSync(join(TMP_DIR, "xdg"), { recursive: true, force: true }));
    git(dir, ["config", "core.excludesFile", ":(optional)"]);
    expect(printed(dir)).toEqual([""]);
    expect(changed(dir)).toEqual([""]);
    if (!isWindows) {
      // the null device is there: an empty file, not the default one
      git(dir, ["config", "core.excludesFile", ":(optional)/dev/null"]);
      expect(printed(dir)).toEqual(["?? x.log", ""]);
      expect(changed(dir)).toEqual(["?? x.log", ""]);
    }
    // a path through a file fails git; once that file is a folder without it, it is missing: the default file is read
    put(dir, { "a.c": "1\n" });
    git(dir, ["config", "core.excludesFile", ":(optional)a.c/x"]);
    const repository = new GitRepository({ root: dir, env: ENV });
    expect(() => printed(dir)).toThrow("exit 128:");
    expect(repository.changesSync()).toBeNull();
    rmSync(join(dir, "a.c"));
    mkdirSync(join(dir, "a.c"));
    expect(printed(dir)).toEqual([""]);
    expect(lines(repository.changesSync())).toEqual([""]);
  });

  it("gives nothing of a work tree as committed, the main one or a linked one", () => {
    const dir = init(...format);
    put(dir, { "a/b/c": "1\n", "a/d": "1\n", e: "1\n" });
    commitAll(dir);
    expect(changed(dir, { untracked: "all" })).toEqual([""]);
    const linked = `${dir}-linked`;
    git(dir, ["worktree", "add", "-q", linked]);
    expect(changed(linked)).toEqual([""]);
    put(linked, { "a/d": "2\n", "a/new": "1\n" });
    expect(changed(linked)).toEqual([" M a/d", "?? a/new", ""]);
    expect(printed(linked)).toEqual([" M a/d", "?? a/new", ""]);
  });
});

describe("GitRepository.changes: submodules", () => {
  /** A kept repository with submodules in every state. */
  const submodules = () => shared("submodules", makeSubmodules);

  function makeSubmodules(): string {
    const commitIn = (name: string) => git(join(dir, name), ["commit", "-qam", "c", "--allow-empty"]);
    const module = init();
    put(module, { file: "1\n", "in/file": "1\n" });
    commitAll(module);
    const dir = init();
    const embed = (...names: readonly string[]) => {
      for (const name of names) {
        cpSync(module, join(dir, "sub", name), { recursive: true });
      }
    };
    embed("all", "clean", "commit", "deleted", "emptied", "file", "hidden", "no-git", "outer", "outer/inner", "staged");
    embed("becomes-file/in", "becomes-link/in");
    // Their repository in .git/modules, a `.git` file and core.worktree between them
    for (const name of ["dirty", "new", "same"]) {
      git(dir, ["submodule", "--quiet", "add", module, `sub/${name}`]);
    }
    git(join(dir, "sub/outer"), ["add", "inner"]);
    commitIn("sub/outer");
    appendFileSync(join(dir, ".gitmodules"), '[submodule "clean"]\n\tpath = sub/clean\n\turl = ./x\n');
    commitAll(dir);

    embed("intended", "intended-dirty", "intended-file", "intended-gone");
    git(dir, ["add", "-N", "sub"]);

    commitIn("sub/commit");
    commitIn("sub/staged");
    git(dir, ["add", "sub/staged"]);
    put(dir, {
      "sub/all/in/new": "1\n",
      "sub/beside": "1\n",
      "sub/dirty/in/file": "2\n",
      "sub/hidden/new": "1\n",
      "sub/intended-dirty/file": "2\n",
      "sub/new/new": "1\n",
      "sub/outer/inner/file": "2\n",
    });
    appendFileSync(join(dir, "sub/all/.git/config"), "[status]\n\tshowUntrackedFiles = all\n");
    appendFileSync(join(dir, "sub/hidden/.git/config"), "[status]\n\tshowUntrackedFiles = no\n");
    renameSync(join(dir, "sub/becomes-link"), join(dir, "sub/moved"));
    remove(dir, "sub/becomes-file", "sub/deleted", "sub/emptied", "sub/file", "sub/no-git/.git");
    remove(dir, "sub/intended-file", "sub/intended-gone");
    mkdirSync(join(dir, "sub/emptied"));
    put(dir, { "sub/becomes-file": "1\n", "sub/file": "1\n", "sub/intended-file": "1\n" });
    if (!isWindows) {
      symlinkSync("moved", join(dir, "sub/becomes-link"));
    }
    return dir;
  }

  it.each(MODES)("prints what git status does with untracked files: %s", async (untracked) => {
    const dir = submodules();
    const expected = printed(dir, { untracked });
    expect(changed(dir, { untracked })).toEqual(expected);
    // Variables that name the one repository, not the submodules'
    const env = {
      ...ENV,
      GIT_DIR: join(dir, ".git"),
      GIT_WORK_TREE: dir,
      GIT_INDEX_FILE: join(dir, ".git/index"),
    };
    const asked = { untracked, folders: ["sub/outer", "sub/hidden"] };
    expect(lines(await new GitRepository({ root: dir, env }).changes(asked))).toEqual(printed(dir, asked, env));
    // The config of the environment, which git status hands the one it starts in a submodule
    const names = join(TMP_DIR, `names${seq++}`);
    writeFileSync(names, "new\n");
    const ignoring = configured("core.excludesFile", names);
    const ignored = printed(dir, { untracked }, ignoring);
    expect(changed(dir, { untracked }, ignoring)).toEqual(ignored);
    expect(ignored.join() === expected.join()).toBe(untracked === "no");
    for (const env of [configured("diff.ignoreSubmodules", "all"), configured("submodule.clean.ignore", "none")]) {
      expect(changed(dir, { untracked }, env)).toEqual(printed(dir, { untracked }, env));
    }
    const own = untracked === "no" ? [] : ["all", "new"];
    const beside = [
      "becomes-file",
      ...(isWindows ? [] : ["becomes-link"]),
      "beside",
      untracked === "all" ? "moved/in/" : "moved/",
    ];
    expect(expected).toEqual([
      ...own.slice(0, 1).map((name) => ` M sub/${name}`),
      " D sub/becomes-file/in",
      " D sub/becomes-link/in",
      " M sub/commit",
      " D sub/deleted",
      " M sub/dirty",
      " T sub/file",
      " A sub/intended",
      " A sub/intended-dirty",
      " A sub/intended-file",
      " D sub/intended-gone",
      ...own.slice(1).map((name) => ` M sub/${name}`),
      " M sub/outer",
      "M  sub/staged",
      ...(untracked === "no" ? [] : beside.map((name) => `?? sub/${name}`)),
      "",
    ]);
  });

  it("passes over what ignoreSubmodules says of a submodule, whatever is configured", () => {
    const dir = submodules();
    const all = configured("diff.ignoreSubmodules", "all");
    for (const ignoreSubmodules of ["none", "untracked", "dirty"] as const) {
      for (const untracked of MODES) {
        const expected = printed(dir, { untracked, ignoreSubmodules });
        expect(changed(dir, { untracked, ignoreSubmodules }), `${ignoreSubmodules} ${untracked}`).toEqual(expected);
        for (const env of [all, configured("submodule.new.ignore", "all")]) {
          const says = printed(dir, { untracked, ignoreSubmodules }, env); // a submodule's own ones are as configured
          expect(says).toContain(" M sub/commit");
          expect(changed(dir, { untracked, ignoreSubmodules }, env)).toEqual(says);
        }
      }
    }
    const without = printed(dir, { untracked: "no" });
    const own = [" M sub/all", " M sub/new"].filter((entry) => !without.includes(entry));
    expect(own).toEqual([" M sub/all", " M sub/new"]);
    expect(changed(dir, { untracked: "no", ignoreSubmodules: "none" })).toEqual(
      [...without.slice(0, -1), ...own].sort((a, b) => (a.slice(3) < b.slice(3) ? -1 : 1)).concat(""),
    );
  });

  it("answers for a submodule that replaces objects, GIT_NO_REPLACE_OBJECTS set or not", () => {
    const asMade = kept(() => {
      const top = init();
      const module = init();
      put(module, { file: "1\n" });
      commitAll(module);
      cpSync(module, join(top, "sub"), { recursive: true });
      commitAll(top);
      return top;
    });
    const env = { ...ENV, GIT_NO_REPLACE_OBJECTS: "1" };
    expect(changed(asMade, {}, env)).toEqual([""]);

    const top = next(asMade, (now) => {
      const inner = join(now, "sub");
      const id = (args: readonly string[]) => git(inner, args).toString().trim();
      git(inner, ["replace", id(["rev-parse", "HEAD^{tree}"]), id(["mktree"])]);
    });
    expect(printed(top, {}, env)).toEqual([" M sub", ""]); // git unsets the variable for the git it starts there
    expect(changed(top, {}, env)).toEqual([" M sub", ""]);
    expect(printed(top)).toEqual([" M sub", ""]);
    expect(changed(top)).toEqual([" M sub", ""]);
  });

  it("answers for a submodule with no commit, and those config has git pass over", async () => {
    const dir = copied(submodules());
    const modules = join(dir, ".gitmodules");
    const config = join(dir, ".git/config");
    const before = changed(dir);
    expect(before).not.toBeNull();
    for (const [file, text] of [
      [modules, "\tIgnore = all\n"],
      [config, '[submodule "clean"]\n\tignore = none\n'],
      [config, "[diff]\n\tignoreSubmodules = dirty\n"],
      ...(gitIs(45) ? [[join(dir, "sub/all/.git/config"), "[status]\n\tshowUntrackedFiles = false\n"] as const] : []),
      [join(dir, "sub/clean/.git/HEAD"), "ref: refs/heads/none\n"],
    ] as const) {
      const held = readFileSync(file, "utf8");
      writeFileSync(file, file.endsWith("HEAD") ? text : held + text);
      await keepAnswers(async () => {
        for (const untracked of MODES) {
          expect(changed(dir, { untracked }), text).toEqual(printed(dir, { untracked }));
        }
      });
      writeFileSync(file, held);
      expect(changed(dir), text).toEqual(before);
    }
    const inner = join(dir, "sub/all/.git/config");
    writeFileSync(inner, `${readFileSync(inner, "utf8")}[status]\n\tshowUntrackedFiles = bogus\n`);
    await keepAnswers(async () => {
      for (const untracked of MODES) {
        expect(() => printed(dir, { untracked })).toThrow("Invalid untracked files mode");
        expect(changed(dir, { untracked })).toBeNull();
      }
    });
    rmSync(join(dir, "sub/all"), { recursive: true });
    rmSync(modules);
    await keepAnswers(async () => expect(changed(dir)).toEqual(printed(dir)));
  });

  it("passes over a submodule gone or replaced where config has git do so", () => {
    const gone = kept(() => {
      const top = init();
      put(top, { "sub/file": "1\n" });
      git(join(top, "sub"), ["init", "-q"]);
      commitAll(join(top, "sub"));
      commitAll(top);
      remove(top, "sub");
      return top;
    });
    const replaced = next(gone, (top) => put(top, { sub: "1\n" }));
    const ignoring = configured("diff.ignoreSubmodules", "all");
    for (const [letter, top] of [
      ["D", gone],
      ["T", replaced],
    ] as const) {
      expect(printed(top)).toEqual([` ${letter} sub`, ""]);
      expect(changed(top)).toEqual([` ${letter} sub`, ""]);
      expect(printed(top, {}, ignoring)).toEqual([""]);
      expect(changed(top, {}, ignoring)).toEqual([""]);
    }
  });
});

describe("GitRepository.changes: what only git can tell", () => {
  let dir: string;

  beforeAll(() => {
    dir = shared("what only git can tell", () => {
      const dir = init();
      put(dir, { "a/b": "1\n", c: "1\n", "z/1": "1\n" });
      commitAll(dir);
      return dir;
    });
  });

  it.each([
    [{ GIT_CONFIG_COUNT: "x" }],
    [{ GIT_REFERENCE_BACKEND: "no-such" }],
    [{ GIT_REPLACE_REF_BASE: "refs/other" }],
  ])("has no answer in the environment %j", (env) => {
    expect(changed(dir, { folders: ["a"] })).toEqual([""]);
    expect(changed(dir, { folders: ["a"] }, { ...ENV, ...env })).toBeNull();
  });

  it.each(MODES)("has no answer where git refuses status.showUntrackedFiles, untracked files: %s", (untracked) => {
    const env = configured("status.showUntrackedFiles", "bogus");
    expect(() => printed(dir, { untracked }, env)).toThrow("Invalid untracked files mode");
    expect(changed(dir, { untracked }, env)).toBeNull();
    const all = configured("status.showUntrackedFiles", "all");
    expect(changed(dir, { untracked }, all)).toEqual(printed(dir, { untracked }, all));
  });

  it("has no answer for a file touched that a required filter fails to convert, or a HEAD that does not read, and throws GitRepositoryDamagedError for an index that does not parse", () => {
    const copied = (change: (top: string) => void, env = ENV) => {
      const top = kept(() => {
        const top = join(madeIn(TMP_DIR), `r${seq++}`);
        cpSync(dir, top, { recursive: true });
        change(top);
        return top;
      });
      return changed(top, { untracked: "no", folders: ["a", "c"] }, env);
    };
    expect(copied(() => {})).toEqual([""]);
    const replace = (top: string) => git(top, ["update-ref", `refs/replace/${"1".repeat(40)}`, "HEAD"]);
    expect(copied(replace)).toEqual([""]);
    expect(copied(replace, { ...ENV, GIT_NO_REPLACE_OBJECTS: "1" })).toEqual([""]);
    expect(copied(replace, { ...ENV, GIT_NO_REPLACE_OBJECTS: "1", GIT_REPLACE_REF_BASE: "refs/other" })).toEqual([""]);
    expect(copied((top) => put(top, { ".git/HEAD": `${"1".repeat(40)}\n` }))).toBeNull();
    expect(() => copied((top) => put(top, { ".git/index": "DIRC" }))).toThrow(GitRepositoryDamagedError); // cut short
    const filtered = (top: string) => {
      put(top, { ".gitattributes": "c filter=x\n", c: "2\n" });
      git(top, ["config", "filter.x.clean", "false"]);
      git(top, ["config", "filter.x.required", "true"]);
    };
    expect(copied(filtered)).toBeNull();
    if (!isWindows) {
      const fifo = (top: string) => {
        remove(top, "c");
        execFileSync("mkfifo", [join(top, "c")]);
      };
      expect(copied(fifo)).toEqual([" M c", ""]);
    }
  });

  it.runIf(gitIs(37))("answers for a sparse checkout, from a sparse index too", () => {
    const top = join(TMP_DIR, `r${seq++}`);
    cpSync(dir, top, { recursive: true });
    git(top, ["update-index", "--refresh"]); // a copied file whose stat is not the index's is left in place
    git(top, ["sparse-checkout", "set", "--cone", "--no-sparse-index", "a"]);
    put(top, { "a/new": "1\n" });
    expect(changed(top)).toEqual(["?? a/new", ""]);
    expect(printed(top)).toEqual(["?? a/new", ""]);
    git(top, ["sparse-checkout", "reapply", "--sparse-index"]);
    expect(git(top, ["ls-files", "--sparse"]).toString()).toContain("/\n");
    expect(changed(top)).toEqual(["?? a/new", ""]);
  });

  it("refuses a mode git has not", async () => {
    const repository = new GitRepository({ root: dir, env: ENV });
    // @ts-expect-error deliberate wrong type
    expect(() => repository.changesSync({ ignoreSubmodules: "all" })).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    expect(() => repository.changesSync({ untracked: "some" })).toThrow(TypeError);
    // @ts-expect-error deliberate wrong type
    await expect(repository.changes({ untracked: "some" })).rejects.toThrow(TypeError);
  });
});
