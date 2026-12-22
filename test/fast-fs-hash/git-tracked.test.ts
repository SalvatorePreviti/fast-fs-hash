import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  cpSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { GitRepositoryOptions, GitTrackedOptions } from "fast-fs-hash";
import { GitRepository, GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vite-plus/test";

import { addIndexExtension } from "./_git-index";
import { keeper, madeIn } from "./_kept";
import { runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const TMP_DIR = tmpRoot("git-tracked");
const isWindows = process.platform === "win32";

/** git with no user or system config, a fixed identity; the calls read config by the same environment. */
const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: join(TMP_DIR, "home"),
  XDG_CONFIG_HOME: join(TMP_DIR, "home"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: undefined,
  GIT_CONFIG_PARAMETERS: undefined, // set when a `git -c` command's hook runs the suite
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

const git = (cwd: string, args: string[], input = "", env = ENV) => runGit(cwd, args, { env, input });

/** What git lists for the same options in `cwd`, a byte a character. */
function listed(cwd: string, options: GitTrackedOptions & GitRepositoryOptions = {}): string {
  const args = ["--literal-pathspecs", "ls-files", "-z", ...(options.stage ? ["-s"] : [])];
  return git(cwd, [...args, "--", ...(options.folders ?? [])], "", { ...ENV, ...options.env }).toString("latin1");
}

function answered(root: string, options: GitTrackedOptions & GitRepositoryOptions = {}): string | null {
  return new GitRepository({ env: ENV, root, ...options }).trackedSync({ ...options })?.toString("latin1") ?? null;
}

const kept = keeper(import.meta.filename).kept;
let seq = 0;

/** A copy of the template `tree`. */
function copy(): string {
  const top = join(madeIn(TMP_DIR), `w${seq++}`);
  cpSync(join(TMP_DIR, "tree"), top, { recursive: true });
  return top;
}

const entry = (mode: string, stage: number, name: string, width = 40) =>
  `${mode} ${"1a".repeat(width / 2)} ${stage}\t${name}\0`;

beforeAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(join(TMP_DIR, "home"), { recursive: true });
  git(TMP_DIR, ["init", "-q", "tree"]);
  git(TMP_DIR, ["init", "-q", "unborn"]);
  const tree = join(TMP_DIR, "tree");
  mkdirSync(join(tree, "a"));
  writeFileSync(join(tree, "a", "real"), "x");
  git(tree, ["add", "a"]);
  git(tree, ["commit", "-qm", "c"]);
  const entries = [
    entry("100755", 0, "a/run"),
    entry("120000", 0, "a/link"),
    entry("100644", 0, "a.b/f"),
    entry("100644", 1, "c/both"),
    entry("100755", 2, "c/both"),
    entry("100644", 3, "c/both"),
    entry("100644", 0, "line\nbreak\ttab"),
    entry("100644", 0, "n/f"),
    entry("100644", 0, "n/in/deep/f"),
    entry("100644", 0, "n-x/f"),
    entry("160000", 0, "sub"),
    entry("100644", 0, "top"),
    entry("100644", 0, `${"ét".normalize("NFC")}/f`),
  ];
  git(tree, ["update-index", "-z", "--index-info"], entries.join(""));
});

afterAll(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
});

describe("GitRepository.tracked", () => {
  describe.each([2, 4])("with an index of version %i", (version) => {
    let top = "";
    beforeAll(() => {
      top = copy();
      git(top, ["update-index", "--index-version", String(version)]);
    });

    it.each([{}, { stage: true }])("lists what git lists, with %o", async (set) => {
      const list = listed(top, set);
      expect(list).toContain("c/both\0");
      expect(answered(top, set)).toBe(list);
      expect((await new GitRepository({ ...set, root: top, env: ENV }).tracked({ ...set }))?.toString("latin1")).toBe(
        list,
      );
    });

    it.each([
      [["n"]],
      [["n/", "n-x", "a/run", "n/in"]],
      [["top/", "a/run/", "gone", "N"]],
      [["top", "c/both"]],
      [["sub"]],
      [["sub/"]],
      [["sub/in"]],
      [["n/in/deep/f/below", "n/i"]],
      [["ét".normalize("NFC")]],
    ])("lists in folders what git lists there: %j", (folders) => {
      expect(answered(top, { folders })).toBe(listed(top, { folders }));
      expect(answered(top, { folders, stage: true })).toBe(listed(top, { folders, stage: true }));
    });
  });

  it("lists entries to add, skipped and assumed unchanged (version 3)", () => {
    const top = kept(() => {
      const top = copy();
      writeFileSync(join(top, "later"), "");
      git(top, ["add", "-N", "later"]);
      git(top, ["update-index", "--skip-worktree", "a/run"]);
      git(top, ["update-index", "--assume-unchanged", "top"]);
      return top;
    });
    expect(readFileSync(join(top, ".git", "index")).readUInt32BE(4)).toBe(3);
    const list = listed(top, { stage: true });
    expect(list).toContain("\tlater\0");
    expect(answered(top, { stage: true })).toBe(list);
  });

  /** The names git tags as ones its status does not check: in lower case assumed unchanged, `S` skip-worktree. */
  const unchecked = (top: string) =>
    git(top, ["ls-files", "-v", "-z"])
      .toString("latin1")
      .split("\0")
      .filter((line) => /^[a-zS] /.test(line))
      .map((line) => `${line.slice(2)}\0`)
      .join("");

  it("lists with unchecked the entries assumed unchanged or marked skip-worktree alone", () => {
    const top = copy();
    writeFileSync(join(top, "later"), "");
    git(top, ["add", "-N", "later"]);
    expect(answered(top, { unchecked: true })).toBe("");
    git(top, ["update-index", "--skip-worktree", "a/run"]);
    git(top, ["update-index", "--assume-unchanged", "top"]);
    expect(unchecked(top)).toBe("a/run\0top\0");
    expect(answered(top, { unchecked: true })).toBe("a/run\0top\0");
    expect(answered(top, { unchecked: true, folders: ["a"], stage: true })).toBe(
      listed(top, { folders: ["a/run"], stage: true }),
    );
  });

  it("leaves out of unchecked what is on disk outside a sparse checkout, unless git is told to expect files there", () => {
    const top = join(TMP_DIR, "sparse");
    git(TMP_DIR, ["init", "-q", "sparse"]);
    for (const name of ["in/f", "out/back", "out/deep/er/f", "out/deep/er/g", "out/gone", "out/now-folder", "z/f"]) {
      mkdirSync(join(top, name, ".."), { recursive: true });
      writeFileSync(join(top, name), name);
    }
    git(top, ["add", "-A"]);
    git(top, ["commit", "-qm", "files"]);
    git(top, ["sparse-checkout", "set", "--cone", "--no-sparse-index", "in"]);
    const all = "out/back\0out/deep/er/f\0out/deep/er/g\0out/gone\0out/now-folder\0z/f\0";
    expect(unchecked(top)).toBe(all);
    expect(answered(top, { unchecked: true })).toBe(all);

    mkdirSync(join(top, "out", "now-folder"), { recursive: true });
    writeFileSync(join(top, "out", "back"), "changed");
    const left = "out/deep/er/f\0out/deep/er/g\0out/gone\0z/f\0";
    expect(unchecked(top)).toBe(left);
    expect(answered(top, { unchecked: true })).toBe(left);

    git(top, ["config", "sparse.expectFilesOutsideOfPatterns", "true"]);
    expect(unchecked(top)).toBe(all);
    expect(answered(top, { unchecked: true })).toBe(all);
  });

  it("lists SHA-256 object ids whole", () => {
    const top = join(TMP_DIR, "sha256");
    git(TMP_DIR, ["init", "-q", "--object-format=sha256", "sha256"]);
    const entries = entry("100644", 0, "a", 64) + entry("100644", 0, "b/c", 64);
    git(top, ["update-index", "-z", "--index-info"], entries);
    expect(answered(top, { stage: true })).toBe(entries);
    expect(answered(top)).toBe(listed(top));
  });

  it.each(["true", "false"])("finds a decomposed folder name as git does, core.precomposeUnicode %s", (compose) => {
    const top = kept(() => {
      const top = copy();
      git(top, ["config", "core.precomposeUnicode", compose]);
      return top;
    });
    const folders = ["ét".normalize("NFD")];
    expect(answered(top, { folders })).toBe(listed(top, { folders }));
  });

  it("lists nothing before the first add, nor for no folders, where git given none lists everything", () => {
    expect(answered(join(TMP_DIR, "unborn"))).toBe("");
    expect(answered(copy(), { folders: [] })).toBe("");
  });

  it("answers for the work tree holding root: from a folder in it, a linked one, of a bare repository too, a submodule, through a link", () => {
    const top = copy();
    const linked = `${top}-linked`;
    git(top, ["worktree", "add", "-q", linked]);
    expect(answered(linked)).toBe("a/real\0");
    expect(answered(join(linked, "a"))).toBe("a/real\0");
    expect(answered(join(top, "a"))).toBe(listed(top));

    const bare = `${top}-bare`;
    git(top, ["clone", "-q", "--bare", top, bare]);
    git(bare, ["worktree", "add", "-q", `${bare}-linked`]);
    expect(answered(`${bare}-linked`)).toBe("a/real\0");

    const module = join(top, "module");
    git(top, ["init", "-q", "--separate-git-dir", join(top, ".git", "module"), "module"]);
    git(module, ["config", "core.worktree", "../../module"]); // as git submodule add writes it
    git(module, ["update-index", "-z", "--index-info"], entry("100644", 0, "within"));
    expect(answered(module)).toBe("within\0");
    if (!isWindows) {
      symlinkSync(join(linked, "a"), join(top, "way"));
      expect(answered(join(top, "way"))).toBe("a/real\0");
    }
  });

  it("reads indexFile in place of the work tree's index, one that does not exist as holding nothing", () => {
    const top = copy();
    const indexFile = join(top, ".git", "other");
    expect(answered(top, { indexFile })).toBe("");
    git(top, ["update-index", "-z", "--index-info"], entry("100644", 0, "one"), { ...ENV, GIT_INDEX_FILE: indexFile });
    expect(answered(top, { indexFile })).toBe("one\0");
  });

  it("answers for the repository and the index the environment names", () => {
    const top = kept(() => copy());
    const other = join(TMP_DIR, "unborn");
    const index = join(top, ".git", "index");
    expect(answered(top, { env: { ...ENV, GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other } })).toBe("");
    expect(answered(other, { env: { ...ENV, GIT_INDEX_FILE: index } })).toBe(listed(top));
  });

  const alter = (change: (index: Buffer) => Buffer) => (top: string) => {
    const index = join(top, ".git", "index");
    writeFileSync(index, change(readFileSync(index)));
  };
  const configure = (text: string) => (top: string) => appendFileSync(join(top, ".git", "config"), text);

  it("lists past an index extension git may skip", () => {
    const top = kept(() => {
      const top = copy();
      addIndexExtension(join(top, ".git", "index"), "ZZZZ");
      return top;
    });
    expect(answered(top)).toBe(listed(top));
  });

  type Case = [string, (top: string) => void, (GitTrackedOptions & GitRepositoryOptions)?];
  const refused: Case[] = [
    [
      "an index of a later version",
      alter((index) => {
        index.writeUInt32BE(5, 4);
        return index;
      }),
    ],
    ["an index extension it must not skip", (top) => addIndexExtension(join(top, ".git", "index"), "zzzz")],
    [
      "entry flags of a later version",
      (top) => {
        git(top, ["update-index", "--skip-worktree", "a.b/f"]);
        alter((index) => {
          index.writeUInt16BE(0x8000, 12 + 62); // the first entry's second flags
          return index;
        })(top);
      },
    ],
    ["a repository of a later version", configure("[core]\n\trepositoryformatversion = 2\n")],
    [
      "a repository extension of a later version",
      configure("[core]\n\trepositoryformatversion = 1\n[extensions]\n\tlater = x\n"),
    ],
    ["config it cannot parse", configure("[core\n")],
    ["an empty core.worktree", configure("[core]\n\tworktree =\n")],
    ["a GIT_CONFIG_NOSYSTEM that is no boolean", () => {}, { env: { ...ENV, GIT_CONFIG_NOSYSTEM: "maybe" } }],
    [
      "config the environment counts and git refuses",
      () => {},
      { env: { ...ENV, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.bare", GIT_CONFIG_VALUE_0: "maybe" } },
    ],
    ["config of git -c in no quotes", () => {}, { env: { ...ENV, GIT_CONFIG_PARAMETERS: "core.ignorecase=true" } }],
    ["no git directory", (top) => rmSync(join(top, ".git", "HEAD"))],
    ["an empty folder name", () => {}, { folders: [""] }],
    ["a folder outside", () => {}, { folders: ["../gone"] }],
  ];
  if (!isWindows && process.getuid?.() !== 0) {
    refused.push(["an index it may not read", (top) => chmodSync(join(top, ".git", "index"), 0)]);
  }
  const untellable: Case[] = [["an absolute folder", () => {}, { folders: ["/n"] }]];
  const cases: [string, boolean, Case[1], Case[2]?][] = [
    ...refused.map(([name, change, set]): (typeof cases)[0] => [`git fails: ${name}`, true, change, set]),
    ...untellable.map(([name, change, set]): (typeof cases)[0] => [`only git can tell: ${name}`, false, change, set]),
  ];
  it.each(cases)("answers null where %s", async (_name, fails, change, set = {}) => {
    const top = kept(() => {
      const top = copy();
      change(top);
      return top;
    });
    if (fails) {
      expect(() => listed(top, set)).toThrow("exit 128:");
    }
    expect(answered(top, set)).toBeNull();
    expect(await new GitRepository({ env: ENV, root: top, ...set }).tracked({ ...set })).toBeNull();
  });

  const damaged: [name: string, fails: boolean, change: (top: string) => void][] = [
    [
      "an index of no entry shorter than its header and checksum",
      true,
      alter((index) => Buffer.concat([index.subarray(0, 8), Buffer.alloc(16)])),
    ],
    ["an index that is none", true, alter(() => Buffer.from("DIRC, or not"))],
    ["an index cut short after its first entry", false, alter((index) => index.subarray(0, 12 + 72 + 20))],
  ];
  it.each(damaged)("throws GitRepositoryDamagedError where %s", async (_name, fails, change) => {
    const top = kept(() => {
      const top = copy();
      change(top);
      return top;
    });
    if (fails) {
      expect(() => listed(top)).toThrow("exit 128:"); // git fails too
    }
    const expected = expect.objectContaining({
      code: "EDAMAGED",
      path: join(top, ".git", "index").replaceAll("\\", "/"),
      object: null,
    });
    expect(() => answered(top)).toThrow(expected);
    await expect(new GitRepository({ env: ENV, root: top }).tracked()).rejects.toBeInstanceOf(
      GitRepositoryDamagedError,
    );
  });

  it.skipIf(isWindows)("answers null for a FIFO as the index, never waiting for its writer", async () => {
    const indexFile = join(TMP_DIR, "fifo");
    execFileSync("mkfifo", [indexFile]);
    onTestFinished(() => {
      try {
        closeSync(openSync(indexFile, constants.O_WRONLY | constants.O_NONBLOCK)); // ends a read still waiting
      } catch {
        // none waits
      }
    });
    expect(await new GitRepository({ root: copy(), env: ENV }).tracked({ indexFile })).toBeNull();
  });

  it("answers null without a repository, lists the index in the .git folder and a bare one, and looks above a .git that is none", () => {
    const top = copy();
    git(top, ["init", "-q", "--bare", "bare"]);
    expect(answered(join(TMP_DIR, "home"))).toBeNull();
    expect(answered(join(top, "gone"))).toBeNull();
    expect(answered(join(top, ".git"))).toBe(listed(top));
    expect(answered(join(top, "bare", "refs"))).toBe("");
    expect(answered(join(top, ".git"), { unchecked: true })).toBeNull(); // asks the work tree
    mkdirSync(join(top, "a", ".git"));
    expect(answered(join(top, "a"))).toBe(listed(top));
  });
});
