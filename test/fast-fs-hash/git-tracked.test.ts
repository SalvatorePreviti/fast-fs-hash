import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { GitTrackedOptions } from "fast-fs-hash";
import { gitTracked, gitTrackedSync } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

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

function git(cwd: string, args: string[], input = "", env = ENV): Buffer {
  return execFileSync("git", ["-c", "maintenance.auto=false", ...args], { cwd, env, input, stdio: "pipe" });
}

/** What git lists for the same options in `cwd`, a byte a character. */
function listed(cwd: string, options: GitTrackedOptions = {}): string {
  const args = ["--literal-pathspecs", "ls-files", "-z", ...(options.stage ? ["-s"] : [])];
  return git(cwd, [...args, "--", ...(options.folders ?? [])]).toString("latin1");
}

function answered(root: string, options: GitTrackedOptions = {}): string | null {
  return gitTrackedSync({ env: ENV, root, ...options })?.toString("latin1") ?? null;
}

let seq = 0;

/** A copy of the template `tree`. */
function copy(): string {
  const top = join(TMP_DIR, `w${seq++}`);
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

describe("gitTracked", () => {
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
      expect((await gitTracked({ ...set, root: top, env: ENV }))?.toString("latin1")).toBe(list);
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
    const top = copy();
    writeFileSync(join(top, "later"), "");
    git(top, ["add", "-N", "later"]);
    git(top, ["update-index", "--skip-worktree", "a/run"]);
    git(top, ["update-index", "--assume-unchanged", "top"]);
    expect(readFileSync(join(top, ".git", "index")).readUInt32BE(4)).toBe(3);
    const list = listed(top, { stage: true });
    expect(list).toContain("\tlater\0");
    expect(answered(top, { stage: true })).toBe(list);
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
    const top = copy();
    git(top, ["config", "core.precomposeUnicode", compose]);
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

  it("answers for root whatever repository and index the environment names", () => {
    const top = copy();
    const other = join(TMP_DIR, "unborn");
    const env = { ...ENV, GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, "none") };
    expect(answered(top, { env })).toBe(listed(top));
  });

  const alter = (change: (index: Buffer) => Buffer) => (top: string) => {
    const index = join(top, ".git", "index");
    writeFileSync(index, change(readFileSync(index)));
  };
  /** An extension of no known git added before the index's checksum, which git does not check. */
  const extend = (signature: string) =>
    alter((index) =>
      Buffer.concat([index.subarray(0, -20), Buffer.from(`${signature}\0\0\0\x02ab`), index.subarray(-20)]),
    );
  const configure = (text: string) => (top: string) => appendFileSync(join(top, ".git", "config"), text);

  it("lists past an index extension git may skip", () => {
    const top = copy();
    extend("ZZZZ")(top);
    expect(answered(top)).toBe(listed(top));
  });

  type Case = [string, (top: string) => void, GitTrackedOptions?];
  const refused: Case[] = [
    [
      "an index of a later version",
      alter((index) => {
        index.writeUInt32BE(5, 4);
        return index;
      }),
    ],
    ["an index extension it must not skip", extend("zzzz")],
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
    ["an index that is none", alter(() => Buffer.from("DIRC, or not"))],
    ["a repository of a later version", configure("[core]\n\trepositoryformatversion = 2\n")],
    [
      "a repository extension of a later version",
      configure("[core]\n\trepositoryformatversion = 1\n[extensions]\n\tlater = x\n"),
    ],
    ["config it cannot parse", configure("[core\n")],
    ["no git directory", (top) => rmSync(join(top, ".git", "HEAD"))],
    ["an empty folder name", () => {}, { folders: [""] }],
    ["a folder outside", () => {}, { folders: ["../gone"] }],
  ];
  if (!isWindows && process.getuid?.() !== 0) {
    refused.push(["an index it may not read", (top) => chmodSync(join(top, ".git", "index"), 0)]);
  }
  const untellable: Case[] = [
    ["an index cut short after its first entry", alter((index) => index.subarray(0, 12 + 72 + 20))],
    ["a bare repository", configure("[core]\n\tbare = true\n")],
    ["a split index", (top) => void git(top, ["update-index", "--split-index"])],
    [
      "a sparse index",
      (top) => {
        git(top, ["read-tree", "--empty"]);
        for (const name of ["kept", "left"]) {
          mkdirSync(join(top, name));
          writeFileSync(join(top, name, "f"), "");
        }
        git(top, ["add", "kept", "left"]);
        git(top, ["commit", "-qm", "s"]);
        git(top, ["sparse-checkout", "set", "--cone", "--sparse-index", "kept"]);
      },
    ],
    ["a work tree elsewhere", configure("[core]\n\tworktree = ../a\n")],
    [
      "config the environment counts",
      () => {},
      { env: { ...ENV, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.bare", GIT_CONFIG_VALUE_0: "false" } },
    ],
    ["config git -c hands on", () => {}, { env: { ...ENV, GIT_CONFIG_PARAMETERS: "'core.ignorecase'='true'" } }],
    ["an absolute folder", () => {}, { folders: ["/n"] }],
    ["a folder through ..", () => {}, { folders: ["n/../a"] }],
    ["a folder through .", () => {}, { folders: ["./n"] }],
    ["a folder with an empty part", () => {}, { folders: ["n//in"] }],
  ];
  const cases: [string, boolean, Case[1], Case[2]?][] = [
    ...refused.map(([name, change, set]): (typeof cases)[0] => [`git fails: ${name}`, true, change, set]),
    ...untellable.map(([name, change, set]): (typeof cases)[0] => [`only git can tell: ${name}`, false, change, set]),
  ];
  it.each(cases)("answers null where %s", async (_name, fails, change, set = {}) => {
    const top = copy();
    change(top);
    if (fails) {
      expect(() => listed(top, set)).toThrow();
    }
    expect(answered(top, set)).toBeNull();
    expect(await gitTracked({ env: ENV, root: top, ...set })).toBeNull();
  });

  it("answers null without a repository, in the .git folder and in a bare repository", () => {
    const top = copy();
    git(top, ["init", "-q", "--bare", "bare"]);
    expect(answered(join(TMP_DIR, "home"))).toBeNull();
    expect(answered(join(top, "gone"))).toBeNull();
    expect(answered(join(top, ".git"))).toBeNull();
    expect(answered(join(top, "bare", "refs"))).toBeNull();
  });
});
