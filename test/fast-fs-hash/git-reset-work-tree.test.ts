import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";

import { GitRepository, GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, describe, expect, it, onTestFinished } from "vite-plus/test";

import { BOTH_FORMATS } from "./_git-cases";
import { dataOf, imported } from "./_git-import";
import { addIndexExtension } from "./_git-index";
import { keeper, madeIn } from "./_kept";
import { ordinaryConfig } from "./_ordinary-config";
import { askGitSync, readGit, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const ROOT = tmpRoot("git-reset-work-tree");
const isWindows = process.platform === "win32";
const env = {
  ...process.env,
  GIT_CEILING_DIRECTORIES: ROOT,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};
const RESET = ["read-tree", "--reset", "-u", "--no-recurse-submodules", "--no-sparse-checkout"];

const { shared, nextOf, copied } = keeper(import.meta.filename);

mkdirSync(ROOT, { recursive: true });
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** A text; a program's, `run`; a link's target, `link`; or a submodule, at one commit or another. */
type File = string | { readonly run: string } | { readonly link: string } | { readonly module: 2 | 3 };
type Files = Readonly<Record<string, File>>;

const put = (root: string, files: Files): void => {
  for (const [path, file] of Object.entries(files)) {
    const at = join(root, path);
    mkdirSync(dirname(at), { recursive: true });
    if (typeof file === "string") {
      writeFileSync(at, file);
    } else if ("run" in file) {
      writeFileSync(at, file.run);
      chmodSync(at, 0o755);
    } else if ("link" in file) {
      symlinkSync(file.link, at);
    } else {
      mkdirSync(at);
    }
  }
};

const drop = (root: string, ...paths: string[]): void => {
  for (const path of paths) {
    rmSync(join(root, path), { recursive: true });
  }
};

const empty = (root: string): void => drop(root, ...readdirSync(root).filter((name) => name !== ".git"));

const git = (root: string, ...args: string[]): string => runGit(root, args, { env }).toString();

/** A table's name in a reftable, its random end apart. */
const TABLE = /(0x[0-9a-f]{12}-0x[0-9a-f]{12})-[0-9a-f]{8}/g;

/** All there is below `root`, but in its .git: each folder, file with its mode and bytes, and link. */
const onDisk = (root: string, below = ""): string[] =>
  readdirSync(join(root, below))
    .sort()
    .filter((name) => below !== "" || name !== ".git")
    .flatMap((name) => {
      const path = join(below, name);
      const at = join(root, path);
      const stat = lstatSync(at);
      return stat.isSymbolicLink()
        ? [`${path} -> ${readlinkSync(at)}`]
        : stat.isDirectory()
          ? [`${path}/`, ...onDisk(root, path)]
          : [`${path} ${(stat.mode & 0o7777).toString(8)} ${readFileSync(at, "latin1")}`.replace(TABLE, "$1")];
    });

/** The number at `at` as an index of version 4 has it (gitformat-index(5), "offset encoding"), and where it ends. */
function offsetAt(index: Buffer, at: number): [value: number, end: number] {
  let value = index[at]! & 0x7f;
  while (index[at]! & 0x80) {
    value = ((value + 1) << 7) | (index[++at]! & 0x7f);
  }
  return [value, at + 1];
}

/** The version of the index of `root`; each of its entries, its mode, id, flags and name, and of a submodule whether a
 *  stat is recorded; and in `stale` each whose file git would read again, by a stat that is not the one recorded: none
 *  of a submodule or one marked skip-worktree, whose stat git does not ask. */
function indexed(root: string): { version: number; entries: string[]; stale: string[] } {
  const index = readFileSync(indexOf(root));
  const oidBytes = /objectformat = sha256/i.test(readFileSync(join(root, ".git", "config"), "utf8")) ? 32 : 20;
  const entries: string[] = [];
  const stale: string[] = [];
  const version = index.readUInt32BE(4);
  let name = "";
  for (let at = 12; entries.length < index.readUInt32BE(8);) {
    const flags = at + 40 + oidBytes;
    const extended = index.readUInt16BE(flags) & 0x4000 ? index.readUInt16BE(flags + 2) : 0;
    const [cut, from] = version === 4 ? offsetAt(index, flags + (extended ? 4 : 2)) : [0, flags + (extended ? 4 : 2)];
    const end = index.indexOf(0, from);
    name = (version === 4 ? name.slice(0, name.length - cut) : "") + index.toString("utf8", from, end);
    const of = lstatSync(join(root, name), { bigint: true, throwIfNoEntry: false });
    const second = 1_000_000_000n;
    const own = of && [
      of.ctimeNs / second,
      of.ctimeNs % second,
      of.mtimeNs / second,
      of.mtimeNs % second,
      of.dev,
      of.ino,
      of.uid,
      of.gid,
      of.size,
    ];
    const recorded = [0, 4, 8, 12, 16, 20, 28, 32, 36].map((field) => index.readUInt32BE(at + field));
    const mode = index.readUInt32BE(at + 24).toString(8);
    if (
      mode !== "160000" &&
      !(extended & 0x4000) &&
      !own?.every((value, i) => Number(BigInt.asUintN(32, value)) === recorded[i])
    ) {
      stale.push(name);
    }
    const marks = [
      index.readUInt16BE(flags) >> 12,
      extended.toString(16),
      ...(mode === "160000" ? [recorded.some(Boolean)] : []),
    ];
    entries.push([mode, index.toString("hex", at + 40, flags), ...marks, name].join(" "));
    at = version === 4 ? end + 1 : at + ((end - at + 8) & ~7);
  }
  return { version, entries, stale };
}

/** The files and the index, and what git says of the two. */
const said = (root: string) => ({
  disk: onDisk(root),
  ...indexed(root),
  status: git(root, "status", "--porcelain", "--ignored", "-uall"),
  lock: existsSync(join(root, ".git", "index.lock")),
  mode: (lstatSync(indexOf(root)).mode & 0o7777).toString(8),
});

/** What a call that changes nothing leaves: every inode and time of change, and the index's bytes. */
const untouched = (root: string, below = ""): string[] =>
  readdirSync(join(root, below))
    .sort()
    .flatMap((name) => {
      const path = join(below, name);
      const stat = lstatSync(join(root, path), { bigint: true });
      if (below === "" && name === ".git") {
        const index = join(root, path, "index");
        return [existsSync(index) ? readFileSync(index, "latin1") : "", readdirSync(join(root, path)).join()];
      }
      return [`${path} ${stat.ino} ${stat.ctimeNs}`, ...(stat.isDirectory() ? untouched(root, path) : [])];
    });

interface Made {
  readonly root: string;
  /** A folder beside it, with a file `f`. */
  readonly outside: string;
  /** The tree wanted. */
  readonly tree: string;
  /** The commit it is at. */
  readonly commit: string;
}

/** The commits submodules are at. */
const MODULES = [2, 3].map(
  (mark) =>
    `reset refs/heads/module\n\ncommit refs/heads/module\nmark :${mark}\ncommitter a <a@b.c> 170000000${mark} +0000\ndata 0\n\n`,
);

const committed = (files: Files): (string | Buffer)[] => [
  ...(Object.values(files).some((file) => typeof file !== "string" && "module" in file) ? MODULES : []),
  "reset refs/heads/main\n\ncommit refs/heads/main\nmark :1\ncommitter a <a@b.c> 1700000000 +0000\ndata 0\n",
  ...Object.entries(files).flatMap(([path, file]) => {
    if (typeof file !== "string" && "module" in file) {
      return [`M 160000 :${file.module} ${path}\n`];
    }
    const [mode, text] =
      typeof file === "string" ? ["100644", file] : "run" in file ? ["100755", file.run] : ["120000", file.link];
    return [`M ${mode} inline ${path}\n`, ...dataOf(text)];
  }),
  "\nget-mark :1\n",
];

/** A repository at a commit of `first` that holds the tree of `wanted` too, each object a file: made once for every
 *  row of the two, which takes a copy. */
const built = (init: readonly string[], first: Files, wanted: Files): Made =>
  shared(JSON.stringify([init, first, wanted]), () => {
    const folder = join(madeIn(ROOT), "made");
    const root = join(folder, "tree");
    const outside = join(folder, "outside");
    mkdirSync(root, { recursive: true });
    put(outside, { f: "outside" });
    git(root, "init", "-q", "--template=", "-b", "main", ...init);
    const [other, commit] = imported(root, [...committed(wanted), ...committed(first)], { env }, 1000);
    git(root, "read-tree", "--reset", "-u", "HEAD");
    return { root, outside, tree: git(root, "rev-parse", `${other}^{tree}`).trim(), commit: commit! };
  });

/** A copy of what {@link built} gives, then changed by `change`. */
function make(
  init: readonly string[],
  first: Files,
  wanted: Files,
  change?: (root: string, outside: string) => void,
): Made {
  const made = copied(built(init, first, wanted));
  change?.(made.root, made.outside);
  return made;
}

/** The id the index of `root` has for the file `path`. */
const idIn = (root: string, path: string): string =>
  indexed(root)
    .entries.find((entry) => entry.endsWith(` ${path}`))!
    .split(" ")[1]!;

/** Adds a line to the repository's config, as git config does. */
const configure = (root: string, key: string, value: string): void => {
  const [, section, name, last] = /^([^.]+)\.(?:(.+)\.)?([^.]+)$/.exec(key)!;
  const head = name === undefined ? section : `${section} "${name}"`;
  appendFileSync(join(root, ".git", "config"), `[${head}]\n\t${last} = ${value}\n`);
};

const open = (root: string): GitRepository => new GitRepository({ root, env });

const indexOf = (root: string): string => join(root, ".git", "index");

const ALL: Files = {
  a: "a\n",
  "run.sh": { run: "#!\n" },
  "d/x": "x\n",
  "d/y": "",
  link: { link: "a" },
  out: { link: "/" },
};

/** [the case, the commit there, the tree wanted, what was done to the files since] */
type Case = [name: string, first: Files, wanted: Files, change?: (root: string, outside: string) => void];

const AS_GIT: Case[] = [
  [
    "an empty tree with no index",
    ALL,
    ALL,
    (root) => {
      empty(root);
      rmSync(join(root, ".git", "index"));
    },
  ],
  [
    "another tree, nothing done",
    ALL,
    { ...ALL, a: "b\n", "run.sh": "#!\n", "d/x": { run: "x\n" }, new: "n", link: "a" },
  ],
  ["the empty tree", ALL, {}],
  [
    "files changed, gone and of another kind, untracked ones beside",
    { ...ALL, ".gitignore": "ignored\n" },
    { ...ALL, ".gitignore": "ignored\n" },
    (root) => {
      drop(root, "d/x", "link", "run.sh", "out");
      put(root, {
        a: "changed",
        "d/u": "u",
        ignored: "i",
        "d/ignored": "i",
        link: "no link",
        "run.sh": { link: "a" },
      });
    },
  ],
  ["a file touched", ALL, ALL, (root) => utimesSync(join(root, "a"), 1e9, 1e9)],
  [
    "a file of another mode, which the index's times do not tell",
    ALL,
    ALL,
    (root) => {
      chmodSync(join(root, "a"), 0o600);
      git(root, "read-tree", "HEAD"); // records no stat: by whole seconds git may miss a change just after the add
    },
  ],
  ["a file made a program", ALL, ALL, (root) => chmodSync(join(root, "a"), 0o755)],
  [
    "folders emptied, one but for an untracked file, one gone before",
    { a: "a", "d/e/f": "f", "k/f": "f", "gone/s/f": "f", "file/s/f": "f" },
    { a: "a" },
    (root) => {
      put(root, { "k/u": "u" });
      drop(root, "gone/s", "file/s/f");
    },
  ],
  ["a file to a folder, a link too", { n: "n", l: { link: "n" } }, { "n/f": "f", "l/f": "f" }],
  ["a folder to a file", { "n/f": "f", "n/g/h": "h", "n-": "-" }, { n: "n", "n-": "-" }],
  [
    "a folder to a link, half of it gone",
    { "n/f": "f", "n/g/h": "h" },
    { n: { link: "." } },
    (root) => drop(root, "n/g/h"),
  ],
  [
    "a file not wanted where a folder is now",
    { a: "a", n: "n" },
    { a: "a" },
    (root) => {
      drop(root, "n");
      put(root, { "n/u": "u" });
    },
  ],
  [
    "a file not wanted behind a link out of the tree",
    { a: "a", "n/f": "f" },
    { a: "a" },
    (root) => {
      drop(root, "n");
      put(root, { n: { link: "../outside" } });
    },
  ],
  [
    "a tracked link out of the tree that becomes a folder",
    { a: "a", n: { link: "../outside" } },
    { a: "a", "n/f": "inside" },
  ],
  [
    "a tracked file made a link out of the tree",
    { f: "a" },
    { f: "b" },
    (root, outside) => {
      drop(root, "f");
      symlinkSync(join(outside, "f"), join(root, "f"));
    },
  ],
  [
    "folders whose names start alike",
    { "n/f": "f", "n0/f": "f", "n0/g/h": "h" },
    { "n/f": "g", "n0/f": "g", "n0/g/h": "i", "n00/f": "f" },
  ],
  [
    "settings that change nothing",
    { a: "a" },
    { a: "b", n: "n" },
    (root) => {
      for (const [key, value] of [
        ["core.eol", "lf"],
        ["core.eol", "native"],
        ["core.sharedRepository", "umask"],
        ["core.splitIndex", "false"],
        ["core.fsmonitor", "false"],
        ["core.ignoreStat", "false"],
      ] as const) {
        configure(root, key, value);
      }
    },
  ],
  [
    "attributes given and taken back, and eol=lf",
    { a: "a\n" },
    { a: "$Id$\n", ".gitattributes": "a ident eol=lf\na !ident\n" },
  ],
  ["a tracked .gitattributes the tree does not have", { a: "a\n", ".gitattributes": "a ident\n" }, { a: "$Id$\n" }],
  [
    "text=auto, which changes nothing here",
    { a: "a\n" },
    { a: "a\nb\n", ".gitattributes": "* text=auto\n*.x eol=lf\n" },
  ],
  [
    "a .gitattributes of the disk that the tree replaces",
    { a: "a\n", ".gitattributes": "a ident\n" },
    { a: "$Id$\n", ".gitattributes": "a -ident\n" },
    (root) => put(root, { ".gitattributes": "a eol=crlf\n" }),
  ],
  [
    "core.autocrlf input, a file with CRLF ends in either tree",
    { a: "a\r\nb\n", c: "c\r\n" },
    { a: "a\nb\r\n", c: "c\r\n", n: "n\r\n" },
    (root) => {
      configure(root, "core.autocrlf", "true");
      configure(root, "core.autocrlf", "input");
    },
  ],
  [
    "files git converts: ident, line ends, encodings, a macro",
    { a: "a\n", "d/f": "f\n", ".gitattributes": "a eol=crlf\n" },
    {
      a: "$Id$ a\n",
      auto: "a\nb\n",
      mixed: "a\r\nb\n",
      utf16: "\xe9\n",
      marked: "$Id$\n",
      none: "",
      "d/f": "f\ng\n",
      "d/.gitattributes": "f crlfs",
      ".gitattributes": [
        "[attr]crlfs text eol=crlf",
        "a ident",
        "auto text=auto eol=crlf",
        "mixed text=auto eol=crlf",
        "utf16 working-tree-encoding=utf-16le",
        "marked working-tree-encoding=UTF-16LE-BOM text eol=crlf ident",
        "none working-tree-encoding=utf-16",
        "",
      ].join("\n"),
    },
  ],
  [
    "a file that git converts as it stands, and one it makes a program",
    { a: "a\n", "run.sh": "#!\n", ".gitattributes": "* eol=crlf\n" },
    { a: "a\n", "run.sh": { run: "#!\n" }, ".gitattributes": "* eol=crlf\n" },
  ],
  [
    "CRLF by info/attributes",
    { a: "a\n" },
    { a: "b\n", n: "n\n" },
    (root) => put(root, { ".git/info/attributes": "n eol=crlf\n" }),
  ],
  [
    "core.autocrlf true after an input",
    { a: "a\n" },
    { a: "b\n", crlf: "a\r\nb\n", binary: "\0\n" },
    (root) => {
      configure(root, "core.autocrlf", "input");
      configure(root, "core.autocrlf", "true");
    },
  ],
  [
    "core.eol crlf, for text alone",
    { a: "a\n" },
    { a: "b\n", n: "n\n", ".gitattributes": "n text\n" },
    (root) => configure(root, "core.eol", "crlf"),
  ],
  [
    "submodules wanted: nothing there, a folder, what holds files, a tracked file or folder",
    { a: "a", file: "f", "folder/f": "f", "mine/f": "f" },
    {
      a: "b",
      "d/new": { module: 2 },
      empty: { module: 2 },
      held: { module: 2 },
      file: { module: 2 },
      folder: { module: 2 },
      mine: { module: 2 },
    },
    (root) => {
      mkdirSync(join(root, "empty"));
      put(root, { "held/u": "u", "mine/u": "u" });
    },
  ],
  [
    "submodules not wanted: empty, gone, one that holds a file or a repository",
    {
      a: "a",
      "d/empty": { module: 2 },
      "e/gone": { module: 2 },
      held: { module: 2 },
      own: { module: 2 },
    },
    { a: "b" },
    (root) => {
      drop(root, "e/gone");
      cpSync(join(root, ".git"), join(root, "own/.git"), { recursive: true });
      drop(root, "own/.git/index"); // of stats that are another copy's
      put(root, { "held/u": "u" });
    },
  ],
  [
    "submodules at another commit, as they are or gone, and one whose folder gets files",
    {
      own: { module: 2 },
      same: { module: 2 },
      gone: { module: 2 },
      other: { module: 2 },
      s: { module: 2 },
    },
    {
      own: { module: 3 },
      same: { module: 2 },
      gone: { module: 2 },
      other: { module: 3 },
      "s/f": "f",
    },
    (root) => {
      drop(root, "gone");
      cpSync(join(root, ".git"), join(root, "own/.git"), { recursive: true });
      drop(root, "own/.git/index"); // of stats that are another copy's
      put(root, { "same/u": "u" });
    },
  ],
  [
    "submodule.recurse, with no submodule",
    { a: "a" },
    { a: "b" },
    (root) => configure(root, "submodule.recurse", "true"),
  ],
  [
    "core.autocrlf input, over a core.eol of crlf",
    { a: "a\n" },
    { a: "b\n", n: "n\n", ".gitattributes": "n text\n" },
    (root) => {
      configure(root, "core.eol", "crlf");
      configure(root, "core.autocrlf", "input");
    },
  ],
  [
    "an index of version 4, split in two files",
    { ...ALL, "d/xy": "x\n", "d/xyz/a": "a\n" },
    { ...ALL, "d/xy": "y\n", "d/xz": "z\n" },
    (root) => git(root, "update-index", "--index-version", "4", "--split-index"),
  ],
  [
    "files marked assume-unchanged, skip-worktree or to be added, some changed",
    { a: "a", b: "b", c: "c", d: "d", e: "e", f: "f" },
    { a: "a", b: "B", c: "c", d: "D", n: "n", f: "f" },
    (root) => {
      put(root, { n: "mine", o: "mine" });
      git(root, "add", "-N", "n", "o");
      git(root, "update-index", "--assume-unchanged", "a", "b", "f");
      git(root, "update-index", "--skip-worktree", "c", "d", "e");
      put(root, { a: "changed", c: "changed" });
    },
  ],
  [
    "submodules marked skip-worktree, the folder of one gone, a file in the place of another",
    { a: "a", gone: { module: 2 }, file: { module: 2 } },
    { a: "b", gone: { module: 2 }, file: { module: 2 } },
    (root) => {
      git(root, "update-index", "--skip-worktree", "gone", "file");
      drop(root, "gone", "file");
      put(root, { file: "mine" });
    },
  ],
  [
    "conflicts, of a file as one side has it, one of another content and one not wanted",
    { a: "a", c: "c", d: "d", e: "e" },
    { a: "a", c: "c", d: "D" },
    (root) => {
      const id = idIn(root, "a");
      const sides = ["c", "d", "e"].map((path) => {
        const own = idIn(root, path);
        const gone = `0 ${"0".repeat(id.length)}\t${path}\n`;
        return gone + [id, own, id].map((side, i) => `100644 ${side} ${i + 1}\t${path}\n`).join("");
      });
      runGit(root, ["update-index", "--index-info"], { env, input: sides.join("") });
      put(root, { c: "<<<<<<<\n" });
    },
  ],
  [
    "no index, under feature.manyFiles",
    { a: "a", "d/f": "f" },
    { a: "b", "d/f": "f", "d/g": "g" },
    (root) => {
      empty(root);
      rmSync(indexOf(root));
      configure(root, "feature.manyFiles", "true");
    },
  ],
  ["core.sharedRepository group", { a: "a" }, { a: "b" }, (root) => configure(root, "core.sharedRepository", "group")],
  ["a filter no config has", { a: "a\n" }, { a: "b\n", n: "n\n", ".gitattributes": "* filter=x\n" }],
  ["core.splitIndex", ALL, { a: "b\n" }, (root) => configure(root, "core.splitIndex", "true")],
  [
    "core.fsmonitor, a program that names no file changed",
    ALL,
    { ...ALL, a: "b\n" },
    (root) => {
      put(root, { ".git/monitor": { run: "#!/bin/sh\nprintf 'now\\0'\n" } });
      configure(root, "core.fsmonitor", ".git/monitor");
      git(root, "update-index", "--fsmonitor");
      put(root, { a: "changed\n" });
    },
  ],
  [
    "core.fsmonitor set no more",
    ALL,
    { ...ALL, a: "b\n" },
    (root) => {
      put(root, { ".git/monitor": { run: "#!/bin/sh\nprintf 'now\\0'\n" } });
      git(root, "-c", "core.fsmonitor=.git/monitor", "update-index", "--fsmonitor");
    },
  ],
  [
    "a conflict resolved, an index read by threads",
    { ...ALL, c: "c" },
    { ...ALL, a: "b\n" },
    (root) => {
      const id = idIn(root, "c");
      const input = `0 ${"0".repeat(id.length)}\tc\n100644 ${id} 1\tc\n100644 ${id} 2\tc\n`;
      configure(root, "index.threads", "2");
      runGit(root, ["update-index", "--index-info"], { env, input });
      git(root, "add", "c");
    },
  ],
];

describe.skipIf(isWindows).each(BOTH_FORMATS)("GitRepository.resetWorkTree in %s", (_, init) => {
  it.each(AS_GIT)("leaves what git does: %s", async (_name, first, wanted, change) => {
    const ours = make(init, first, wanted, change);
    const gits = nextOf(built(init, first, wanted), ({ root, outside, tree }) => {
      change?.(root, outside);
      git(root, ...RESET, tree);
      if (readdirSync(join(root, ".git")).some((name) => name.startsWith("sharedindex."))) {
        git(root, "-c", "core.splitIndex=false", "update-index", "--force-write-index"); // whole, as indexed() reads one
      }
      return { left: said(root), outside: onDisk(outside) };
    });
    const repository = open(ours.root);
    expect(await repository.resetWorkTree(ours.tree)).toBe(true);
    const left = said(ours.root);
    expect(left).toEqual(gits.left);
    expect(left).toMatchObject({ stale: [], lock: false });
    expect(onDisk(ours.outside)).toEqual(gits.outside);
    // Again, by the index it wrote: nothing is left to do
    const before = untouched(ours.root);
    expect(repository.resetWorkTreeSync(ours.tree)).toBe(true);
    expect(untouched(ours.root)).toEqual(before);
  });
});

describe.skipIf(isWindows)("GitRepository.resetWorkTree", () => {
  const [, init] = BOTH_FORMATS[0]!;

  describe("under `filters: true`", () => {
    /** Texts in git's packets (gitprotocol-common(5)), null the one that ends some. */
    const packets = (...lines: (string | null)[]) =>
      lines.map((line) => (line === null ? "0000" : (line.length + 4).toString(16).padStart(4, "0") + line)).join("");
    const hello = (can: string) => packets("git-filter-server\n", "version=2\n", null, `capability=${can}\n`, null);
    const made = (text: string) => packets("status=success\n", null, text, null, null);
    /** A process that says what is in .git/says, and logs what it is asked. */
    const SAYING = 'echo start >>"$LOG"; cat .git/says; tee -a "$LOG" >/dev/null';

    /** A copy whose filter x the config has as `driver`, its process saying `says`; `log`: what its programs log. */
    const filtered = (first: Files, wanted: Files, driver: Readonly<Record<string, string>>, says = "") => {
      const own = make(init, first, wanted, (root) => {
        put(root, { ".git/says": says });
        for (const [key, value] of Object.entries(driver)) {
          configure(root, `filter.x.${key}`, `"${value.replace(/["\\]/g, "\\$&")}"`);
        }
      });
      const log = join(own.outside, "log");
      return { ...own, env: { ...env, LOG: log }, log: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
    };

    const X = { a: "a\n", ".gitattributes": "* filter=x\n.gitattributes !filter\n" };
    const XN = { ...X, a: "b\n", "it's %f": "n\n", "d/e": "" };

    it.each<[string, Files, Readonly<Record<string, string>>, string?]>([
      ["smudge, by the file's name", XN, { smudge: 'echo %f %%f >>"$LOG"; echo %f; cat', clean: "cat" }],
      [
        "smudge, after the line ends and the ids",
        { ...XN, a: "b $Id$\n", ".gitattributes": "[a-z]* filter=x ident text eol=crlf" },
        { smudge: "od -An -c" },
      ],
      [
        "a filter that only cleans, for which git holds a file whole as it puts the ids in",
        { ...X, a: "$$Id$ $Id:x y$\n", ".gitattributes": "* filter=x ident\n.gitattributes !filter !ident\n" },
        { clean: "cat" },
      ],
      ["a smudge that fails", XN, { smudge: 'echo start >>"$LOG"; cat; exit 1' }],
      ["a smudge that is no program", XN, { smudge: "none-to-start" }],
      [
        "a process",
        XN,
        { process: SAYING, smudge: "none-to-start" },
        hello("smudge") + made("A") + made("B") + made("C"),
      ],
      ["a process that cannot smudge", XN, { process: SAYING, required: "false" }, hello("clean")],
      ["a process that gives up", XN, { process: SAYING }, hello("smudge") + packets("status=abort\n", null)],
      [
        "a process that fails for one file",
        XN,
        { process: SAYING },
        hello("smudge") + packets("status=error\n", null) + made("B") + made("C"),
      ],
      [
        "a process of another protocol",
        XN,
        { process: 'echo start >>"$LOG"; cat .git/says' },
        packets("git-filter-server\n", "version=3\n", null),
      ],
    ])("runs what git does, each as often: %s", (_name, wanted, driver, says) => {
      const left = [true, false].map((ours) => {
        const { root, tree, env: own, log } = filtered(X, wanted, driver, says);
        if (ours) {
          expect(new GitRepository({ root, env: own, filters: true }).resetWorkTreeSync(tree)).toBe(true);
        } else {
          runGit(root, [...RESET, tree], { env: own });
        }
        return { log: log(), disk: onDisk(root), ...indexed(root) };
      });
      expect(left[0]).toEqual(left[1]);
      expect(left[0]!.stale).toEqual([]);
    });

    it.each([
      ["a clean", { clean: 'echo clean %f >>"$LOG"; cat', smudge: 'echo smudge %f >>"$LOG"; cat' }, "", "smudge n\n"],
      [
        "one process for that and for what is written",
        { process: SAYING },
        packets("git-filter-server\n", "version=2\n", null, "capability=clean\n", "capability=smudge\n", null) +
          made("a\n") +
          made("N") +
          made("a\n"), // git asks of a racy file again as it writes the index
        "command=smudge",
      ],
    ])("keeps a file whose filter alone tells it unchanged, as git, by %s", (_name, driver, says, writes) => {
      const wanted = { ...X, n: "n\n", ".gitattributes": "* filter=x text eol=crlf\n.gitattributes !filter\n" };
      const left = [true, false].map((ours) => {
        const { root, tree, env: own, log } = filtered(X, wanted, driver, says);
        utimesSync(join(root, "a"), 1e9, 1e9);
        runGit(root, ["update-index", "--refresh"], { env: own });
        utimesSync(indexOf(root), 1e9, 1e9); // as old as the file: its stat tells nothing
        const before = lstatSync(join(root, "a")).ino;
        if (ours) {
          expect(new GitRepository({ root, env: own, filters: true }).resetWorkTreeSync(tree)).toBe(true);
        } else {
          runGit(root, [...RESET, tree], { env: own });
        }
        expect(log()).toContain(writes);
        return { disk: onDisk(root), ...indexed(root), kept: lstatSync(join(root, "a")).ino === before };
      });
      expect(left[0]).toEqual(left[1]);
      expect(left[0]).toMatchObject({ kept: true });
    });

    it("leaves no lock where its worker thread is ended while a program runs", async () => {
      const { root, tree, env: own, log } = filtered(X, XN, { smudge: 'echo start >>"$LOG"; exec sleep 600' });
      const workerData = { mode: "git-reset", root, env: own, tree };
      const worker = new Worker(new URL("./_worker-thread-helper.mjs", import.meta.url), { workerData });
      onTestFinished(() => void worker.terminate());
      await expect.poll(log, { timeout: 20_000 }).toBe("start\n");
      expect(existsSync(join(root, ".git", "index.lock"))).toBe(true);
      await worker.terminate();
      expect(existsSync(join(root, ".git", "index.lock"))).toBe(false);
      expect(readFileSync(join(root, "a"), "utf8")).toBe("a\n");
    });

    it("throws where a required one fails, that file and those after it left as they were", async () => {
      const {
        root,
        tree,
        env: own,
      } = filtered(X, XN, { smudge: "case %f in a) cat;; *) exit 1;; esac", clean: "cat", required: "true" });
      put(root, { "it's %f": "" });
      git(root, "add", "it's %f");
      put(root, { a: "mine", "it's %f": "mine" });
      const index = readFileSync(indexOf(root));
      const reset = new GitRepository({ root, env: own, filters: true }).resetWorkTree(tree);
      await expect(reset).rejects.toMatchObject({ code: "EIO", message: expect.stringContaining("d/e") });
      expect(readFileSync(join(root, "a"), "utf8")).toBe("b\n");
      expect(readFileSync(join(root, "it's %f"), "utf8")).toBe("mine");
      expect(readFileSync(indexOf(root))).toEqual(index);
      expect(existsSync(join(root, ".git", "index.lock"))).toBe(false);
    });

    it("answers null, nothing changed, for a required one of no command", () => {
      const { root, tree } = filtered(X, XN, { required: "true" });
      const before = untouched(root);
      const told: string[] = [];
      const repository = new GitRepository({ root, env, filters: true, onNull: (...all) => told.push(all.join(": ")) });
      expect(repository.resetWorkTreeSync(tree)).toBeNull();
      expect(told).toEqual(["resetWorkTree: attribute filter a"]);
      expect(untouched(root)).toEqual(before);
    });

    it("starts none where a file the index does not list is in the way, left as it is", () => {
      const { root, tree, env: own, log } = filtered(X, XN, { smudge: 'echo start >>"$LOG"; cat' });
      put(root, { d: "mine" });
      const before = untouched(root);
      expect(new GitRepository({ root, env: own, filters: true }).resetWorkTreeSync(tree)).toBeNull();
      expect(log()).toBe("");
      expect(untouched(root)).toEqual(before);
    });

    it("starts none without it to write by a filter that only cleans", () => {
      const { root, tree, env: own, log } = filtered(X, XN, { clean: 'echo start >>"$LOG"; cat' });
      expect(new GitRepository({ root, env: own }).resetWorkTreeSync(tree)).toBe(true);
      const kept = `.gitattributes 644 ${X[".gitattributes"]}`;
      expect(onDisk(root)).toEqual([kept, "a 644 b\n", "d/", "d/e 644 ", "it's %f 644 n\n"]);
      expect(log()).toBe("");
    });

    it("starts none without it, nor in a repository another user owns", () => {
      const driver = { smudge: 'echo start >>"$LOG"; cat', clean: 'echo start >>"$LOG"; cat' };
      const { root, tree, env: own, log } = filtered(X, XN, driver);
      const before = untouched(root);
      const others = { ...own, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
      expect(new GitRepository({ root, env: own }).resetWorkTreeSync(tree)).toBeNull();
      expect(new GitRepository({ root, env: others, filters: true }).resetWorkTreeSync(tree)).toBeNull();
      expect(log()).toBe("");
      expect(untouched(root)).toEqual(before);
    });
  });

  it("lets git see a file change that skip-worktree hid in the index's own second", () => {
    const [ours, gits] = [true, false].map((mine) => {
      const files = { a: "a", s: "s", t: "t" };
      const { root, tree } = make(init, files, { ...files, a: "b" }, (root) => {
        const old = (path: string) => utimesSync(path, 1e9, 1e9);
        configure(root, "core.trustctime", "false");
        ["s", "t"].forEach((path) => old(join(root, path)));
        git(root, "add", "s", "t");
        git(root, "update-index", "--skip-worktree", "s", "t");
        put(root, { s: "x" });
        old(join(root, "s"));
        old(indexOf(root));
      });
      if (mine) {
        expect(open(root).resetWorkTreeSync(tree)).toBe(true);
      } else {
        git(root, ...RESET, tree);
      }
      git(root, "update-index", "--no-skip-worktree", "s", "t");
      return git(root, "status", "--porcelain");
    });
    expect(ours).toBe(gits);
    expect(ours).toContain(" M s\n");
  });

  it("writes a file to be added that the tree has empty, as git does", () => {
    const [ours, gits] = [true, false].map((mine) => {
      const { root, tree } = make(init, { a: "a" }, { a: "a", n: "" }, (root) => {
        put(root, { n: "mine" });
        git(root, "add", "-N", "n");
      });
      if (mine) {
        expect(open(root).resetWorkTreeSync(tree)).toBe(true);
      } else {
        git(root, ...RESET, tree);
      }
      return said(root);
    });
    expect(ours).toEqual(gits);
    expect(ours!.disk).toContain("n 644 ");
  });

  it("keeps a file that is as the index has it, and takes a commit's id", () => {
    const { root, commit } = make(init, ALL, ALL);
    const others = Object.keys(ALL).filter((path) => path !== "a");
    const inodes = () => others.map((path) => lstatSync(join(root, path)).ino);
    const before = inodes();
    writeFileSync(join(root, "a"), "changed");
    expect(open(root).resetWorkTreeSync(commit)).toBe(true);
    expect(inodes()).toEqual(before);
    expect(said(root)).toMatchObject({ status: "", stale: [] });
  });

  it.each([
    ["an untracked cache whose first name is past its end", "UNTR", "ab"],
    ["one whose last name has no end", "UNTR", `\x01a${"x".repeat(36 + 36 + 4 + 20 + 20)}`],
    ["one cut in its ids", "UNTR", `\x01a${"x".repeat(100)}`],
    ["an extension git does not know and may pass over", "XYZW", "ab"],
  ])("drops of the index what does not read, as git: %s", (_name, id, data) => {
    const { root, tree } = make(init, ALL, { a: "b\n" });
    addIndexExtension(indexOf(root), id, data);
    expect(open(root).resetWorkTreeSync(tree)).toBe(true);
    expect(readFileSync(indexOf(root)).includes(id)).toBe(false);
    expect(said(root)).toMatchObject({ disk: ["a 644 b\n"], stale: [] });
  });

  // git status writes its untracked cache into the index, where a repository or the user asks for one
  it.each<[string, (root: string) => void]>([
    ["an ordinary global config", () => {}],
    ["a cache update-index alone asked for", (root) => git(root, "update-index", "--untracked-cache")],
  ])("leaves what git does, reset again after each git status: %s", (name, ask) => {
    const files = { ...ALL, ".gitignore": "*.log\n", "d/.gitignore": "x.*\n" };
    const next = { ...ALL, ".gitignore": "*.tmp\n", "e/f": "f" };
    /** What is left of each round, `reset` doing it. */
    const rounds = ({ root, tree, commit }: Made, reset: (id: string, own: NodeJS.ProcessEnv) => void) => {
      const own = {
        ...env,
        GIT_OPTIONAL_LOCKS: "1",
        ...(name.startsWith("an ordinary") && { GIT_CONFIG_GLOBAL: ordinaryConfig(join(dirname(root), "ordinary")) }),
      };
      const status = () => runGit(root, ["status", "--porcelain"], { env: own }).toString();
      const cached = () => readFileSync(indexOf(root)).includes("UNTR");
      ask(root);
      status();
      const left = [tree, commit, tree].map((id, round) => {
        expect(cached()).toBe(true);
        put(root, { a: `changed ${round}`, [`d/u${round}`]: "u", "d/x.y": "y", "m.log": "l", "m.tmp": "t" });
        reset(id, own);
        expect(cached()).toBe(true);
        return { disk: onDisk(root), ...indexed(root), status: status() };
      });
      runGit(root, ["update-index", "--refresh"], { env: own });
      runGit(root, ["fsck", "--strict"], { env: own });
      return left;
    };
    const ours = make(init, files, next);
    let repository: GitRepository | undefined;
    const left = rounds(ours, (id, own) => {
      repository ??= new GitRepository({ root: ours.root, env: own });
      expect(repository.resetWorkTreeSync(id)).toBe(true);
    });
    expect(left).toEqual(
      nextOf(built(init, files, next), (gits) =>
        rounds(gits, (id, own) => runGit(gits.root, [...RESET, id], { env: own })),
      ),
    );
    left.forEach((each, round) => expect(each.status).toContain(`?? d/u${round}`));
  });

  it("fills a linked work tree just added, and a folder named by GIT_WORK_TREE with its own index", () => {
    const { root, tree, outside } = make(init, { a: "a" }, ALL);
    const linked = join(dirname(root), "linked");
    git(root, "worktree", "add", "-q", "--no-checkout", "--detach", linked);
    expect(open(linked).resetWorkTreeSync(tree)).toBe(true);
    expect(git(linked, "diff-files", "--raw")).toBe("");
    const filled = ["ours", "gits"].map((name) => {
      const to = join(outside, name);
      mkdirSync(to);
      const own = { ...env, GIT_WORK_TREE: to, GIT_INDEX_FILE: join(outside, `${name}.index`) };
      if (name === "ours") {
        expect(new GitRepository({ root, env: own }).resetWorkTreeSync(tree)).toBe(true);
      } else {
        runGit(root, [...RESET, tree], { env: own });
      }
      return [onDisk(to), readGit(root, ["ls-files", "-s"], { env: own }).toString()];
    });
    expect(filled[0]).toEqual(filled[1]);
    expect(onDisk(linked)).toEqual(filled[0]![0]);
    expect(onDisk(root)).toEqual(["a 644 a"]);
  });

  /** A copy of what `change` makes of the repository of the two trees, and what it gives: git runs in it once. */
  const staged = <T>(first: Files, wanted: Files, change: (made: Made) => T): Made & { readonly given: T } =>
    copied(nextOf(built(init, first, wanted), (made) => ({ ...made, given: change(made) })));

  const A: Files = { a: "a" };
  const AN: Files = { a: "b", n: "new" };
  const ANF: Files = { a: "b", "n/f": "new" };
  const config =
    (key: string, value: string) =>
    (root: string): void => {
      configure(root, key, value);
    };
  /** The index with each `from` in it now `to`, of the same length. */
  const renamed = (root: string, from: string, to: string): void => {
    const index = join(root, ".git", "index");
    writeFileSync(
      index,
      readFileSync(index, "latin1").replaceAll(from, () => to),
      "latin1",
    );
  };
  /** [the case, the reason told, as Case's others] */
  type Refused = [name: string, why: string, first: Files, wanted: Files, change?: Case[3]];
  const refused: Refused[] = [
    ["an untracked file in the way", "in the way n", A, AN, (root) => put(root, { n: "mine" })],
    ["an ignored file in the way", "in the way n", { ...A, ".gitignore": "n" }, AN, (root) => put(root, { n: "mine" })],
    ["an untracked link in the way", "in the way n", A, AN, (root) => put(root, { n: { link: "a" } })],
    ["an untracked folder in the way", "in the way n", A, AN, (root) => put(root, { "n/mine": "mine" })],
    ["an empty folder in the way", "in the way n", { a: "a", z: "z" }, AN, (root) => mkdirSync(join(root, "n"))],
    ["an untracked file where a folder goes", "in the way n", A, ANF, (root) => put(root, { n: "mine" })],
    [
      "an untracked link out where a folder goes",
      "in the way n",
      A,
      ANF,
      (root, outside) => symlinkSync(outside, join(root, "n")),
    ],
    [
      "a tracked folder now a link out",
      "in the way n",
      { "n/f": "f" },
      ANF,
      (root, outside) => {
        drop(root, "n");
        symlinkSync(outside, join(root, "n"));
      },
    ],
    [
      "a tracked folder moved out, with a link to it",
      "in the way n",
      { "n/f": "f" },
      { "n/f": "f" },
      (root, outside) => {
        renameSync(join(root, "n"), join(outside, "n"));
        put(root, { n: { link: "../outside/n" } });
      },
    ],
    ["a .GITATTRIBUTES", "attribute file .GITATTRIBUTES", A, { ...AN, ".GITATTRIBUTES": "n eol=crlf" }],
    [
      "an untracked file in a folder that becomes a file",
      "in the way n/u",
      { "n/f": "f" },
      AN,
      (root) => put(root, { "n/u": "mine" }),
    ],
    [
      "one in a folder of its own there",
      "in the way n/g",
      { "n/f": "f", z: "z" },
      AN,
      (root) => put(root, { "n/g/u": "mine" }),
    ],
    [
      "a pipe in the place of a file in a folder that becomes a file",
      "in the way n/p",
      { "n/f": "f", "n/p": "p" },
      AN,
      (root) => {
        drop(root, "n/p");
        execFileSync("mkfifo", [join(root, "n/p")]);
      },
    ],
    [
      "an empty folder in one that becomes a file",
      "in the way n/g",
      { "n/f": "f", z: "z" },
      AN,
      (root) => mkdirSync(join(root, "n/g")),
    ],
    [
      "a tracked file now a folder of others",
      "in the way n",
      { n: "n" },
      AN,
      (root) => {
        drop(root, "n");
        put(root, { "n/mine": "mine" });
      },
    ],
    [
      "a repository in a folder to write in",
      "in the way n/.git",
      { "n/f": "f" },
      ANF,
      (root) => put(root, { "n/.git": "gitdir: x" }),
    ],
    [
      "a file git filters",
      "attribute filter n",
      A,
      { ...AN, ".gitattributes": "n filter=x" },
      config("filter.x.smudge", "none-to-start"),
    ],
    [
      "an untracked file in the way of one git converts",
      "in the way n",
      A,
      { ...AN, ".gitattributes": "n eol=crlf ident" },
      (root) => put(root, { n: "mine\r\n" }),
    ],
    [
      "a file git gives CRLF by an untracked .gitattributes",
      "attribute file .gitattributes",
      A,
      AN,
      (root) => put(root, { ".gitattributes": "n eol=crlf" }),
    ],
    ["a submodule that becomes a file", "submodule s", { ...A, s: { module: 2 } }, { ...A, s: "s" }],
    ["a folder holding one that becomes a file", "in the way d/s", { ...A, "d/s": { module: 2 } }, { ...AN, d: "d" }],
    ...(
      [
        ["not wanted", "s", {}],
        ["wanted as it is", "s", { s: { module: 2 } }],
        ["wanted at another commit", "s", { s: { module: 3 } }],
        ["with a file in it wanted", "s", { "s/f": "f" }],
        ["with one in it wanted", "s", { "s/t": { module: 2 } }],
        ["with its folder wanted as a file", "d/s", { d: "d" }],
        ["with its folder wanted as one", "d/s", { d: { module: 2 } }],
      ] as const
    ).flatMap(([what, at, wanted]) =>
      (["file", "link"] as const).map((kind): Refused => [
        `a user's ${kind} where a submodule is listed, ${what}`,
        `in the way ${at}`,
        { ...A, [at]: { module: 2 } },
        { ...AN, ...wanted },
        (root, outside) => {
          drop(root, at);
          put(root, { [at]: kind === "file" ? "mine" : { link: outside } });
        },
      ]),
    ),
    [
      "a submodule wanted where an untracked file is",
      "in the way s",
      A,
      { ...A, s: { module: 2 } },
      (root) => put(root, { s: "mine" }),
    ],
    [
      "a file to write in a submodule's own repository",
      "in the way s/.git",
      { ...A, s: { module: 2 } },
      { ...A, "s/f": "f" },
      (root) => put(root, { "s/.git/HEAD": "x" }),
    ],
    [
      "submodule.recurse, a submodule wanted",
      "config submodule.recurse",
      A,
      { ...A, s: { module: 2 } },
      config("submodule.recurse", "true"),
    ],
    [
      "submodule.recurse, one not wanted",
      "config submodule.recurse",
      { ...A, s: { module: 2 } },
      A,
      config("submodule.recurse", "true"),
    ],
    ["a core.autocrlf git refuses", "config of a value git refuses", A, AN, config("core.autocrlf", "maybe")],
    ["a boolean git refuses", "config of a value git refuses", A, AN, config("core.fileMode", "maybe")],
    [
      "a config git cannot read",
      "config not read",
      A,
      AN,
      (root) => writeFileSync(join(root, ".git/config"), "[core\n", { flag: "a" }),
    ],
    [
      "a core.hooksPath of a user not there",
      "config core.hookspath",
      A,
      AN,
      config("core.hooksPath", "~no-such-user/h"),
    ],
    [
      "a file only its filter can tell",
      "attribute filter a",
      { ...A, ".gitattributes": "a filter=x" },
      { ...A, ".gitattributes": "a filter=x" },
      (root) => {
        configure(root, "filter.x.clean", "none-to-start");
        utimesSync(join(root, "a"), 1e9, 1e9);
      },
    ],
    ["core.fileMode false", "config core.filemode", A, AN, config("core.fileMode", "false")],
    ["core.symlinks false", "config core.symlinks", A, AN, config("core.symlinks", "false")],
    [
      "a core.sharedRepository git refuses",
      "config core.sharedrepository",
      A,
      AN,
      config("core.sharedRepository", "0440"),
    ],
    ["core.ignoreStat", "config core.ignorestat", A, AN, config("core.ignoreStat", "true")],
    ["index.maxPathLen", "config index.maxpathlen", A, AN, config("index.maxPathLen", "0")],
    ["core.sparseCheckout", "config core.sparsecheckout", A, AN, config("core.sparseCheckout", "true")],
    ["attr.tree", "config attr.tree", A, AN, config("attr.tree", "HEAD")],
    ["a filter's setting git refuses", "config filter.x.required", A, AN, config("filter.x.required", "maybe")],
    ["another setting git refuses", "config of a value git refuses", A, AN, config("core.abbrev", "nonsense")],
    ["a core.worktree elsewhere", "root not the top of the work tree", A, AN, config("core.worktree", "../../outside")],
    [
      "an index that is a link",
      "index a link",
      A,
      AN,
      (root) => {
        renameSync(join(root, ".git/index"), join(root, ".git/real"));
        symlinkSync("real", join(root, ".git/index"));
      },
    ],
    ["a hook of the config", "config hook.x.event", A, AN, config("hook.x.event", "post-index-change")],
    [
      "a hook",
      "hook post-index-change",
      A,
      AN,
      (root) => put(root, { ".git/hooks/post-index-change": { run: "#!/bin/sh\n" } }),
    ],
    [
      "a hook in core.hooksPath",
      "hook post-index-change",
      { ...A, "h/post-index-change": { run: "#!/bin/sh\n" } },
      { ...AN, "h/post-index-change": { run: "#!/bin/sh\n" } },
      config("core.hooksPath", "h"),
    ],
    [
      "an index naming a path out of the tree",
      "name ../outside/f",
      { "zz/outside/f": "f" },
      AN,
      (root) => renamed(root, "zz/outside/f", "../outside/f"),
    ],
    [
      "an index naming a path with an empty folder",
      "name zz//f",
      { "zzz/f": "f" },
      AN,
      (root) => renamed(root, "zzz/f", "zz//f"),
    ],
    [
      "an index naming a path from the root",
      "name /zz/f",
      { "zzz/f": "f" },
      AN,
      (root) => renamed(root, "zzz/f", "/zz/f"),
    ],
    [
      "an index naming a path in .git",
      "name .git/config",
      { "zgit/config": "f" },
      AN,
      (root) => renamed(root, "zgit/config", ".git/config"),
    ],
    [
      "a .gitattributes that is a link",
      "attribute file .gitattributes",
      A,
      { ...AN, attributes: "n eol=crlf", ".gitattributes": { link: "attributes" } },
    ],
  ];
  const refusedOfGit: Refused[] = [
    [
      "a file only the filter of an untracked .gitattributes can tell, that one not in the way",
      "file a",
      A,
      A,
      (root) => {
        put(root, { ".gitattributes": "a filter=x" });
        configure(root, "filter.x.clean", "none-to-start");
        utimesSync(join(root, "a"), 1e9, 1e9);
      },
    ],
    ...["--assume-unchanged", "--skip-worktree"].flatMap((mark) =>
      Object.entries({ "another wanted": AN, "not wanted": { n: "new" } }).map(([what, wanted]): Refused => [
        `a changed file marked ${mark}, ${what}`,
        "index mark a",
        A,
        wanted,
        (root) => {
          git(root, "update-index", mark, "a");
          put(root, { a: "changed" });
        },
      ]),
    ),
    ...Object.entries({ "a user's file": "in the way c", "a file wanted, nothing there": "submodule c" }).map(
      ([what, why]): Refused => [
        `${what} where one side of a conflict is a submodule`,
        why,
        { ...A, c: "c", s: { module: 2 } },
        { ...AN, s: { module: 2 }, ...(why === "submodule c" && { c: "c" }) },
        (root) => {
          const sides = `100644 ${idIn(root, "c")} 1\tc\n160000 ${idIn(root, "s")} 2\tc\n`;
          runGit(root, ["update-index", "--force-remove", "c"], { env });
          runGit(root, ["update-index", "--index-info"], { env, input: sides });
          if (why === "submodule c") {
            drop(root, "c");
          }
        },
      ],
    ),
    ["an index that may hold folders", "index sparse", A, AN, (root) => addIndexExtension(indexOf(root), "sdir", "")],
    [
      "a replaced object",
      "object replaced",
      A,
      AN,
      (root) => {
        const other = runGit(root, ["hash-object", "-w", "--stdin"], { env, input: "other" }).toString().trim();
        git(root, "replace", idIn(root, "a"), other);
      },
    ],
  ];

  /** Expects the call to answer null for the reason `why` and change nothing. */
  const expectRefused = ({ root, outside }: Made, tree: string, why: string, own: NodeJS.ProcessEnv = env): void => {
    const before = untouched(root);
    const beside = onDisk(outside);
    const told: string[] = [];
    const onNull = (...all: string[]) => told.push(all.join(": "));
    expect(new GitRepository({ root, env: own, onNull }).resetWorkTreeSync(tree)).toBeNull();
    expect(told).toEqual([`resetWorkTree: ${why}`]);
    expect(untouched(root)).toEqual(before);
    expect(onDisk(outside)).toEqual(beside);
  };

  it.each(refused)("answers null, nothing changed: %s", (_name, why, first, wanted, change) => {
    const repository = make(init, first, wanted, change);
    expectRefused(repository, repository.tree, why);
  });

  it.each(refusedOfGit)("answers null, nothing changed: %s", (_name, why, first, wanted, change) => {
    const repository = staged(first, wanted, ({ root, outside }) => change?.(root, outside));
    expectRefused(repository, repository.tree, why);
  });

  it.each([
    ["GIT_ATTR_SOURCE", "env GIT_ATTR_SOURCE", () => ({ GIT_ATTR_SOURCE: "HEAD" })],
    [
      "a git that does not tell the system's config",
      "config of the system",
      (outside: string) => ({ PATH: join(outside, "script"), GIT_CONFIG_NOSYSTEM: undefined, GIT_ATTR_NOSYSTEM: "1" }),
    ],
  ])("answers null, nothing changed: %s", (_name, why, own) => {
    const repository = make(init, A, AN);
    put(repository.outside, { "script/git": { run: "#!/bin/sh\nexit 1\n" } });
    expectRefused(repository, repository.tree, why, { ...env, ...own(repository.outside) });
  });

  it("looks for the hook in a core.hooksPath below the home", () => {
    const repository = make(init, A, AN, config("core.hooksPath", "~/h"));
    const { root, outside, tree } = repository;
    const own = { ...env, HOME: outside };
    put(outside, { "h/post-index-change": { run: "#!/bin/sh\n" } });
    expectRefused(repository, tree, "hook post-index-change", own);
    drop(outside, "h/post-index-change");
    expect(new GitRepository({ root, env: own }).resetWorkTreeSync(tree)).toBe(true);
    expect(onDisk(root)).toEqual(["a 644 b", "n 644 new"]);
  });

  it.skipIf(process.getuid?.() === 0)("answers null, nothing changed: a top not to be listed", () => {
    const { root, tree } = make(init, A, AN);
    const before = onDisk(root);
    const told: string[] = [];
    const onNull = (_method: string, why: string) => told.push(why);
    chmodSync(root, 0o300);
    try {
      expect(new GitRepository({ root, env, onNull }).resetWorkTreeSync(tree)).toBeNull();
    } finally {
      chmodSync(root, 0o755);
    }
    expect(told).toEqual([`folder ${realpathSync(root)}`]);
    expect(onDisk(root)).toEqual(before);
  });

  it("tells each of many calls at once its own reason", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `n${i}`);
    const root = make(init, A, A, (top) => put(top, Object.fromEntries(names.map((name) => [name, "mine"])))).root;
    const id = idIn(root, "a");
    const input = names.map((name) => `100644 blob ${id}\t${name}\n`).join("\n");
    const trees = runGit(root, ["mktree", "--batch"], { env, input }).toString().trim().split("\n");
    const told: string[] = [];
    const repository = new GitRepository({ root, env, onNull: (_method, why) => told.push(why) });
    expect(await Promise.all(trees.map((tree) => repository.resetWorkTree(tree)))).toEqual(names.map(() => null));
    expect(told.sort()).toEqual(names.map((name) => `in the way ${name}`).sort());
  });

  it("answers null for an empty GIT_INDEX_FILE, with no lock asked for in the process's own folder", () => {
    const repository = make(init, A, AN);
    const cwd = process.cwd();
    put(repository.outside, { ".lock": "another's" });
    process.chdir(repository.outside);
    try {
      expectRefused(repository, repository.tree, "env GIT_INDEX_FILE", { ...env, GIT_INDEX_FILE: "" });
    } finally {
      process.chdir(cwd);
    }
  });

  it("answers null, no index made: a GIT_WORK_TREE that is not there, for the empty tree too", () => {
    const { root, outside, tree } = make(init, A, {});
    const own = { ...env, GIT_WORK_TREE: join(outside, "gone"), GIT_INDEX_FILE: join(outside, "index") };
    const told: string[] = [];
    const onNull = (_method: string, why: string) => told.push(why);
    expect(new GitRepository({ root, env: own, onNull }).resetWorkTreeSync(tree)).toBeNull();
    expect(told).toEqual(["repository without a work tree"]);
    expect(onDisk(outside)).toEqual(["f 644 outside"]);
  });

  const mktree = (root: string, input: string): string =>
    runGit(root, ["mktree", "-z", "--missing"], { env, input }).toString().trim();
  /** A tree of the names, each one's file `a`'s, as no git command would add them. */
  const treeOf = (root: string, ...names: string[]): string =>
    mktree(root, names.map((name) => `100644 blob ${idIn(root, "a")}\t${name}\0`).join(""));

  const LONG_NAME = "n".repeat(256);
  it("answers null, nothing changed: names git refuses or no folder holds", () => {
    const repository = staged(A, A, ({ root }) =>
      [".git", ".GIT", "..", LONG_NAME].map((name) => {
        const tree = treeOf(root, "b", name);
        return [name, tree, mktree(root, `040000 tree ${tree}\tn\0`)] as const;
      }),
    );
    for (const [name, tree, above] of repository.given) {
      const fault = name === ".." ? "an entry named '.' or '..'" : "an entry macOS or Windows may take for '.git'";
      const why = (path: string) => (name === LONG_NAME ? `name ${path}` : `tree ${fault}: '${path}'`);
      expectRefused(repository, tree, why(name));
      expectRefused(repository, above, why(`n/${name}`));
    }
  });

  it("answers null, nothing changed: a path of too many folders, or too long", () => {
    const repository = staged(A, A, ({ root }) =>
      [`${"d/".repeat(101)}f`, `${`${"p".repeat(200)}/`.repeat(25)}f`].map((path) => {
        const other = join(root, ".git", "other");
        const own = { ...env, GIT_INDEX_FILE: other };
        const input = `100644 ${idIn(root, "a")}\t${path}\n`;
        runGit(root, ["update-index", "--add", "--index-info"], { env: own, input });
        const tree = readGit(root, ["write-tree"], { env: own }).toString().trim();
        rmSync(other);
        return [path, tree] as const;
      }),
    );
    repository.given.forEach(([path, tree]) => expectRefused(repository, tree, `name ${path}`));
  });

  it("never deletes a file by the name another entry has in other letters", () => {
    const repository = make(init, { MMM1: "1", nnn1: "1" }, { nnn1: "1" }, (root) => renamed(root, "MMM1", "NNN1"));
    if (process.platform === "darwin") {
      expectRefused(repository, repository.tree, "name NNN1");
    } else {
      expect(open(repository.root).resetWorkTreeSync(repository.tree)).toBe(true);
      expect(onDisk(repository.root)).toEqual(["MMM1 644 1", "nnn1 644 1"]);
    }
  });

  it("takes names that differ by case or are not ASCII only where each is a file of its own", () => {
    const all = [
      ["A", "a"],
      ["a", "é"],
    ];
    const repository = staged(A, A, ({ root }) => all.map((names) => treeOf(root, ...names)));
    const root = repository.root;
    for (const [i, names] of all.entries()) {
      const tree = repository.given[i]!;
      if (process.platform === "darwin") {
        expectRefused(repository, tree, `name ${names[1]}`);
      } else {
        expect(open(root).resetWorkTreeSync(tree)).toBe(true);
        expect(said(root)).toMatchObject({ disk: names.map((name) => `${name} 644 a`), stale: [] });
      }
    }
  });

  it.each([
    ["the blob of a file", "100644 blob", "n"],
    ["the blob of a link", "120000 blob", "n"],
    ["the blob of a .gitattributes", "100644 blob", ".gitattributes"],
    ["a folder's tree", "040000 tree", "n"],
  ])(
    "throws where %s is gone, and answers null where another repository may have it, nothing changed",
    (_name, kind, path) => {
      const repository = staged(A, A, ({ root, tree }) =>
        mktree(root, `${kind} ${"1".repeat(tree.length)}\t${path}\0`),
      );
      const { root, given: tree } = repository;
      const before = untouched(root);
      expect(() => open(root).resetWorkTreeSync(tree)).toThrow(GitRepositoryDamagedError);
      expect(untouched(root)).toEqual(before);
      configure(root, "remote.origin.promisor", "true");
      expectRefused(repository, tree, `object of ${path}${kind.endsWith("tree") ? "/" : ""}`);
    },
  );

  it("answers null, nothing changed, for a commit whose tree a partial clone may fetch, and for that tree", () => {
    const { root: from, outside, tree, commit } = make(init, ALL, ALL);
    configure(from, "uploadpack.allowFilter", "true");
    const root = join(dirname(from), "partial");
    git(from, "clone", "-q", "--no-checkout", "--filter=tree:0", `file://${from}`, root);
    const partial = { root, outside, tree, commit };
    expectRefused(partial, commit, `object of ${commit}`);
    expectRefused(partial, tree, `object of ${tree}`);
    const blob = runGit(root, ["hash-object", "-w", "--stdin"], { env, input: "here\n" }).toString().trim();
    for (const id of ["HEAD", blob]) {
      expect(() => open(root).resetWorkTreeSync(id), id).toThrow(TypeError);
    }
  });

  it("throws, nothing changed, where the tree's file is a commit", () => {
    const { root, given: tree } = staged(A, A, (made) => {
      const input = Buffer.concat([Buffer.from("100644 n\0"), Buffer.from(made.commit, "hex")]);
      const write = ["hash-object", "-t", "tree", "-w", "--literally", "--stdin"];
      return runGit(made.root, write, { env, input }).toString().trim();
    });
    const before = untouched(root);
    expect(() => open(root).resetWorkTreeSync(tree)).toThrow(GitRepositoryDamagedError);
    expect(untouched(root)).toEqual(before);
  });

  it("answers null from a folder below the top, named or not, in a bare repository and where there is none", () => {
    const { root, outside, tree, commit } = staged({ "d/f": "f" }, ANF, (made) =>
      git(made.outside, "clone", "-q", "--bare", made.root, "bare"),
    );
    const named = { ...env, GIT_DIR: join(root, ".git"), GIT_WORK_TREE: root };
    const told: string[] = [];
    const onNull = (_method: string, reason: string) => told.push(reason);
    for (const [at, id, own] of [
      [join(root, "d"), tree, env],
      [join(root, "d"), tree, named],
      [join(outside, "bare"), commit, env],
      [outside, tree, env],
    ] as const) {
      expect(new GitRepository({ root: at, env: own, onNull }).resetWorkTreeSync(id)).toBeNull();
    }
    expect(told).toEqual([
      "root not the top of the work tree",
      "root not the top of the work tree",
      "repository without a work tree",
      "repository not found, or a file of it too large",
    ]);
    expect(onDisk(root)).toEqual(["d/", "d/f 644 f"]);
    expect(new GitRepository({ root, env: named }).resetWorkTreeSync(tree)).toBe(true);
    expect(onDisk(root)).toEqual(["a 644 b", "n/", "n/f 644 new"]);
  });

  it("makes no folder for an index in a missing one, as git, and an index in one that is there", () => {
    const { root, outside, tree } = make(init, A, A);
    const at = (index: string) => ({ ...env, GIT_INDEX_FILE: join(outside, index) });
    const gone = new GitRepository({ root, env: at("gone/index") });
    empty(root);
    for (const write of [() => gone.resetWorkTreeSync(tree), () => gone.writeIndexSync(tree)]) {
      expect(write).toThrow(expect.objectContaining({ code: "ENOENT" }));
    }
    expect(askGitSync(root, [...RESET, tree], { env: at("gone/index") }).code).toBe(128);
    expect(onDisk(outside)).toEqual(["f 644 outside"]);
    expect(onDisk(root)).toEqual([]);
    expect(new GitRepository({ root, env: at("index") }).resetWorkTreeSync(tree)).toBe(true);
    expect(readdirSync(outside).sort()).toEqual(["f", "index"]);
  });

  // Each one git would take: nothing else is in the way
  it.each<[string, (root: string) => { at?: string; own: NodeJS.ProcessEnv }]>([
    [
      "its folder",
      (root) => ({
        at: dirname(root),
        own: { GIT_DIR: join(root, ".git"), GIT_WORK_TREE: dirname(root), GIT_INDEX_FILE: join(root, ".git", "new") },
      }),
    ],
    [
      "its index",
      (root) => {
        cpSync(join(root, ".git", "index"), join(root, "own.index"));
        return { own: { GIT_INDEX_FILE: join(root, "own.index") } };
      },
    ],
    [
      "its objects",
      (root) => {
        renameSync(join(root, ".git", "objects"), join(root, "own"));
        mkdirSync(join(root, ".git", "objects")); // git takes no folder without one for a repository
        return { own: { GIT_OBJECT_DIRECTORY: join(root, "own") } };
      },
    ],
  ])("answers null, nothing changed, where git's own files are in the work tree: %s", (_name, change) => {
    const { root, tree } = make(init, A, ANF);
    const { at = root, own } = change(root);
    const before = [untouched(dirname(root)), untouched(root)];
    const told: string[] = [];
    const onNull = (_method: string, why: string) => told.push(why);
    expect(new GitRepository({ root: at, env: { ...env, ...own }, onNull }).resetWorkTreeSync(tree)).toBeNull();
    expect(told).toEqual(["repository of files in the work tree"]);
    expect([untouched(dirname(root)), untouched(root)]).toEqual(before);
    expect(askGitSync(at, [...RESET, tree], { env: { ...env, ...own } }).code).toBe(0);
  });

  it("throws before anything is changed where there is no such tree or the index is locked", async () => {
    const { root, tree } = make(init, A, AN);
    const repository = open(root);
    const before = untouched(root);
    for (const id of ["", "HEAD", "1".repeat(tree.length), idIn(root, "a")]) {
      await expect(repository.resetWorkTree(id), id).rejects.toThrow(TypeError);
      expect(() => repository.resetWorkTreeSync(id), id).toThrow(/^resetWorkTree: /);
    }
    await expect(Reflect.apply(Reflect.get(repository, "resetWorkTree"), repository, [1])).rejects.toThrow(TypeError);
    expect(untouched(root)).toEqual(before);
    writeFileSync(join(root, ".git", "index.lock"), "held");
    const held = untouched(root);
    expect(() => repository.resetWorkTreeSync(tree)).toThrow(expect.objectContaining({ code: "EEXIST" }));
    expect(untouched(root)).toEqual(held);
    expect(readFileSync(join(root, ".git", "index.lock"), "utf8")).toBe("held");
  });

  /** A repository whose blob of `m` wanted is damaged past its head. */
  const damage = ({ root, tree }: Made, packed: boolean): void => {
    const objects = join(root, ".git", "objects");
    const id = git(root, "rev-parse", `${tree}:m`).trim();
    let path = join(objects, id.slice(0, 2), id.slice(2));
    if (packed) {
      const prefix = join(objects, "pack", "pack");
      const name = runGit(root, ["pack-objects", "-q", prefix], { env, input: `${id}\n` })
        .toString()
        .trim();
      rmSync(path);
      path = `${prefix}-${name}.pack`;
    }
    const held = readFileSync(path);
    held.fill(0xff, held.length - 128, held.length - 64);
    chmodSync(path, 0o644);
    writeFileSync(path, held);
  };
  const LONG = Array.from({ length: 400 }, (_, i) => Math.sin(i)).join();
  const TO_DAMAGE = [
    { a: "a", gone: "gone", m: "m", z: "z" },
    { a: "b", m: LONG, z: "y" },
  ] as const;

  it("throws before anything is changed where a blob's own file is damaged", () => {
    const { root, tree } = staged(...TO_DAMAGE, (made) => damage(made, false));
    const before = untouched(root);
    expect(() => open(root).resetWorkTreeSync(tree)).toThrow(GitRepositoryDamagedError);
    expect(untouched(root)).toEqual(before);
  });

  it("writes what git does of texts its own add would change", () => {
    const foreign = "$Id: x y$\n$Id: x$\n$Id: a\n$\n";
    const held = "$$Id$ $Ida$Id:b$ $Id$Id$\n";
    const wanted = {
      foreign,
      held,
      "foreign.auto": foreign,
      "held.auto": held,
      "held.lf": held,
      nul: "$Id: a\0 b c$ $Id\0$Id$ $Id: a \0b$\n",
      mixed: "a\r\nb\n",
      lf: "a\n",
      input: "a\n",
      old: "a\n",
      latin: "\u{20ac}\n", // no ISO-8859-1 holds it: git writes it as it is
      utf16: "\xe9\n",
      utf32: "\xe9\n",
      be: "\xe9\n",
      ".gitattributes": [
        "* ident text eol=crlf",
        "*.auto text=auto",
        "*.lf text=auto eol=lf",
        "lf eol=lf",
        "input text=input !eol",
        "old !text crlf=input !eol",
        "latin working-tree-encoding=ISO-8859-1",
        "utf16 working-tree-encoding=UTF-16",
        "utf32 working-tree-encoding=UTF-32",
        "be working-tree-encoding=UTF-16BE-BOM",
        "",
      ].join("\n"),
    };
    const change = config("core.autocrlf", "true");
    const ours = make(init, { a: "a" }, wanted, change);
    expect(open(ours.root).resetWorkTreeSync(ours.tree)).toBe(true);
    const gits = nextOf(built(init, { a: "a" }, wanted), ({ root, tree }) => {
      change(root);
      git(root, ...RESET, tree);
      return onDisk(root);
    });
    expect(onDisk(ours.root)).toEqual(gits);
    expect(gits.join()).toContain("$Id: x y$\r\n");
  });

  // git reads past the end of a file it holds whole for this one, and may die of it (convert.c, a memchr of -1 bytes)
  it("gives the id in place of an empty one, in a file git holds whole", () => {
    const { root, tree } = make(init, { a: "a" }, { a: "$Id:$ a\n", ".gitattributes": "a ident text=auto\n" });
    expect(open(root).resetWorkTreeSync(tree)).toBe(true);
    expect(readFileSync(join(root, "a"), "utf8")).toBe(`$Id: ${idIn(root, "a")} $ a\n`);
  });

  it("leaves what git does where a packed blob to convert is damaged: the files before it, and the old index", () => {
    const converted = { ".gitattributes": "m eol=crlf\n" };
    const trees = [
      { ...TO_DAMAGE[0], ...converted },
      { ...TO_DAMAGE[1], ...converted },
    ] as const;
    const ours = staged(...trees, (made) => damage(made, true));
    const gits = nextOf(built(init, ...trees), (made) => {
      damage(made, true);
      return { code: askGitSync(made.root, [...RESET, made.tree], { env }).code, disk: onDisk(made.root) };
    });
    const index = readFileSync(join(ours.root, ".git", "index"));
    expect(() => open(ours.root).resetWorkTreeSync(ours.tree)).toThrow(GitRepositoryDamagedError);
    expect(readFileSync(join(ours.root, ".git", "index")).equals(index)).toBe(true);
    expect(existsSync(join(ours.root, ".git", "index.lock"))).toBe(false);
    expect(gits.code).toBe(128);
    const attributes = ".gitattributes 644 m eol=crlf\n";
    expect(onDisk(ours.root)).toEqual([attributes, "a 644 b", "m 644 m", "z 644 z"]);
    expect(gits.disk).toEqual([attributes, "a 644 b", "m 644 ", "z 644 z"]); // it opens the new file first
  });

  // A root writes in any folder
  it.skipIf(process.getuid?.() === 0)(
    "throws where a file it may not delete is in the way of a folder, the index as it was, as git fails",
    () => {
      for (const name of ["ours", "gits"]) {
        const { root, tree } = make(init, { "p/n": "n" }, { "p/n/f": "f" });
        const index = readFileSync(join(root, ".git", "index"));
        chmodSync(join(root, "p"), 0o555);
        try {
          if (name === "ours") {
            expect(() => open(root).resetWorkTreeSync(tree)).toThrow(expect.objectContaining({ code: "ENOTDIR" }));
          } else {
            expect(askGitSync(root, [...RESET, tree], { env }).code).toBe(128);
          }
        } finally {
          chmodSync(join(root, "p"), 0o755);
        }
        expect(onDisk(root)).toEqual(["p/", "p/n 644 n"]);
        expect(readFileSync(join(root, ".git", "index")).equals(index)).toBe(true);
      }
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "goes on past a file it may not delete, as git: it stays, untracked, and so do its folders",
    () => {
      const trees = [
        { a: "a", "d/e/f": "f", "g/h": "h" },
        { a: "b", n: "n" },
      ] as const;
      const leftBy = ({ root }: Made, reset: () => void) => {
        chmodSync(join(root, "d/e"), 0o555);
        try {
          reset();
          return said(root);
        } finally {
          chmodSync(join(root, "d/e"), 0o755);
        }
      };
      const ours = make(init, ...trees);
      const left = [
        leftBy(ours, () => expect(open(ours.root).resetWorkTreeSync(ours.tree)).toBe(true)),
        nextOf(built(init, ...trees), (made) => leftBy(made, () => git(made.root, ...RESET, made.tree))),
      ];
      expect(left[0]).toEqual(left[1]);
      expect(left[0]).toMatchObject({
        disk: ["a 644 b", "d/", "d/e/", "d/e/f 644 f", "n 644 n"],
        status: "M  a\nD  d/e/f\nD  g/h\nA  n\n?? d/e/f\n",
        lock: false,
      });
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "throws the system's code where a folder takes no file, and git ends the work",
    () => {
      const { root, tree } = make(init, { a: "a", "d/f": "f" }, { a: "b", "d/f": "g", "d/n": "n" });
      chmodSync(join(root, "d"), 0o555);
      const index = readFileSync(join(root, ".git", "index"));
      try {
        expect(() => open(root).resetWorkTreeSync(tree)).toThrow(expect.objectContaining({ code: "EACCES" }));
      } finally {
        chmodSync(join(root, "d"), 0o755);
      }
      expect(onDisk(root)).toEqual(["a 644 b", "d/", "d/f 644 f"]);
      expect(readFileSync(join(root, ".git", "index")).equals(index)).toBe(true);
      expect(existsSync(join(root, ".git", "index.lock"))).toBe(false);
      git(root, ...RESET, tree);
      expect(onDisk(root)).toEqual(["a 644 b", "d/", "d/f 644 g", "d/n 644 n"]);
    },
  );
});

it.runIf(isWindows)("GitRepository.resetWorkTree answers null on Windows", () => {
  const { root, tree } = make(BOTH_FORMATS[0]![1], { a: "a" }, { a: "b" });
  expect(open(root).resetWorkTreeSync(tree)).toBeNull();
  expect(readFileSync(join(root, "a"), "utf8")).toBe("a");
});
