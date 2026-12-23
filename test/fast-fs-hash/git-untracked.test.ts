import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { GitChangesOptions, GitRepositoryOptions, GitUntrackedOptions } from "fast-fs-hash";
import { GitRepository, GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { addIndexExtension } from "./_git-index";
import { configureTree, fillTree, numbers } from "./_git-untracked-tree";
import { keeper, madeIn } from "./_kept";
import { askGitSync, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const TMP_DIR = tmpRoot("git-untracked");
const isWindows = process.platform === "win32";

/** git with no user or system config, a fixed identity; the calls read config by the same environment. */
const ENV = {
  ...process.env,
  HOME: join(TMP_DIR, "home"),
  XDG_CONFIG_HOME: join(TMP_DIR, "home"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "1", // a key that changes no list
  GIT_CONFIG_KEY_0: "color.ui",
  GIT_CONFIG_VALUE_0: "never",
  GIT_CONFIG_PARAMETERS: undefined, // set when a `git -c` command's hook runs the suite
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

const NO_HOME = { ...ENV, HOME: undefined, USERPROFILE: undefined, HOMEDRIVE: undefined, HOMEPATH: undefined };

const git = (cwd: string, args: string[], input = "", env: NodeJS.ProcessEnv = ENV) =>
  runGit(cwd, args, { env, input });

/** The list git gives for the same options, at the work tree's top. */
function listed(top: string, options: GitUntrackedOptions & GitRepositoryOptions = {}): string[] {
  const args = ["--literal-pathspecs", "ls-files", "-z", "--others"];
  if (options.excludeStandard !== false) {
    args.push("--exclude-standard");
  }
  if (options.ignored) {
    args.push("--ignored");
  }
  if (options.directory) {
    args.push("--directory");
  }
  return split(git(top, [...args, "--", ...(options.folders ?? [])], "", { ...ENV, ...options.env }));
}

function split(list: Buffer | null): string[] {
  expect(list).not.toBeNull();
  return list!.toString().split("\0");
}

const { kept, shared } = keeper(import.meta.filename);
let seq = 0;

/** A repository of no commit. */
const empty = (...args: string[]) => {
  const top = join(madeIn(TMP_DIR), `w${seq++}`);
  mkdirSync(top);
  git(top, ["init", "-q", ...args]);
  return top;
};

let commit = "";

/** A copy of the one repository with a commit, that `change` changes. */
const copy = (change: (top: string) => void) =>
  kept(() => {
    const top = join(madeIn(TMP_DIR), `w${seq++}`);
    cpSync(commit, top, { recursive: true });
    change(top);
    return top;
  });

beforeAll(() => {
  mkdirSync(join(TMP_DIR, "home"), { recursive: true });
  commit = shared("commit", () => {
    const top = empty();
    for (const name of ["a/.gitignore", "a/in.txt", "b/in.txt"]) {
      mkdirSync(join(top, name, ".."), { recursive: true });
      writeFileSync(join(top, name), "*.log\n");
    }
    git(top, ["add", "-A"]);
    git(top, ["commit", "-qm", "c"]);
    for (const name of ["a/new.txt", "a/new.log", "b/new.log"]) {
      writeFileSync(join(top, name), "");
    }
    return top;
  });
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

describe("GitRepository.untracked", () => {
  const sets: GitUntrackedOptions[] = [
    {},
    { excludeStandard: false },
    { directory: true },
    { ignored: true },
    { ignored: true, directory: true },
  ];
  const config = (fold: boolean, compose: boolean) => `\tignorecase = ${fold}\n\tprecomposeunicode = ${compose}\n`;

  describe.each([
    [2, config(true, false)],
    [9, config(true, true)],
    [10, config(false, true)],
    [15, config(false, false)],
  ])("in generated tree %i", (seed, core) => {
    let top = "";
    let names: string[] = [];
    beforeAll(() => {
      ({ top, names } = shared(`tree ${seed}`, () => {
        const top = empty();
        configureTree(top, seed, core);
        const { index, names } = fillTree(top, seed);
        git(top, ["update-index", "-z", "--add", "--replace", "--index-info"], index);
        return { top, names };
      }));
    });

    it.each(sets)("lists what git lists, with %o", async (set) => {
      const options = { ...set, root: top, env: ENV };
      const list = split(new GitRepository(options).untrackedSync(options));
      expect(list).toEqual(listed(top, set));
      expect(split(await new GitRepository(options).untracked(options))).toEqual(list);
    });

    it.each(sets)("lists in folders what git lists there, with %o", (set) => {
      const pick = numbers(seed);
      const answered = (folders: string[]) =>
        new GitRepository({ ...set, root: top, env: ENV }).untrackedSync({ ...set, folders });
      const folders = names
        .filter((name) => pick(5) === 0 && answered([name]) !== null)
        .slice(0, 8)
        .map((name, i) => (i % 2 === 0 ? name : `${name}/`)); // a file's, git matches nothing
      expect(folders.length).toBeGreaterThan(2);
      expect(split(answered(folders))).toEqual(listed(top, { ...set, folders }));
    });

    it("gives changes() the ignored entries git status has, beside the untracked ones", () => {
      const pick = numbers(seed);
      const some = () => Array.from({ length: 3 }, () => names[pick(names.length)]!);
      const repository = new GitRepository({ root: top, env: ENV });
      const asked: GitChangesOptions[] = [
        {},
        { folders: some() },
        { folders: some() },
        { pathspecs: some() },
        { pathspecs: ["*.log"] },
        { pathspecs: [":(glob)a/**", ":!*.log"] },
      ];
      for (const options of asked.flatMap((ask) => [ask, { ...ask, untracked: "all" as const }])) {
        const { folders, pathspecs, untracked = "normal" } = options;
        const literal = folders ? ["--literal-pathspecs"] : [];
        const status = ["status", "--porcelain", "-z", "--no-renames", "--ignored=matching"];
        const args = [...literal, ...status, `--untracked-files=${untracked}`, "--", ...(folders ?? pathspecs ?? [])];
        const says = split(git(top, args));
        expect(split(repository.changesSync({ ...options, ignored: true })), JSON.stringify(options)).toEqual(says);
      }
    });
  });

  /** Work trees git's walk is asked about alone: what each holds, and the options. */
  const walks: [string, (top: string) => void, GitUntrackedOptions?][] = [
    ["a file core.excludesFile leaves out", (top) => writeFileSync(join(top, "../git/ignore"), "a/new.txt\n")],
    [
      "more folders than are listed ahead at once",
      (top) => {
        for (let i = 0; i < 60; ++i) {
          mkdirSync(join(top, "many", `f${i % 8}`, `g${i}`), { recursive: true });
          writeFileSync(join(top, "many", `f${i % 8}`, `g${i}`, i % 5 === 0 ? "x.log" : "x"), "");
        }
      },
    ],
    [
      "folders asked by names one of which starts another, one in it, one gone",
      (top) => {
        for (const name of ["n", "n-x", "n/below/deep", "other"]) {
          mkdirSync(join(top, name), { recursive: true });
          writeFileSync(join(top, name, "f"), "");
        }
      },
      { folders: ["n-x", "n/below/", "n", "gone/x"], directory: true },
    ],
    ["no folder", () => {}, { folders: ["gone"] }],
    ["a file asked as a folder", () => {}, { folders: ["a/new.txt/", "b/new.log"] }],
    [
      "what looks like a repository and what is one",
      (top) => {
        const made: [string, string[], string?][] = [
          ["own", [], `gitdir: ${join(top, ".git")}\n`],
          ["text", [], "some text\n"],
          ["empty", [""]],
          ["bare", ["objects"]],
          ["whole", ["objects", "refs"]],
        ];
        for (const [name, folders, text] of made) {
          const marker = join(top, "r", name, ".git");
          mkdirSync(join(marker, ".."), { recursive: true });
          writeFileSync(join(top, "r", name, "f"), "");
          if (text !== undefined) {
            writeFileSync(marker, text);
          }
          for (const folder of folders) {
            mkdirSync(join(marker, folder), { recursive: true });
            writeFileSync(join(marker, "HEAD"), "ref: refs/heads/main\n");
          }
        }
      },
    ],
    [
      "folders of left out entries alone, one beside an empty folder, one whose name the index holds",
      (top) => {
        for (const name of ["a/all", "a/some", "a/some/empty", "a/held"]) {
          mkdirSync(join(top, name), { recursive: true });
          if (name !== "a/some/empty") {
            writeFileSync(join(top, name, "x.log"), "");
          }
        }
        git(top, ["update-index", "--add", "--cacheinfo", `100644,${"1".repeat(40)},a/held`]);
      },
      { ignored: true, directory: true },
    ],
    [
      "a .GIT folder under core.ignoreCase",
      (top) => {
        appendFileSync(join(top, ".git", "config"), "[core]\n\tignorecase = true\n");
        mkdirSync(join(top, "b", ".GIT"));
        writeFileSync(join(top, "b", ".GIT", "f"), "");
      },
    ],
    [
      "a folder asked below one left out",
      (top) => {
        mkdirSync(join(top, "a", "x.log", "in"), { recursive: true });
        writeFileSync(join(top, "a", "x.log", "in", "f"), "");
      },
      { folders: ["a/x.log/in"], directory: true },
    ],
  ];
  if (!isWindows) {
    walks.push(
      [
        "a FIFO, a symlink to a folder and a dangling one",
        (top) => {
          execFileSync("mkfifo", [join(top, "b", "fifo")]);
          symlinkSync("../a", join(top, "b", "folder"));
          symlinkSync("gone", join(top, "b", "gone"));
        },
      ],
      [
        "a .git that is a symlink to the work tree's own",
        (top) => {
          mkdirSync(join(top, "b", "own"));
          writeFileSync(join(top, "b", "own", "f"), "");
          symlinkSync("../../.git", join(top, "b", "own", ".git"));
        },
      ],
      [
        "a FIFO asked for",
        (top) => execFileSync("mkfifo", [join(top, "b", "fifo")]),
        { folders: ["b/fifo"], directory: true },
      ],
      ["a name git quotes without -z", (top) => writeFileSync(join(top, "b", "line\nbreak\ttab"), "")],
    );
  }

  it.each(walks)("lists what git lists: %s", (_name, fill, set = {}) => {
    const top = copy((top) => {
      mkdirSync(join(top, "../git"));
      fill(top);
    });
    const env = { ...ENV, XDG_CONFIG_HOME: join(top, "..") };
    const list = split(new GitRepository({ ...set, root: top, env }).untrackedSync({ ...set }));
    expect(list).toEqual(listed(top, { ...set, env }));
  });

  /** What becomes of a folder that held what the index has in it and no more, most of them of as many names after. */
  const changes: Record<string, (folder: string) => void> = {
    "file added": (at) => writeFileSync(join(at, "new"), ""),
    "file renamed": (at) => renameSync(join(at, "x"), join(at, "z")),
    "file renamed in case": (at) => renameSync(join(at, "x"), join(at, "X")),
    "file renamed in a case git does not fold": (at) => renameSync(join(at, "é"), join(at, "É")),
    "folder renamed": (at) => renameSync(join(at, "in"), join(at, "out")),
    "folder renamed in case": (at) => renameSync(join(at, "in"), join(at, "IN")),
    "ignored for a file": (at) => renameSync(join(at, "x"), join(at, "x.log")),
    "ignored added": (at) => writeFileSync(join(at, "new.log"), ""),
    "repository added": (at) => git(at, ["init", "-q", "own"]),
    "repository for a file": (at) => {
      rmSync(join(at, "x"));
      git(at, ["init", "-q", "own"]);
    },
    "folder at a file's name": (at) => {
      rmSync(join(at, "x"));
      mkdirSync(join(at, "x"));
      writeFileSync(join(at, "x", "new"), "");
    },
    "file at a folder's name": (at) => {
      rmSync(join(at, "in"), { recursive: true });
      writeFileSync(join(at, "in"), "");
    },
    "renamed below": (at) => renameSync(join(at, "in", "deep", "f"), join(at, "in", "deep", "g")),
    "unmerged and renamed": (at) => renameSync(join(at, "x"), join(at, "z")),
    "submodule renamed": (at) => renameSync(join(at, "module"), join(at, "other")),
    "of many files": (at) => renameSync(join(at, "m7"), join(at, "n7")),
    "folder empty": (at) => mkdirSync(join(at, "none")),
    unchanged: () => {},
  };
  if (!isWindows) {
    changes["link at a folder's name"] = (at) => {
      renameSync(join(at, "in"), join(at, "..", "unchanged", "moved"));
      symlinkSync("../unchanged/moved", join(at, "in"));
    };
  }

  it("lists what git lists once a folder that held the index's files alone has changed", () => {
    const blob = "1".repeat(40);
    const top = empty();
    writeFileSync(join(top, ".gitignore"), "*.log\n");
    for (const name of Object.keys(changes)) {
      const at = join(top, "w", name);
      mkdirSync(join(at, "in", "deep"), { recursive: true });
      for (const file of ["x", "y", "é", "in/f", "in/deep/f"]) {
        writeFileSync(join(at, file), "");
      }
      for (let i = 0; name === "of many files" && i < 100; ++i) {
        writeFileSync(join(at, `m${i}`), "");
      }
    }
    mkdirSync(join(top, "before")); // so that a pathspec's folder is read from far into the index
    for (let i = 0; i < 150; ++i) {
      writeFileSync(join(top, "before", `${i}`), "");
    }
    git(top, ["add", "."]);
    mkdirSync(join(top, "w", "submodule renamed", "module"));
    const stages = [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\tw/unmerged and renamed/x\n`).join("");
    const index = `0 ${"0".repeat(40)}\tw/unmerged and renamed/x\n${stages}160000 ${blob} 0\tw/submodule renamed/module\n`;
    git(top, ["update-index", "--index-info"], index);
    const sets: GitUntrackedOptions[] = [
      {},
      { directory: true },
      { ignored: true },
      { ignored: true, directory: true },
      { excludeStandard: false },
      { pathspecs: ["w/*"] },
      { pathspecs: ["*/z", ":(glob)w/*/in/**", ":(exclude)*.log"] },
    ];
    const repository = new GitRepository({ root: top, env: ENV });
    const ours = () => sets.map((set) => split(repository.untrackedSync(set)));
    const gits = () =>
      sets.map(({ pathspecs, ...set }) =>
        pathspecs
          ? split(git(top, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...pathspecs]))
          : listed(top, set),
      );
    const before = ours();
    expect(before).toEqual(gits());
    expect(before[0]).toEqual([""]);
    for (const [name, change] of Object.entries(changes)) {
      change(join(top, "w", name));
    }
    const after = ours();
    expect(after).toEqual(gits());
    expect(after[0]!.filter((name) => name.startsWith("w/")).length).toBeGreaterThan(10);
  });

  it.skipIf(isWindows)("follows as many links to a folder's .git as git does, and fails past them as git dies", () => {
    const answers: (string[] | null)[] = [];
    for (const count of [32, 33]) {
      const top = copy((top) => {
        const links = join(top, "../links");
        mkdirSync(links);
        for (let i = 1; i <= count; ++i) {
          symlinkSync(i === 1 ? join(top, ".git") : String(i - 1), join(links, String(i)));
        }
        mkdirSync(join(top, "b", "own"));
        writeFileSync(join(top, "b", "own", "f"), "");
        symlinkSync(join(links, String(count)), join(top, "b", "own", ".git")); // one link more
      });
      const says = askGitSync(top, ["ls-files", "-z", "--others", "--exclude-standard"], { env: ENV });
      const ours = new GitRepository({ root: top, env: ENV }).untrackedSync();
      expect(ours && split(ours), `${count + 1} links`).toEqual(says.code === 0 ? split(says.out) : null);
      answers.push(ours && split(ours));
    }
    expect(answers[0]).toContain("b/own/f");
  });

  it("answers for the work tree holding root, a linked one by its own index", () => {
    const top = copy((top) => {
      const linked = join(top, "../linked");
      git(top, ["worktree", "add", "-q", linked]);
      writeFileSync(join(linked, "a", "only.txt"), "");
      appendFileSync(join(top, ".git", "info", "exclude"), "\n/left-out\n"); // read from the common git directory
      writeFileSync(join(linked, "left-out"), "");
    });
    const linked = join(top, "../linked");
    expect(split(new GitRepository({ root: join(linked, "a"), env: ENV }).untrackedSync())).toEqual(["a/only.txt", ""]);
    expect(listed(linked)).toEqual(["a/only.txt", ""]);
    expect(split(new GitRepository({ root: join(top, "b"), env: ENV }).untrackedSync())).toEqual([
      "a/new.txt",
      "b/new.log",
      "",
    ]);
  });

  it("lists in a submodule, whose own config names its work tree", () => {
    const top = copy((top) => {
      git(top, ["init", "-q", "--separate-git-dir", join(top, ".git", "module"), "module"]);
      git(join(top, "module"), ["config", "core.worktree", "../../module"]);
      writeFileSync(join(top, "module", "within"), "");
    });
    const module = join(top, "module");
    expect(split(new GitRepository({ root: module, env: ENV }).untrackedSync())).toEqual(["within", ""]);
    expect(listed(module)).toEqual(["within", ""]);
  });

  it("answers for the work tree root leads to through a symlink, null for one that leads nowhere", () => {
    const other = copy((top) => writeFileSync(join(top, "a", "other.txt"), ""));
    const top = copy((top) => {
      symlinkSync(join(other, "a"), join(top, "a", "link.log"), "junction");
      symlinkSync(join(other, "a"), join(top, "../outside"), "junction");
      symlinkSync(join(other, "gone"), join(top, "a", "gone.log"), "junction");
    });
    const list = ["a/new.txt", "a/other.txt", "b/new.log", ""];
    expect(split(new GitRepository({ root: join(top, "a", "link.log"), env: ENV }).untrackedSync())).toEqual(list);
    expect(split(new GitRepository({ root: join(top, "../outside"), env: ENV }).untrackedSync())).toEqual(list);
    expect(new GitRepository({ root: join(top, "a", "gone.log"), env: ENV }).untrackedSync()).toBeNull();
  });

  it.skipIf(isWindows)("finds a linked work tree's common directory through a .git that is a symlink", () => {
    const top = copy((top) => {
      const linked = join(top, ".git", "worktrees", "w");
      mkdirSync(linked, { recursive: true });
      writeFileSync(join(linked, "HEAD"), "ref: refs/heads/w\n");
      writeFileSync(join(linked, "commondir"), "../..\n");
      const nested = join(top, "b", "nested");
      mkdirSync(nested);
      writeFileSync(join(nested, "f"), "");
      symlinkSync(linked, join(nested, ".git"));
    });
    const nested = join(top, "b", "nested");
    expect(split(new GitRepository({ root: top, env: ENV }).untrackedSync())).toEqual([
      "a/new.txt",
      "b/nested/",
      "b/new.log",
      "",
    ]);
    expect(listed(top)).toContain("b/nested/");
    expect(split(new GitRepository({ root: nested, env: ENV }).untrackedSync())).toEqual(["f", ""]);
    expect(listed(nested)).toEqual(["f", ""]);
  });

  it("reads the index of a SHA-256 repository", () => {
    const top = kept(() => {
      const top = empty("--object-format=sha256");
      for (const file of ["in.txt", "new.txt"]) {
        writeFileSync(join(top, file), "");
      }
      git(top, ["add", "in.txt"]);
      return top;
    });
    expect(split(new GitRepository({ root: top, env: ENV }).untrackedSync())).toEqual(["new.txt", ""]);
  });

  it("lists nothing for no folders, where git given none lists everything", () => {
    expect(split(new GitRepository({ root: commit, env: ENV }).untrackedSync({ folders: [] }))).toEqual([""]);
  });

  it("reads indexFile in place of the work tree's index, one that does not exist as holding nothing", () => {
    const top = copy((top) =>
      git(top, ["update-index", "--add", "a/new.txt"], "", { ...ENV, GIT_INDEX_FILE: join(top, ".git", "other") }),
    );
    const indexFile = join(top, ".git", "other");
    const all = ["a/.gitignore", "a/in.txt", "a/new.txt", "b/in.txt", "b/new.log", ""];
    const none = join(top, ".git", "none");
    expect(split(new GitRepository({ root: top, env: ENV }).untrackedSync({ indexFile: none }))).toEqual(all);
    expect(split(new GitRepository({ root: top, env: ENV }).untrackedSync({ indexFile }))).toEqual(
      all.filter((n) => n !== "a/new.txt"),
    );
  });

  const update =
    (...args: string[]) =>
    (top: string) =>
      void git(top, ["update-index", ...args]);
  const configure = (text: string) => (top: string) => appendFileSync(join(top, ".git", "config"), text);
  const untellable: [string, (top: string) => void, (GitUntrackedOptions & GitRepositoryOptions)?][] = [
    ["an index extension git must not skip", (top) => addIndexExtension(join(top, ".git", "index"), "zzzz")],
    ["no git directory", (top) => rmSync(join(top, ".git", "HEAD"))],
    ["a work tree elsewhere that is none", configure("[core]\n\tworktree = ../gone\n")],
    ["an empty core.worktree", configure("[core]\n\tworktree =\n")],
    ["rules under the home of no user", configure("[core]\n\texcludesFile = ~no such user/ignore\n")],
    [
      "rules where a git not on PATH is installed",
      configure("[core]\n\texcludesFile = %(prefix)/ignore\n"),
      { env: { ...ENV, PATH: "", GIT_CONFIG_NOSYSTEM: "1" } },
    ],
    ["a GIT_CONFIG_NOSYSTEM that is no boolean", () => {}, { env: { ...ENV, GIT_CONFIG_NOSYSTEM: "maybe" } }],
    ["a bare repository", configure("[core]\n\tbare = true\n")],
    ["ignored entries with no rules", () => {}, { ignored: true, excludeStandard: false }],
    ["an absolute folder", () => {}, { folders: ["/gone"] }],
    ["a folder out of the top", () => {}, { folders: ["a/../../gone"] }],
    ["an empty folder name", () => {}, { folders: [""] }],
  ];
  it.each<[string, (top: string) => void, { env?: NodeJS.ProcessEnv }?]>([
    ["a config it cannot parse", configure("[core\n")],
    ["a format it does not know", (top) => git(top, ["config", "core.repositoryformatversion", "2"])],
    [
      "an extension it does not know",
      (top) => {
        git(top, ["config", "core.repositoryformatversion", "1"]);
        configure("[extensions]\n\tlater = true\n")(top);
      },
    ],
    ["an include under an unknown user's home", configure("[include]\n\tpath = ~no-such-user/more\n")],
    ["a core.ignoreCase that is no boolean", configure("[core]\n\tignoreCase = maybe\n")],
    [
      "a core.bare of the environment that is no boolean, beside its other entries",
      () => {},
      { env: { ...ENV, GIT_CONFIG_PARAMETERS: "'core.bare=maybe' 'core.excludesFile=/gone'" } },
    ],
  ])("answers null, as tracked() does, where git stops at %s", (_, prepare, set) => {
    const env = set?.env ?? ENV;
    const root = copy(prepare);
    expect(askGitSync(root, ["ls-files", "--others"], { env }).code).toBe(128);
    const repository = new GitRepository({ root, env });
    expect({
      rules: repository.untrackedSync(),
      noRules: repository.untrackedSync({ excludeStandard: false }),
      tracked: repository.trackedSync(),
      ignored: repository.isIgnoredSync([join(root, "gone")]),
    }).toEqual({ rules: null, noRules: null, tracked: null, ignored: [null] });
  });

  it.each<[string, string, boolean, NodeJS.ProcessEnv?]>([
    ["with no value", "\texcludesFile\n", false],
    ["under an unknown user's home", "\texcludesFile = ~no-such-user/ignore\n", false],
    [
      "under an unknown user's home, set again later",
      "\texcludesFile = ~no-such-user/ignore\n\texcludesFile = /gone\n",
      true,
    ],
    ["under the home, which is not set", "\texcludesFile = ~/ignore\n", false, NO_HOME],
  ])(
    "lists what does not rest on it, as tracked() does, where git stops at a core.excludesFile %s",
    (_, text, ruled, env = ENV) => {
      const told = {
        rules: ruled ? listed(commit) : null,
        noRules: listed(commit, { excludeStandard: false }),
        tracked: split(askGitSync(commit, ["ls-files", "-z"], { env: ENV }).out),
      };
      const root = copy(configure(`[core]\n${text}`));
      expect(askGitSync(root, ["ls-files", "--others"], { env }).code).toBe(128);
      const repository = new GitRepository({ root, env });
      const rules = repository.untrackedSync();
      expect({
        rules: rules && split(rules),
        noRules: split(repository.untrackedSync({ excludeStandard: false })),
        tracked: split(repository.trackedSync()),
      }).toEqual(told);
    },
  );

  it("lists without the standard rules where only git can tell which file holds them", () => {
    const top = copy(configure("[core]\n\texcludesFile = %(prefix)/ignore\n"));
    const env = { ...ENV, PATH: "", GIT_CONFIG_NOSYSTEM: "1" };
    expect(new GitRepository({ root: top, env }).untrackedSync()).toBeNull();
    expect(split(new GitRepository({ root: top, env }).untrackedSync({ excludeStandard: false }))).toEqual(
      listed(top, { excludeStandard: false }),
    );
  });

  const unversioned = (text: string) => (top: string) => {
    git(top, ["config", "--unset", "core.repositoryformatversion"]);
    configure(text)(top);
  };
  it.each<[string, (top: string) => void]>([
    ["core.bare with no core.repositoryformatversion", unversioned("[core]\n\tbare = true\n")],
    ["core.worktree with no core.repositoryformatversion", unversioned("[core]\n\tworktree = ../a\n")],
    [
      "core.bare in a file the config includes",
      (top) => {
        writeFileSync(join(top, ".git", "more"), "[core]\n\tbare = true\n");
        configure("[include]\n\tpath = more\n")(top);
      },
    ],
    [
      "core.worktree in a file the config includes",
      (top) => {
        writeFileSync(join(top, ".git", "more"), "[core]\n\tworktree = ../a\n");
        configure("[include]\n\tpath = more\n")(top);
      },
    ],
  ])("lists what git lists, which does not count %s", (_name, change) => {
    const top = copy(change);
    const list = split(new GitRepository({ root: top, env: ENV }).untrackedSync());
    expect(list).toEqual(listed(top));
    expect(list).toContain("a/new.txt");
  });

  it.each(untellable)("answers null: %s", async (_name, change, set = {}) => {
    expect(new GitRepository({ root: commit, env: ENV }).untrackedSync()).not.toBeNull();
    const options = { env: ENV, ...set, root: copy(change) };
    expect(new GitRepository(options).untrackedSync(options)).toBeNull();
    expect(await new GitRepository(options).untracked(options)).toBeNull();
  });

  it("throws GitRepositoryDamagedError where the index is none", async () => {
    const top = copy((top) => writeFileSync(join(top, ".git", "index"), "DIRC, or not"));
    const options = { env: ENV, root: top };
    expect(new GitRepository({ root: commit, env: ENV }).untrackedSync()).not.toBeNull();
    const index = join(top, ".git", "index");
    const expected = expect.objectContaining({
      code: "EDAMAGED",
      path: index.replaceAll("\\", "/"),
      object: null,
    });
    expect(() => new GitRepository(options).untrackedSync()).toThrow(expected);
    await expect(new GitRepository(options).untracked()).rejects.toBeInstanceOf(GitRepositoryDamagedError);
  });

  it("reads a .gitignore marked skip-worktree with the standard rules and without", () => {
    const top = copy(update("--skip-worktree", "a/.gitignore"));
    for (const options of [{ excludeStandard: false }, {}]) {
      expect(split(new GitRepository({ ...options, root: top, env: ENV }).untrackedSync({ ...options }))).toEqual(
        listed(top, options),
      );
    }
  });

  it.skipIf(isWindows || process.getuid?.() === 0)("passes over a folder it may not open, asked for or not", () => {
    const top = copy((top) => {
      mkdirSync(join(top, "b", "closed"));
      chmodSync(join(top, "b", "closed"), 0);
    });
    for (const options of [{}, { folders: ["b/closed"] }, { folders: ["a"] }, { directory: true }]) {
      expect(split(new GitRepository({ root: top, env: ENV }).untrackedSync(options))).toEqual(listed(top, options));
    }
  });
});
