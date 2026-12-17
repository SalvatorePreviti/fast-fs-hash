import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { GitRepositoryOptions, GitUntrackedOptions } from "fast-fs-hash";
import { GitRepository } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { addIndexExtension } from "./_git-index";
import { emptyTree, fillTree, numbers } from "./_git-untracked-tree";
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

/** Without the upkeep a commit leaves running in .git/objects, where a copy of the work tree meets it. */
function git(cwd: string, args: string[], input = "", env: NodeJS.ProcessEnv = ENV): Buffer {
  return execFileSync("git", ["-c", "maintenance.auto=false", ...args], { cwd, env, input });
}

/** The list git gives for the same options, at the work tree's top, less what git adds beside the folders asked (an
 *  entry left out whose name starts as a folder's does). */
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
  const asked = options.folders?.map((name) => name.replace(/\/?$/, "/"));
  const spelled = asked?.flatMap((folder) => [folder, folder.normalize("NFC")]); // as listed under precomposeUnicode
  return split(git(top, [...args, "--", ...(options.folders ?? [])])).filter(
    (name) => !spelled || name === "" || spelled.some((folder) => `${name}/`.startsWith(folder)),
  );
}

function split(list: Buffer | null): string[] {
  expect(list).not.toBeNull();
  return list!.toString().split("\0");
}

let seq = 0;

/** A copy of the template `name`. */
function copy(name: string): string {
  const top = join(TMP_DIR, `w${seq++}`);
  cpSync(join(TMP_DIR, name), top, { recursive: true });
  return top;
}

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(join(TMP_DIR, "home"), { recursive: true });
  const top = join(TMP_DIR, "empty");
  git(TMP_DIR, ["init", "-q", "empty"]);
  cpSync(top, join(TMP_DIR, "commit"), { recursive: true });
  const commit = join(TMP_DIR, "commit");
  for (const name of ["a/.gitignore", "a/in.txt", "b/in.txt"]) {
    mkdirSync(join(commit, name, ".."), { recursive: true });
    writeFileSync(join(commit, name), "*.log\n");
  }
  git(commit, ["add", "-A"]);
  git(commit, ["commit", "-qm", "c"]);
  for (const name of ["a/new.txt", "a/new.log", "b/new.log"]) {
    writeFileSync(join(commit, name), "");
  }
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
      top = join(TMP_DIR, `seed${seed}`);
      emptyTree(join(TMP_DIR, "empty"), top, seed, core);
      const tree = fillTree(top, seed);
      names = tree.names;
      git(top, ["update-index", "-z", "--add", "--replace", "--index-info"], tree.index);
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
  });

  /** Work trees git's walk is asked about alone: what each holds, and the options. */
  const walks: [string, (top: string) => void, GitUntrackedOptions?][] = [
    ["a file core.excludesFile leaves out", () => writeFileSync(join(ENV.HOME, "git", "ignore"), "a/new.txt\n")],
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
    const top = copy("commit");
    mkdirSync(join(ENV.HOME, "git"), { recursive: true });
    try {
      fill(top);
      const list = split(new GitRepository({ ...set, root: top, env: ENV }).untrackedSync({ ...set }));
      expect(list).toEqual(listed(top, set));
    } finally {
      rmSync(join(ENV.HOME, "git"), { recursive: true });
    }
  });

  it("answers for the work tree holding root, a linked one by its own index", () => {
    const top = copy("commit");
    const linked = join(TMP_DIR, `w${seq++}`);
    git(top, ["worktree", "add", "-q", linked]);
    writeFileSync(join(linked, "a", "only.txt"), "");
    appendFileSync(join(top, ".git", "info", "exclude"), "\n/left-out\n"); // read from the common git directory
    writeFileSync(join(linked, "left-out"), "");
    expect(split(new GitRepository({ root: join(linked, "a"), env: ENV }).untrackedSync())).toEqual(["a/only.txt", ""]);
    expect(listed(linked)).toEqual(["a/only.txt", ""]);
    expect(split(new GitRepository({ root: join(top, "b"), env: ENV }).untrackedSync())).toEqual([
      "a/new.txt",
      "b/new.log",
      "",
    ]);
  });

  it("lists in a submodule, whose own config names its work tree", () => {
    const top = copy("commit");
    const module = join(top, "module");
    git(top, ["init", "-q", "--separate-git-dir", join(top, ".git", "module"), "module"]);
    git(module, ["config", "core.worktree", "../../module"]);
    writeFileSync(join(module, "within"), "");
    expect(split(new GitRepository({ root: module, env: ENV }).untrackedSync())).toEqual(["within", ""]);
    expect(listed(module)).toEqual(["within", ""]);
  });

  it("answers for the work tree root leads to through a symlink, null for one that leads nowhere", () => {
    const top = copy("commit");
    const other = copy("commit");
    writeFileSync(join(other, "a", "other.txt"), "");
    const inside = join(top, "a", "link.log");
    const outside = join(TMP_DIR, `w${seq++}`);
    const nowhere = join(top, "a", "gone.log");
    symlinkSync(join(other, "a"), inside, "junction");
    symlinkSync(join(other, "a"), outside, "junction");
    symlinkSync(join(other, "gone"), nowhere, "junction");
    const list = ["a/new.txt", "a/other.txt", "b/new.log", ""];
    expect(split(new GitRepository({ root: inside, env: ENV }).untrackedSync())).toEqual(list);
    expect(split(new GitRepository({ root: outside, env: ENV }).untrackedSync())).toEqual(list);
    expect(new GitRepository({ root: nowhere, env: ENV }).untrackedSync()).toBeNull();
  });

  it.skipIf(isWindows)("finds a linked work tree's common directory through a .git that is a symlink", () => {
    const top = copy("commit");
    const linked = join(top, ".git", "worktrees", "w");
    mkdirSync(linked, { recursive: true });
    writeFileSync(join(linked, "HEAD"), "ref: refs/heads/w\n");
    writeFileSync(join(linked, "commondir"), "../..\n");
    const nested = join(top, "b", "nested");
    mkdirSync(nested);
    writeFileSync(join(nested, "f"), "");
    symlinkSync(linked, join(nested, ".git"));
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
    const name = `w${seq++}`;
    const top = join(TMP_DIR, name);
    git(TMP_DIR, ["init", "-q", "--object-format=sha256", name]);
    for (const file of ["in.txt", "new.txt"]) {
      writeFileSync(join(top, file), "");
    }
    git(top, ["add", "in.txt"]);
    expect(split(new GitRepository({ root: top, env: ENV }).untrackedSync())).toEqual(["new.txt", ""]);
  });

  it("lists nothing for no folders, where git given none lists everything", () => {
    expect(split(new GitRepository({ root: copy("commit"), env: ENV }).untrackedSync({ folders: [] }))).toEqual([""]);
  });

  it("reads indexFile in place of the work tree's index, one that does not exist as holding nothing", () => {
    const top = copy("commit");
    const indexFile = join(top, ".git", "other");
    const all = ["a/.gitignore", "a/in.txt", "a/new.txt", "b/in.txt", "b/new.log", ""];
    expect(split(new GitRepository({ root: top, env: ENV }).untrackedSync({ indexFile }))).toEqual(all);
    git(top, ["update-index", "--add", "a/new.txt"], "", { ...ENV, GIT_INDEX_FILE: indexFile });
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
    ["a split index", update("--split-index")],
    [
      "a sparse index",
      (top) => {
        git(top, ["reset", "-q", "--hard"]);
        git(top, ["sparse-checkout", "set", "--cone", "--sparse-index", "a"]);
      },
    ],
    ["a .gitignore read from the index", update("--skip-worktree", "a/.gitignore")],
    ["an index extension git must not skip", (top) => addIndexExtension(join(top, ".git", "index"), "zzzz")],
    ["an index that is none", (top) => writeFileSync(join(top, ".git", "index"), "DIRC, or not")],
    ["no git directory", (top) => rmSync(join(top, ".git", "HEAD"))],
    ["a work tree elsewhere", configure("[core]\n\tworktree = ../a\n")],
    ["an empty core.worktree", configure("[core]\n\tworktree =\n")],
    ["rules under another user's home", configure("[core]\n\texcludesFile = ~nobody/ignore\n")],
    ["rules where git is installed", configure("[core]\n\texcludesFile = %(prefix)/ignore\n")],
    ["a GIT_CONFIG_NOSYSTEM that is no boolean", () => {}, { env: { ...ENV, GIT_CONFIG_NOSYSTEM: "maybe" } }],
    ["a bare repository", configure("[core]\n\tbare = true\n")],
    ["ignored entries with no rules", () => {}, { ignored: true, excludeStandard: false }],
    [
      "names one only by core.ignoreCase",
      (top) => {
        configure("[core]\n\tignorecase = true\n")(top);
        git(top, ["update-index", "--add", "--index-info"], `100644 ${"1".repeat(40)}\tb/IN.txt\n`);
      },
    ],
    [
      "a folder the index also spells in another case",
      (top) => {
        configure("[core]\n\tignorecase = true\n")(top);
        mkdirSync(join(top, "C", "in"), { recursive: true });
        const entry = (name: string) => `100644 ${"1".repeat(40)}\t${name}\n`;
        git(top, ["update-index", "--add", "--index-info"], entry("C/one") + entry("c/two"));
      },
      { folders: ["C/in"] },
    ],
    [
      "config the environment counts",
      () => {},
      {
        env: {
          ...ENV,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.excludesFile",
          GIT_CONFIG_VALUE_0: join(TMP_DIR, "gone"),
        },
      },
    ],
    ["config git -c hands on", () => {}, { env: { ...ENV, GIT_CONFIG_PARAMETERS: "'core.ignorecase'='true'" } }],
    ["an absolute folder", () => {}, { folders: ["/gone"] }],
    ["a folder through ..", () => {}, { folders: ["a/../gone"] }],
    ["an empty folder name", () => {}, { folders: [""] }],
    [
      "a folder in a submodule",
      (top) => {
        mkdirSync(join(top, "sub", "in"), { recursive: true });
        git(top, ["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`]);
      },
      { folders: ["sub/in"] },
    ],
  ];
  if (!isWindows) {
    untellable.push(["a symlink asked for", (top) => symlinkSync("a", join(top, "link")), { folders: ["link"] }]);
  }
  it.each<[string, (top: string) => void, { folder?: string; env?: NodeJS.ProcessEnv }?]>([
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
    ["a root in the .git folder", () => {}, { folder: ".git" }],
    ["a core.excludesFile with no value", configure("[core]\n\texcludesFile\n")],
    ["a core.ignoreCase that is no boolean", configure("[core]\n\tignoreCase = maybe\n")],
    [
      "rules under an unknown user's home, set again later",
      configure("[core]\n\texcludesFile = ~no-such-user/ignore\n\texcludesFile = /gone\n"),
    ],
    ["rules under the home, which is not set", configure("[core]\n\texcludesFile = ~/ignore\n"), { env: NO_HOME }],
  ])("answers null, as tracked() does, where git stops at %s", (_, prepare, { folder = "", env = ENV } = {}) => {
    const top = copy("commit");
    prepare(top);
    const root = join(top, folder);
    expect(spawnSync("git", ["ls-files", "--others"], { cwd: root, env }).status).toBe(128);
    expect({
      rules: new GitRepository({ root, env }).untrackedSync(),
      noRules: new GitRepository({ root, env }).untrackedSync({ excludeStandard: false }),
      tracked: new GitRepository({ root, env }).trackedSync(),
    }).toEqual({ rules: null, noRules: null, tracked: null });
  });

  it("lists without the standard rules where only git can tell which file holds them", () => {
    const top = copy("commit");
    configure("[core]\n\texcludesFile = %(prefix)/ignore\n")(top);
    const options = { excludeStandard: false };
    expect(split(new GitRepository({ root: top, env: ENV, ...options }).untrackedSync({ ...options }))).toEqual(
      listed(top, options),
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
    const top = copy("commit");
    change(top);
    const list = split(new GitRepository({ root: top, env: ENV }).untrackedSync());
    expect(list).toEqual(listed(top));
    expect(list).toContain("a/new.txt");
  });

  it.each(untellable)("answers null: %s", async (_name, change, set = {}) => {
    const top = copy("commit");
    const options = { env: ENV, ...set, root: top };
    expect(new GitRepository({ root: top, env: ENV }).untrackedSync()).not.toBeNull();
    change(top);
    expect(new GitRepository(options).untrackedSync(options)).toBeNull();
    expect(await new GitRepository(options).untracked(options)).toBeNull();
  });

  it("reads past a .gitignore marked skip-worktree without the standard rules", () => {
    const top = copy("commit");
    update("--skip-worktree", "a/.gitignore")(top);
    const options = { excludeStandard: false };
    expect(split(new GitRepository({ ...options, root: top, env: ENV }).untrackedSync({ ...options }))).toEqual(
      listed(top, options),
    );
  });

  it.skipIf(isWindows || process.getuid?.() === 0)(
    "answers null for a folder it cannot read, not one it need not",
    () => {
      const top = copy("commit");
      const closed = join(top, "b", "closed");
      mkdirSync(closed);
      chmodSync(closed, 0);
      try {
        expect(new GitRepository({ root: top, env: ENV }).untrackedSync()).toBeNull();
        expect(split(new GitRepository({ root: top, env: ENV }).untrackedSync({ folders: ["a"] }))).toEqual([
          "a/new.txt",
          "",
        ]);
      } finally {
        chmodSync(closed, 0o755);
      }
    },
  );
});
