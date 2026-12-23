/**
 * cloneTree: a file, link or folder copied whole to a path that must not exist. Three ways make the copy, and the
 * contract is one: each row over a tree runs on all of them, for a source that may change too.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  chownSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  opendirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { basename, join, relative } from "node:path";

import { type CloneTreeOptions, cloneTree, cloneTreeSync } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { tmpRoot } from "./_tmp-root";

const CHILD_SCRIPT = join(import.meta.dirname, "_child-process-helper.mjs");

const ROOT = tmpRoot("clone-tree");
const isMac = process.platform === "darwin";
const isWindows = process.platform === "win32";
const isLinux = process.platform === "linux";
const isRoot = process.getuid?.() === 0;

/** What leads to each way of making the copy; on APFS the first is one call for the whole folder. */
const WAYS: [way: string, options: CloneTreeOptions][] = [
  ["as it comes", {}],
  ["entry by entry", { exclude: "no such name" }],
  ["by its bytes", { copyOnWrite: false }],
  ["as it comes, live", { live: true }],
  ["entry by entry, live", { live: true, exclude: "no such name" }],
  ["by its bytes, live", { live: true, copyOnWrite: false }],
];

let seq = 0;
/** Fresh empty folder for one test. */
function freshDir(): string {
  const dir = join(ROOT, `case-${seq++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Removes the root, whatever modes the tests gave what is in it. */
function wipe(): void {
  if (!isWindows && existsSync(ROOT)) {
    execFileSync("chmod", ["-R", "u+rwx", ROOT]);
  }
  rmSync(ROOT, { recursive: true, force: true });
}

beforeAll(wipe);
afterAll(wipe);

/** Writes `text` at `path` below `dir`, its folders made. */
function put(dir: string, path: string, text: string | Uint8Array = path, mode = 0o644): string {
  const full = join(dir, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, text);
  chmodSync(full, mode);
  return full;
}

/**
 * All of `dir`, itself as ".": one line per entry with its kind, mode, time, names of the same file and content. An
 * unreadable entry's content reads as its error.
 */
function read(dir: string): string[] {
  const lines: string[] = [];
  const names = new Map<bigint, string>();
  const visit = (path: string): void => {
    const full = join(dir, path);
    const st = lstatSync(full, { bigint: true });
    const mode = (st.mode & 0o7777n).toString(8);
    const tag = `${path} ${mode} ${st.mtimeNs}`;
    if (st.isDirectory()) {
      let entries: string[];
      try {
        entries = readdirSync(full).sort();
      } catch {
        lines.push(`${tag} folder unreadable`);
        return;
      }
      lines.push(`${tag} folder`);
      for (const name of entries) {
        visit(join(path, name));
      }
    } else if (st.isSymbolicLink()) {
      lines.push(`${path} ${st.mtimeNs} -> ${readlinkSync(full)}`);
    } else {
      const first = names.get(st.ino);
      names.set(st.ino, first ?? path);
      let text: string;
      try {
        text = st.isFile() ? readFileSync(full, "base64") : "special";
      } catch {
        text = "unreadable";
      }
      lines.push(`${tag} ${st.nlink} ${first === undefined ? text : `= ${first}`}`);
    }
  };
  visit(".");
  return lines;
}

/** Every entry of the tests' folder `dir` but those of `from`: what a call made, or left, there. */
function beside(dir: string): string[] {
  return readdirSync(dir).sort();
}

/** The access control list of each of `paths` below `root` as `ls` tells it, a line an item: one start for them all. */
function listsOf(root: string, paths: string[]): string[] {
  const full = paths.map((path) => join(root, path));
  const told = execFileSync("ls", ["-lde", ...full], { encoding: "utf8" }).split(/\n(?=\S)/);
  const lists = new Map(
    told.map((entry): [string, string] => {
      const [line, ...items] = entry.trimEnd().split("\n");
      return [line.slice(line.indexOf(root)), items.join("\n")];
    }),
  );
  return full.map((path) => lists.get(path) ?? "not told");
}

/** The names in `folder` in the file system's own order, as the copy and its removal meet them. */
function listed(folder: string): string[] {
  const listing = opendirSync(folder);
  const names: string[] = [];
  for (let entry = listing.readSync(); entry !== null; entry = listing.readSync()) {
    names.push(entry.name);
  }
  listing.closeSync();
  return names;
}

/** The error of a call that must fail. */
function failure(from: string, to: string, options?: CloneTreeOptions): Promise<unknown> {
  return cloneTree(from, to, options).then(
    () => {
      throw new Error("the copy was made");
    },
    (error: unknown) => error,
  );
}

/** All that the error of a failed copy says. */
function says(code: string, path: string, dest: string): object {
  return { code, syscall: "cloneTree", path, dest, message: expect.stringMatching(new RegExp(`^${code}: `)) };
}

/** The C library's calls through which the addon makes and closes a file, failing once as the environment says. */
const FAULTS = `#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/xattr.h>
#define REAL(name) ((__typeof__(&name))dlsym(RTLD_NEXT, #name))
int close(int);
static __thread int made = -1;
int mkdirat(int dir, const char *name, mode_t mode) {
  static int taken;
  if (getenv("TAKE_NAME") && strncmp(name, ".fsh-", 5) == 0 && !__sync_fetch_and_add(&taken, 1))
    REAL(mkdirat)(dir, name, 0755);
  return REAL(mkdirat)(dir, name, mode);
}
ssize_t fgetxattr(int fd, const char *name, void *value, size_t size) {
  static int grown;
  if (getenv("CHANGE_ATTRIBUTES") && strcmp(name, "user.gone") == 0) { errno = ENODATA; return -1; }
  if (getenv("CHANGE_ATTRIBUTES") && size > 0 && strcmp(name, "user.grown") == 0 && !__sync_fetch_and_add(&grown, 1)) {
    errno = ERANGE; return -1;
  }
  return REAL(fgetxattr)(fd, name, value, size);
}
static int opened(int fd, int flags) {
  if (getenv("LOSE_FILE") && (flags & O_CREAT) && (flags & O_EXCL)) made = fd;
  return fd;
}
int openat(int dir, const char *name, int flags, ...) {
  va_list ap; va_start(ap, flags); int mode = va_arg(ap, int); va_end(ap);
  return opened(REAL(openat)(dir, name, flags, mode), flags);
}
int openat64(int dir, const char *name, int flags, ...) {
  va_list ap; va_start(ap, flags); int mode = va_arg(ap, int); va_end(ap);
  return opened(REAL(openat64)(dir, name, flags, mode), flags);
}
int close(int fd) {
  int result = REAL(close)(fd);
  if (fd < 0 || fd != made) return result;
  made = -1; errno = ENOSPC; return -1;
}
`;

/** FAULTS built in `dir`, to preload. */
function faultsIn(dir: string): string {
  const faults = join(dir, "faults/faults.so");
  execFileSync("cc", ["-shared", "-fPIC", "-o", faults, put(dir, "faults/faults.c", FAULTS)]);
  return faults;
}

/** The output of a helper process that clones `from` to each of `to`: how each call ended. */
function ends(
  args: { from: string; to: string[]; rounds: number; options: CloneTreeOptions },
  shell = "",
  env: NodeJS.ProcessEnv = {},
): string[] {
  const json = JSON.stringify({ mode: "clone-trees", ...args });
  const child = spawnSync("sh", ["-c", `${shell} exec "$0" "$1" "$2"`, process.execPath, CHILD_SCRIPT, json], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  expect(child.stderr).toBe("");
  return JSON.parse(child.stdout);
}

/** A folder whose copy by its bytes lasts long enough to be met half-made. */
function slow(dir: string): string {
  const from = join(dir, "from");
  const big = join(ROOT, "big");
  if (!existsSync(big)) {
    for (let i = 0; i < 32; ++i) {
      appendFileSync(big, Buffer.alloc(4 << 20, `${i} `));
    }
  }
  put(from, "sub/other");
  copyFileSync(big, join(from, "sub/big"), constants.COPYFILE_FICLONE);
  return from;
}

/** Waits, in the same turn of the event loop, for the copy under way in `dir` to hold `path`, or to be done as `to`. */
function half(dir: string, path: string, to?: string): void {
  for (const end = Date.now() + 10_000; ;) {
    const copy = readdirSync(dir).find((name) => name.startsWith(".fsh-"));
    if ((copy !== undefined && existsSync(join(dir, copy, path))) || (to !== undefined && existsSync(to))) {
      return;
    }
    expect(Date.now()).toBeLessThan(end);
  }
}

describe.each(WAYS)("cloneTree %s", (_way, options) => {
  it("copies every entry with its content, mode, time, link text and shared names", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    const plain = put(from, "plain.txt");
    if (process.platform === "freebsd") {
      execFileSync("touch", ["-d", "2001-02-03T04:05:06.123456789Z", plain]); // the clock there gives microseconds
    }
    put(from, "empty", "");
    put(from, "run.sh", "#!/bin/sh\n", 0o755);
    put(from, "read-only", "r", 0o444);
    put(from, "ünï/日本語 😀/é.txt");
    put(from, "big.bin", Buffer.alloc(300_001, "0123456789abcdef~"));
    for (let i = 0; i < 60; ++i) {
      put(from, `many/${i % 7}/${i}/x`);
      put(from, `many/${i % 7}/${i}/y`, `${i}`);
    }
    mkdirSync(join(from, "hollow"));
    chmodSync(join(from, "hollow"), 0o700);
    if (!isWindows) {
      linkSync(join(from, "plain.txt"), join(from, "second name"));
      linkSync(join(from, "many/1/1/x"), join(from, "many/2/2/linked"));
      linkSync(join(from, "many/1/1/x"), join(from, "many/3/linked"));
      symlinkSync("plain.txt", join(from, "to-file"));
      symlinkSync("many", join(from, "to-folder"));
      symlinkSync("./no/such//thing", join(from, "dangling"));
      symlinkSync(join(from, "plain.txt"), join(from, "absolute"));
      symlinkSync("../../plain.txt", join(from, "many/1/up"));
      symlinkSync("loop-b", join(from, "loop-a"));
      symlinkSync("loop-a", join(from, "loop-b"));
      symlinkSync("..", join(from, "many/root"));
      lutimesSync(join(from, "to-file"), 1_000_000, 1_500_000_000);
      put(from, "closed/inside");
      chmodSync(join(from, "closed"), 0o555);
    }
    const before = read(from);
    expect(before.length).toBeGreaterThan(180);
    // a time finer than a microsecond, so a copy that rounds them shows
    expect(before.some((line) => !/ \d+000( |$)/.test(line))).toBe(true);

    expect(await cloneTree(from, join(dir, "to"), options)).toEqual({ skipped: [] });

    expect(read(join(dir, "to"))).toEqual(before);
    expect(read(from)).toEqual(before);
    expect(beside(dir)).toEqual(["from", "to"]);
  });

  it("shares no file with the source: a write to the copy, or a name outside the tree, stays apart", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    put(from, "a", "source");
    linkSync(join(from, "a"), join(from, "b"));
    put(from, "one", "outside");
    linkSync(join(from, "one"), join(dir, "outside"));
    const to = join(dir, "to");

    await cloneTree(from, to, options);
    appendFileSync(join(to, "a"), " written");
    appendFileSync(join(to, "one"), " written");

    expect(readFileSync(join(to, "b"), "utf8")).toBe("source written");
    expect(lstatSync(join(to, "one")).nlink).toBe(1);
    expect(readFileSync(join(from, "a"), "utf8")).toBe("source");
    expect(readFileSync(join(dir, "outside"), "utf8")).toBe("outside");
  });

  it("copies a file or a link given as from, never what the link leads to", async () => {
    const dir = freshDir();
    put(dir, "file", "text", 0o640);
    put(dir, "folder/inside");
    put(dir, "out/keep");
    for (const [name, target] of [
      ["link", "file"],
      ["folder-link", "folder"],
      ["dangling", "gone"],
    ] as const) {
      symlinkSync(target, join(dir, name));
    }
    for (const name of ["file", "link", "folder-link", "dangling"]) {
      const before = read(join(dir, name));

      // a trailing slash would have the system follow the link
      expect(await cloneTree(`${join(dir, name)}/`, join(dir, "out", name), options)).toEqual({ skipped: [] });

      expect(read(join(dir, "out", name))).toEqual(before);
    }
    expect(beside(join(dir, "out"))).toEqual(["dangling", "file", "folder-link", "keep", "link"]);
  });

  it("keeps access times", async () => {
    const dir = freshDir();
    put(dir, "from/folder/file");
    // Later than the other times: a read by another program, as an indexer's, then leaves it.
    for (const path of ["from/folder/file", "from/folder", "from"]) {
      lutimesSync(join(dir, path), 2_000_000_000, 1_222_222_222);
    }

    await cloneTree(join(dir, "from"), join(dir, "to"), options);

    for (const path of ["to", "to/folder", "to/folder/file"]) {
      const { atimeMs, mtimeMs } = lstatSync(join(dir, path));
      expect([path, atimeMs, mtimeMs]).toEqual([path, 2_000_000_000_000, 1_222_222_222_000]);
    }
  });

  it.skipIf(isWindows)("drops a file's set-user-id and set-group-id, and keeps a folder's own bits", async () => {
    const dir = freshDir();
    // BSD gives a file its folder's group, and a user cannot set the bit of /tmp's.
    chownSync(dir, process.getuid?.() ?? -1, process.getgid?.() ?? -1);
    put(dir, "from/tool", "x", 0o6755);
    mkdirSync(join(dir, "from/shared"));
    chmodSync(join(dir, "from/shared"), 0o3750);
    expect(lstatSync(join(dir, "from/tool")).mode & 0o7777).toBe(0o6755);

    await cloneTree(join(dir, "from"), join(dir, "to"), options);

    expect(lstatSync(join(dir, "to/tool")).mode & 0o7777).toBe(0o755);
    expect(lstatSync(join(dir, "to/shared")).mode & 0o7777).toBe(0o3750);
  });

  it.skipIf(isWindows)("leaves sockets and pipes out and lists them", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    put(from, "sub/file");
    execFileSync("mkfifo", [join(from, "sub/pipe")]);
    const server = createServer();
    const cwd = process.cwd();
    process.chdir(from); // a socket's path has some 100 bytes at most
    try {
      await once(server.listen("s"), "listening");
      renameSync("s", "socket"); // close() removes the name it was made by
      server.close();
    } finally {
      process.chdir(cwd);
    }

    const result = await cloneTree(from, join(dir, "to"), options);

    expect(result.skipped.sort()).toEqual([join(from, "socket"), join(from, "sub/pipe")]);
    expect(beside(join(dir, "to"))).toEqual(["sub"]);
    expect(beside(join(dir, "to/sub"))).toEqual(["file"]);
    expect(lstatSync(join(dir, "to/sub")).mtimeMs).toBe(lstatSync(join(from, "sub")).mtimeMs);
  });

  it.skipIf(isWindows || isRoot)("leaves nothing when an entry cannot be read, and names it", async () => {
    for (const path of ["b/secret", "b/vault"]) {
      const dir = freshDir();
      const from = join(dir, "from");
      for (let i = 0; i < 12; ++i) {
        put(from, `${i}/closed/file`);
        chmodSync(join(from, `${i}/closed`), 0o555);
      }
      put(from, "b/secret");
      put(from, "b/vault/file");
      chmodSync(join(from, path), 0);
      const before = read(from);

      const to = join(dir, "to");
      expect(await failure(from, to, options)).toMatchObject(says("EACCES", join(from, path), to));

      expect(beside(dir)).toEqual(["from"]);
      expect(read(from)).toEqual(before);
    }
  });

  it("refuses a to that exists, and leaves it as it is", async () => {
    const dir = freshDir();
    put(dir, "from/file");
    put(dir, "file");
    put(dir, "folder/kept");
    mkdirSync(join(dir, "empty"));
    symlinkSync("gone", join(dir, "dangling"));
    const before = read(dir);
    const cases = ["file", "folder", "empty", "dangling", "from", "."];
    for (const name of cases) {
      const to = join(dir, name);

      expect(await failure(join(dir, "from"), to, options)).toMatchObject(says("EEXIST", to, to));
    }
    expect(read(dir)).toEqual(before);
  });

  it("refuses a to inside from, however it is spelled, and makes none of its folders", async () => {
    const dir = freshDir();
    put(dir, "from/sub/file");
    symlinkSync(join("from", "sub"), join(dir, "way-in"));
    const before = read(dir);
    for (const to of ["from/copy", "from/sub/new/copy", "way-in/copy", "way-in/new/copy"]) {
      expect(await failure(join(dir, "from"), join(dir, to), options)).toMatchObject({
        code: "EINVAL",
        path: join(dir, to),
      });
    }
    expect(read(dir)).toEqual(before);
  });

  it("keeps the holes of a file", async () => {
    const dir = freshDir();
    const file = put(dir, "from/image", Buffer.alloc(64 << 10, "head"));
    truncateSync(file, 48 << 20);
    appendFileSync(file, Buffer.alloc(64 << 10, "tail"));
    truncateSync(file, 80 << 20);

    await cloneTree(join(dir, "from"), join(dir, "to"), options);

    const copy = join(dir, "to/image");
    expect(readFileSync(copy).equals(readFileSync(file))).toBe(true);
    if (!isWindows) {
      expect(lstatSync(copy).blocks * 512).toBeLessThan(4 << 20);
    }
  });

  it.skipIf(isWindows || isRoot)("copies into a folder that may be written but not read", async () => {
    const dir = freshDir();
    put(dir, "from/file");
    mkdirSync(join(dir, "drop"));
    chmodSync(join(dir, "drop"), 0o300);

    await cloneTree(join(dir, "from"), join(dir, "drop/folder"), options);
    await cloneTree(join(dir, "from/file"), join(dir, "drop/file"), options);

    chmodSync(join(dir, "drop"), 0o755);
    expect(beside(join(dir, "drop"))).toEqual(["file", "folder"]);
    expect(read(join(dir, "drop/folder"))).toEqual(read(join(dir, "from")));
  });

  it.runIf(isMac)("makes nothing in a folder that lets nothing be removed", async () => {
    const dir = freshDir();
    put(dir, "from/file");
    mkdirSync(join(dir, "list"));
    mkdirSync(join(dir, "append-only"));
    execFileSync("chmod", ["+a", "everyone deny delete_child", join(dir, "list")]);
    execFileSync("chflags", ["uappnd", join(dir, "append-only")]);
    try {
      for (const [folder, code] of [
        ["list", "EACCES"],
        ["append-only", "EPERM"],
      ]) {
        const to = join(dir, folder, "to");
        expect(await failure(join(dir, "from"), to, options)).toMatchObject(says(code, to, to));
        expect(await failure(join(dir, "from/file"), to, options)).toMatchObject(says(code, to, to));
        expect(beside(join(dir, folder))).toEqual([]);
      }
    } finally {
      execFileSync("chflags", ["0", join(dir, "append-only")]);
      execFileSync("chmod", ["-RN", dir]);
    }
  });

  it.runIf(isMac)("gives what is made the list entries the folder of to hands down, as cp does", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    put(from, "folder/file");
    put(from, "folder/inner/file");
    execFileSync("chmod", ["+a", "everyone deny writeextattr", from]);
    mkdirSync(join(dir, "shared"));
    const handed = "everyone allow readattr,file_inherit,directory_inherit";
    execFileSync("chmod", ["+a", handed, join(dir, "shared")]);
    execFileSync("chmod", ["+a", "everyone deny delete,file_inherit,directory_inherit", join(dir, "shared")]);
    const lists = (root: string): string[] =>
      listsOf(join(dir, "shared", root), ["", "folder", "folder/file", "folder/inner", "folder/inner/file"]);
    try {
      execFileSync("cp", ["-Rp", from, join(dir, "shared/cp")]);
      await cloneTree(from, join(dir, "shared/to"), options);

      expect(lists("to")).toEqual(lists("cp"));
      expect(lists("to")[3]).toContain("inherited allow readattr");
      expect(beside(join(dir, "shared"))).toEqual(["cp", "to"]);
    } finally {
      execFileSync("chmod", ["-RN", join(dir, "shared"), from]);
    }
  });

  it.runIf(isMac)("keeps the hidden flag", async () => {
    const dir = freshDir();
    put(dir, "from/folder/file");
    put(dir, "from/plain");
    symlinkSync("plain", join(dir, "from/link"));
    const paths = ["", "folder", "folder/file", "link", "plain"];
    execFileSync("chflags", ["-h", "hidden", ...paths.slice(0, -1).map((path) => join(dir, "from", path))]);

    await cloneTree(join(dir, "from"), join(dir, "to"), options);

    const copies = paths.map((path) => join(dir, "to", path));
    const flags = execFileSync("stat", ["-f", "%Sf", ...copies], { encoding: "utf8" });
    expect(flags).toBe("hidden\nhidden\nhidden\nhidden\n-\n");
    expect(read(join(dir, "to"))).toEqual(read(join(dir, "from")));
  });

  it("makes the missing parents of to", async () => {
    const dir = freshDir();
    put(dir, "from/file");

    await cloneTree(join(dir, "from"), join(dir, "new/er/to"), options);

    expect(beside(join(dir, "new/er"))).toEqual(["to"]);
    expect(beside(join(dir, "new/er/to"))).toEqual(["file"]);
  });

  it.skipIf(isWindows)("copies a tree deeper than a path can be long", async () => {
    const dir = freshDir();
    const step = "d".repeat(200);
    const deep = Array.from({ length: 3 }, () => step).join("/");
    // two halves, each within the limit, then one moved into the other
    put(dir, `from/${deep}/top`);
    put(dir, `half/${deep}/bottom`);
    renameSync(join(dir, "half"), join(dir, "from", deep, "half"));
    expect(join(dir, "from", deep, "half", deep).length).toBeGreaterThan(1024);

    await cloneTree(join(dir, "from"), join(dir, "to"), options);

    const times = ["from", "to"].map((tree) => lstatSync(join(dir, tree, deep, "half"), { bigint: true }).mtimeNs);
    expect(times[1]).toBe(times[0]);
    for (const tree of ["from", "to"]) {
      renameSync(join(dir, tree, deep, "half"), join(dir, `${tree}-half`));
      utimesSync(join(dir, `${tree}-half`), 1, 1); // UFS stamps a folder moved to another
    }
    expect(read(join(dir, "to-half"))).toEqual(read(join(dir, "from-half")));
    expect(beside(join(dir, "to", deep))).toEqual(["top"]);
  });

  it.runIf(isWindows)("gives a copy its source's attributes, none included", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    const attributes = (root: string): string[] =>
      execFileSync("attrib", [join(root, "*"), "/s", "/d"], { encoding: "utf8" })
        .split("\r\n")
        .sort();
    const set: [string, string[]][] = [
      ["none", ["-a"]],
      ["read-only", ["-a", "+r"]],
      ["hidden", ["-a", "+h", "+s"]],
      ["archive", ["+a"]],
      ["large", ["-a"]],
      ["folder/file", ["-a"]],
      ["folder", ["+h"]],
    ];
    for (const [name, flags] of set) {
      const path = name === "folder" ? join(from, name) : put(from, name, Buffer.alloc(name === "large" ? 2 << 20 : 4));
      execFileSync("attrib", [...flags, path]);
    }
    const before = attributes(from);

    await cloneTree(from, join(dir, "to"), options);

    expect(before).toHaveLength(set.length + 1);
    expect(attributes(join(dir, "to")).map((line) => line.replace(join(dir, "to"), from))).toEqual(before);
  });

  it.runIf(isWindows)("copies a file's other streams, one the system keeps compressed, and a large one", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    put(from, "streams", "main");
    put(from, "streams:more", "other");
    execFileSync("compact", ["/c", "/exe:xpress4k", put(from, "compressed", "some text ".repeat(10_000))]);
    put(from, "large", "some text ".repeat(150_000));
    const to = join(dir, "to");
    const before = read(from);

    await cloneTree(from, to, options);

    expect(read(to)).toEqual(before);
    expect(readFileSync(join(to, "streams:more"), "utf8")).toBe("other");
  });

  // Such a file reports no data to SEEK_DATA, as a hole does.
  it.runIf(isMac)("copies a file the system keeps compressed", async ({ skip }) => {
    const dir = freshDir();
    const file = put(dir, "plain/file", "some text ".repeat(400_000));
    execFileSync("ditto", ["--hfsCompression", join(dir, "plain"), join(dir, "from")]);
    const compressed = join(dir, "from/file");
    const flags = Number(execFileSync("stat", ["-f", "%f", compressed], { encoding: "utf8" }));
    if ((flags & 0x20) === 0) {
      skip("the volume compresses no file (UF_COMPRESSED)");
    }
    expect(statSync(compressed).blocks * 512).toBeLessThan(4_000_000 / 2);

    await cloneTree(join(dir, "from"), join(dir, "to"), options);

    expect(readFileSync(join(dir, "to/file")).equals(readFileSync(file))).toBe(true);
  });

  it.runIf(isWindows)("copies a file link, a folder link and a junction, each as its kind", async () => {
    const dir = freshDir();
    put(dir, "from/folder/file");
    symlinkSync("folder\\file", join(dir, "from/file-link"), "file");
    symlinkSync("folder", join(dir, "from/folder-link"), "dir");
    symlinkSync(join(dir, "from/folder"), join(dir, "from/junction"), "junction");
    const links = (root: string): [string, string, boolean][] =>
      ["file-link", "folder-link", "junction"].map((name) => [
        name,
        readlinkSync(join(root, name)),
        statSync(join(root, name)).isDirectory(),
      ]);

    await cloneTree(join(dir, "from"), join(dir, "to"), options);

    expect(links(join(dir, "to"))).toEqual(links(join(dir, "from")));
    expect(read(join(dir, "to"))).toEqual(read(join(dir, "from")));
  });

  it.runIf(isLinux)("copies a name that is not valid UTF-8", async () => {
    const dir = freshDir();
    mkdirSync(join(dir, "from"));
    const name = Buffer.from([0x66, 0xff, 0xfe]);
    writeFileSync(Buffer.concat([Buffer.from(join(dir, "from/")), name]), "x");

    await cloneTree(join(dir, "from"), join(dir, "to"), options);

    expect(readdirSync(join(dir, "to"), { encoding: "buffer" })).toEqual([name]);
  });

  it.runIf(isMac)("keeps extended attributes and access control lists, of files, folders and links", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    put(from, "folder/file");
    symlinkSync("file", join(from, "folder/link"));
    put(from, "plain");
    for (const path of ["", "folder", "folder/file", "folder/link"]) {
      execFileSync("xattr", ["-s", "-w", "test.name", `value of ${path}`, join(from, path)]);
    }
    // with a list on the top folder alone one call copies the tree, with one further in it does not
    const lists: [to: string, rights: string, paths: string[]][] = [
      ["to-none", "none", []],
      ["to-top", "delete", [""]],
      ["to-inner", "delete", ["folder/file"]],
      ["to-all", "delete,writeattr,writeextattr", ["", "folder", "folder/file"]],
    ];
    try {
      for (const [name, rights, listed] of lists) {
        execFileSync("chmod", ["-N", ...["", "folder", "folder/file"].map((path) => join(from, path))]);
        if (listed.length > 0) {
          execFileSync("chmod", ["+a", `everyone deny ${rights}`, ...listed.map((path) => join(from, path))]);
        }
        const to = join(dir, name);

        await cloneTree(from, to, options);

        const named = ["", "folder", "folder/file", "folder/link"];
        const copies = named.map((path) => join(to, path));
        const values = execFileSync("xattr", ["-s", "-p", "test.name", ...copies], { encoding: "utf8" });
        expect(values).toBe(named.map((path) => `${join(to, path)}: value of ${path}\n`).join(""));
        const paths = ["", "folder", "folder/file", "plain"];
        const list = ` 0: group:everyone deny ${rights}`;
        expect(listsOf(to, paths)).toEqual(paths.map((path) => (listed.includes(path) ? list : "")));
        expect(read(to)).toEqual(read(from));
      }
      expect(beside(dir)).toEqual(["from", "to-all", "to-inner", "to-none", "to-top"]);
    } finally {
      execFileSync("chmod", ["-RN", dir]);
    }
  });

  it.runIf(isMac)("copies a locked entry unlocked", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    put(from, "folder/file");
    symlinkSync("file", join(from, "folder/link"));
    put(from, "kept/file");
    execFileSync("xattr", ["-s", "-w", "test.name", "v", join(from, "folder/link")]);
    const to = join(dir, "to");
    try {
      for (const locked of [["folder/file"], ["folder/link", "folder", "kept"]]) {
        for (const path of locked) {
          execFileSync("chflags", ["-h", "uchg", join(from, path)]);
        }
        await cloneTree(from, to, options);
        expect(read(to)).toEqual(read(from));
        const value = execFileSync("xattr", ["-s", "-p", "test.name", join(to, "folder/link")], { encoding: "utf8" });
        expect(value).toBe("v\n");
        rmSync(to, { recursive: true });
        expect(beside(dir)).toEqual(["from"]);
      }
    } finally {
      execFileSync("chflags", ["-R", "-P", "0", dir]);
    }
  });
});

describe("cloneTree exclude", () => {
  it("leaves out a matching name at every depth with what it holds, and never from itself", async () => {
    const dir = freshDir();
    const from = join(dir, "node_modules");
    put(from, "a/node_modules/b/file");
    put(from, "a/keep");
    put(from, "a/x.log");
    put(from, "node_modules/file");
    put(from, "x.log.txt");

    await cloneTree(from, join(dir, "one"), { exclude: "node_modules" });
    await cloneTree(from, join(dir, "two"), { exclude: ["node_modules", "*.log"] });
    await cloneTree(from, join(dir, "three"), { exclude: ["node**s", "x**log"] }); // a ** in a name is a *

    const files = (root: string): string[] =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => relative(root, join(e.parentPath, e.name)).replaceAll("\\", "/"))
        .sort();
    expect(files(join(dir, "one"))).toEqual(["a/keep", "a/x.log", "x.log.txt"]);
    expect(files(join(dir, "two"))).toEqual(["a/keep", "x.log.txt"]);
    expect(files(join(dir, "three"))).toEqual(files(join(dir, "two")));
  });
});

describe.runIf(isMac)("cloneTree copyOnWrite", () => {
  /** The bytes on disk that are the file's alone: getattrlist(2), ATTR_CMNEXT_PRIVATESIZE. */
  const privateSize = (path: string): number => {
    const script =
      'my $l=pack("SSLLLLL",5,0,0,0,0,0,8);my $b="\\0"x12;syscall(220,$ARGV[0],$l,$b,12,0x20)==0 or die $!;print unpack("x4q",$b)';
    return Number(execFileSync("/usr/bin/perl", ["-e", script, path], { encoding: "utf8" }));
  };
  /** A file and a folder of the system's own volume: no clone can reach this one. */
  const ELSEWHERE = "/System/Library/CoreServices/SystemVersion.plist";
  const ELSEWHERE_FOLDER = "/System/Library/CoreServices/SystemVersion.bundle";

  it("shares the blocks unless false, for a file and for a folder", async () => {
    const dir = freshDir();
    put(dir, "from/file", Buffer.alloc(1 << 20, "some text"));
    const sizes: [unknown, number, number][] = [];
    for (const copyOnWrite of [undefined, true, false]) {
      const to = join(dir, String(copyOnWrite));
      await cloneTree(join(dir, "from"), to, { copyOnWrite });
      await cloneTree(join(dir, "from/file"), `${to}-file`, { copyOnWrite });
      expect(readFileSync(join(to, "file"))).toEqual(readFileSync(join(dir, "from/file")));
      sizes.push([copyOnWrite, privateSize(join(to, "file")), privateSize(`${to}-file`)]);
    }
    expect(sizes).toEqual([
      [undefined, 0, 0],
      [true, 0, 0],
      [false, 1 << 20, 1 << 20],
    ]);
  });

  it("copies the bytes from another volume, and fails there when true, leaving nothing", async () => {
    const dir = freshDir();
    await cloneTree(ELSEWHERE, join(dir, "file"));
    await cloneTree(ELSEWHERE_FOLDER, join(dir, "folder"));
    expect(read(join(dir, "file"))).toEqual(read(ELSEWHERE));
    expect(read(join(dir, "folder"))).toEqual(read(ELSEWHERE_FOLDER));

    for (const from of [ELSEWHERE, ELSEWHERE_FOLDER]) {
      for (const live of [false, true]) {
        expect(await failure(from, join(dir, "to"), { copyOnWrite: true, live })).toMatchObject({
          code: "EXDEV",
          path: expect.stringContaining(from),
        });
      }
    }
    expect(beside(dir)).toEqual(["file", "folder"]);
  });
});

it.runIf(isWindows)("cloneTree copies a file's extended attributes", async () => {
  const dir = freshDir();
  const file = put(dir, "from/file");
  // One FILE_FULL_EA_INFORMATION: next 0, flags 0, name of 3, value of 4
  const script = `
      $native = Add-Type -PassThru -Namespace Test -Name Native -MemberDefinition @'
        [DllImport("ntdll.dll")] public static extern int NtSetEaFile(
          Microsoft.Win32.SafeHandles.SafeFileHandle file, byte[] status, byte[] attributes, int size);
'@
      $file = [IO.File]::Open($env:EA_FILE, 'Open', 'ReadWrite')
      $data = [byte[]](0, 0, 0, 0, 0, 3, 4, 0) + [Text.Encoding]::ASCII.GetBytes("ABC" + [char]0 + "text")
      $native::NtSetEaFile($file.SafeFileHandle, [byte[]]::new(16), $data, $data.Length)
      $file.Close()`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  execFileSync("powershell", ["-NoProfile", "-EncodedCommand", encoded], {
    stdio: "ignore",
    env: { ...process.env, EA_FILE: file },
  });
  const attributes = (path: string): string =>
    execFileSync("fsutil", ["file", "queryEA", path], { encoding: "utf8" }).replace(path, "");
  const before = attributes(file);

  await cloneTree(join(dir, "from"), join(dir, "to"));

  expect(before).toContain("Ea Name: ABC");
  expect(attributes(join(dir, "to/file"))).toEqual(before);
});

it.runIf(isWindows)("cloneTree fails on a small file written during its copy", async () => {
  const dir = freshDir();
  const from = join(dir, "from");
  const errors: unknown[] = [];
  // Written without a pause, it grows between the copy's two looks at it unless this thread is stopped just then.
  for (let round = 0; round < 10 && errors.length === 0; round++) {
    const file = put(from, "file", Buffer.alloc(900_000));
    const copying = cloneTree(from, join(dir, `to-${round}`)).catch((error: unknown) => errors.push(error));
    let copied = false;
    void copying.then(() => (copied = true));
    while (!copied) {
      for (let i = 0; i < 20; i++) {
        appendFileSync(file, "x");
      }
      await new Promise(setImmediate);
    }
  }
  expect(errors).toEqual([expect.objectContaining({ code: "EBUSY", path: join(from, "file") })]);
});

describe.skipIf(isWindows)("cloneTree while the source or the target changes", () => {
  it("fails on a file written during its copy", async () => {
    const dir = freshDir();
    const from = slow(dir);
    const copying = failure(from, join(dir, "to"), { copyOnWrite: false });
    half(dir, "sub/big");
    appendFileSync(join(from, "sub/big"), "more");

    expect(await copying).toMatchObject({ code: "EBUSY", path: join(from, "sub/big") });
    expect(beside(dir)).toEqual(["from"]);
  });

  it("fails on an entry deleted or swapped for a link, whose target is neither read nor written", async () => {
    for (const swapped of [false, true]) {
      const dir = freshDir();
      const from = slow(dir);
      put(dir, "outside/secret");
      const before = read(join(dir, "outside"));
      const copying = failure(from, join(dir, "to"), { copyOnWrite: false });
      half(dir, "sub/big");
      unlinkSync(join(from, "sub/other"));
      if (swapped) {
        symlinkSync(join(dir, "outside"), join(from, "sub/other"));
      }

      // ENOENT when the entry is gone before the copy reached it
      expect(await copying).toMatchObject({
        code: expect.stringMatching(swapped ? /^EBUSY$/ : /^(EBUSY|ENOENT)$/),
        path: expect.stringContaining(join(from, "sub")),
      });
      expect(beside(dir)).toEqual(["from", "outside"]);
      expect(read(join(dir, "outside"))).toEqual(before);
    }
  });

  it("never merges into a to made meanwhile, and removes a copy whose modes and lists refuse it", async () => {
    const dir = freshDir();
    const from = slow(dir);
    put(from, "sub/closed/file");
    if (isMac) {
      for (const path of ["sub/closed/file", "sub/closed", "sub"]) {
        execFileSync("chmod", ["+a", "everyone deny delete,delete_child", join(from, path)]);
      }
    }
    chmodSync(join(from, "sub/closed"), 0o555);
    const to = join(dir, "to");
    const copying = failure(from, to, { copyOnWrite: false });
    half(dir, "sub/big");
    mkdirSync(to);

    const error = await copying;
    if (isMac) {
      execFileSync("chmod", ["-RN", from]);
    }
    expect(error).toMatchObject({ code: "EEXIST", path: to });
    expect(beside(dir)).toEqual(["from", "to"]);
    expect(beside(to)).toEqual([]);
  });

  it.runIf(isMac)("removes the copy of a single file whose own list denies its removal", async () => {
    for (const written of [true, false]) {
      const dir = freshDir();
      const from = join(slow(dir), "sub/big");
      const to = join(dir, "to");
      execFileSync("chmod", ["+a", "everyone deny delete", from]);
      const copying = failure(from, to, { copyOnWrite: false });
      half(dir, ".");
      if (written) {
        appendFileSync(from, "more");
      } else {
        mkdirSync(to);
      }

      expect(await copying).toMatchObject(written ? says("EBUSY", from, to) : says("EEXIST", to, to));
      execFileSync("chmod", ["-N", from]);
      expect(beside(dir)).toEqual(written ? ["from"] : ["from", "to"]);
    }
  });

  it.skipIf(isWindows)(
    "changes nothing outside the copy when its folders are swapped for links during its removal",
    async () => {
      const dir = freshDir();
      const from = join(dir, "from");
      for (let i = 0; i < 500; ++i) {
        mkdirSync(join(from, `${i}`), { recursive: true });
      }
      put(dir, "outside/file");
      const before = read(join(dir, "outside"));
      const to = join(dir, "to");
      let last = "";
      // the copy or its removal may end before this thread meets it: a round more
      for (let round = 0; round < 20 && last === ""; ++round) {
        const copying = failure(from, to, { copyOnWrite: false });
        half(dir, ".", to);
        if (mkdirSync(to, { recursive: true }) === undefined) {
          await Promise.allSettled([copying]); // made before this thread went on
          rmSync(to, { recursive: true });
          continue;
        }
        const copy = join(dir, beside(dir).find((name) => name.startsWith(".fsh-")) ?? "removed");
        try {
          // whole, then fewer: the removal goes folder by folder as they are listed, and meets the last ones last
          let names = listed(copy);
          for (let next = names; next.length >= names.length; next = listed(copy)) {
            names = next;
          }
          for (const name of names.reverse()) {
            rmdirSync(join(copy, name));
            symlinkSync(join(dir, "outside"), join(copy, name));
            last = name;
          }
        } catch {
          // met by the removal, or all gone
        }
        expect(await copying).toMatchObject({ code: "EEXIST" });
        expect(read(join(dir, "outside"))).toEqual(before);
        // a link made once the removal has passed its name is all that can stay
        const late = existsSync(copy) ? listed(copy) : [];
        expect(late).toEqual(late.length === 0 ? [] : [last]);
        expect(beside(dir)).toEqual([...(late.length === 0 ? [] : [basename(copy)]), "from", "outside", "to"]);
        rmSync(copy, { recursive: true, force: true });
        rmdirSync(to);
      }
      expect(last).not.toBe("");
    },
  );

  it.runIf(isMac)("copies an entry that came while the folder was cloned", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    for (let i = 0; i < 300; ++i) {
      mkdirSync(join(from, `${i % 10}/${i}`), { recursive: true });
    }
    // the folder listed last is checked last: the entry comes before
    const last = listed(from).at(-1) ?? "";
    const inner = join(last, listed(join(from, last)).at(-1) ?? "");
    // On a busy machine an entry can come after that check, and is then rightly missing: a round more.
    let caught = false;
    let before = read(from);
    for (let round = 0; round < 20 && !caught; ++round) {
      const to = join(dir, "to");
      const copying = cloneTree(from, to);
      half(dir, ".", to);
      put(from, join(inner, `late${round}`));
      await copying;

      caught = existsSync(join(to, inner, `late${round}`));
      const after = read(from);
      expect(read(to)).toEqual(caught ? after : before);
      before = after;
      expect(beside(dir)).toEqual(["from", "to"]);
      rmSync(to, { recursive: true });
    }
    expect(caught).toBe(true);
  });
});

describe.skipIf(isWindows)("cloneTree live", () => {
  const LIVE: CloneTreeOptions = { live: true, copyOnWrite: false };

  /** slow's folder with small files, named by their text: those of sub listed before big, and those after. */
  function crowd(dir: string): { from: string; before: string[]; after: string[] } {
    const from = slow(dir);
    for (let made = 0; ;) {
      const names = listed(join(from, "sub"));
      const [before, after] = [names.slice(0, names.indexOf("big")), names.slice(names.indexOf("big") + 1)];
      if (before.length > 0 && after.length > 9) {
        return { from, before, after };
      }
      for (const end = made + 20; made < end; ++made) {
        put(from, `sub/n${made}`, `n${made}`);
      }
    }
  }

  it("copies a file being written, and what is there of the entries around it, following no link", async () => {
    const dir = freshDir();
    const { from, after } = crowd(dir);
    const sub = join(from, "sub");
    const copy = join(dir, "to/sub");
    const [deleted, linked, piped, rewritten, first, second, third, emptied] = after;
    for (const name of [second, third]) {
      unlinkSync(join(sub, name));
      linkSync(join(sub, first), join(sub, name));
    }
    put(dir, "outside/secret");
    symlinkSync(join(dir, "outside"), join(dir, "link"));
    execFileSync("mkfifo", [join(dir, "pipe")]);
    put(dir, "new", "rewritten");
    utimesSync(join(sub, "big"), 1000, 1000);
    const before = readFileSync(join(sub, "big"));

    const copying = cloneTree(from, join(dir, "to"), LIVE);
    half(dir, "sub/big");
    appendFileSync(join(sub, "big"), "more");
    unlinkSync(join(sub, deleted));
    unlinkSync(join(sub, first));
    unlinkSync(join(sub, emptied));
    mkdirSync(join(sub, emptied));
    renameSync(join(dir, "link"), join(sub, linked));
    renameSync(join(dir, "pipe"), join(sub, piped));
    renameSync(join(dir, "new"), join(sub, rewritten));

    expect(await copying).toEqual({ skipped: [join(sub, piped)] });
    expect(beside(copy)).toEqual(beside(sub).filter((name) => name !== piped));
    expect(readFileSync(join(copy, "big")).equals(before)).toBe(true);
    expect(statSync(join(copy, "big")).mtimeMs).toBe(1_000_000);
    expect(readlinkSync(join(copy, linked))).toBe(join(dir, "outside"));
    expect(readFileSync(join(copy, rewritten), "utf8")).toBe("rewritten");
    expect(statSync(join(copy, second)).ino).toBe(statSync(join(copy, third)).ino);
    expect(beside(join(copy, emptied))).toEqual([]);
    expect(beside(dir)).toEqual(["from", "outside", "to"]);
  });

  it("ends a file cut shorter where it is cut or was read to, never in zeros it did not have", async () => {
    const dir = freshDir();
    const from = join(slow(dir), "sub/big");
    const before = readFileSync(from);
    const copying = cloneTree(from, join(dir, "dense"), LIVE);
    half(dir, ".", join(dir, "dense"));
    truncateSync(from, 1 << 20);
    await copying;

    const dense = readFileSync(join(dir, "dense"));
    expect(dense.length).toBeGreaterThanOrEqual(1 << 20);
    expect(dense.length).toBeLessThan(before.length);
    expect(dense.equals(before.subarray(0, dense.length))).toBe(true);

    writeFileSync(from, before);
    truncateSync(from, 1 << 30);
    appendFileSync(from, "end");
    const sparse = cloneTree(from, join(dir, "sparse"), LIVE);
    half(dir, ".", join(dir, "sparse"));
    truncateSync(from, 1 << 29);
    await sparse;

    expect(statSync(join(dir, "sparse")).size).toBe(1 << 29);
  });

  it("leaves out a folder deleted, or replaced by a link, before it is opened", async () => {
    for (const replaced of [false, true]) {
      const dir = freshDir();
      const from = slow(dir);
      put(dir, "outside/secret");
      // Listed before big, and alone to wait: it is opened once big is copied.
      let inner = "";
      for (let i = 0; inner === ""; ++i) {
        mkdirSync(join(from, `sub/d${i}`));
        const names = listed(join(from, "sub"));
        if (names.indexOf(`d${i}`) < names.indexOf("big")) {
          inner = `d${i}`;
        } else {
          rmdirSync(join(from, `sub/d${i}`));
        }
      }
      const copying = cloneTree(from, join(dir, "to"), LIVE);
      half(dir, "sub/big");
      rmdirSync(join(from, "sub", inner));
      if (replaced) {
        symlinkSync(join(dir, "outside"), join(from, "sub", inner));
      }
      await copying;

      expect(beside(join(dir, "to/sub"))).toEqual(["big", "other"]);
    }
  });

  it("keeps what was read of a folder deleted during its copy, and fails when from itself is gone", async () => {
    const dir = freshDir();
    const { from, before, after } = crowd(dir);
    const copying = cloneTree(from, join(dir, "to"), LIVE);
    half(dir, "sub/big");
    rmSync(join(from, "sub"), { recursive: true });
    await copying;

    const kept = beside(join(dir, "to/sub"));
    expect(kept).toEqual(expect.arrayContaining(["big", ...before]));
    expect(kept).not.toContain(after.at(-1));
    expect(statSync(join(dir, "to/sub/big")).size).toBe(statSync(join(ROOT, "big")).size);

    for (const replaced of [false, true]) {
      const gone = freshDir();
      const source = slow(gone);
      const to = join(gone, "to");
      const failing = failure(source, to, LIVE);
      half(gone, "sub/big");
      rmSync(source, { recursive: true });
      if (replaced) {
        mkdirSync(source);
      }

      expect(await failing).toMatchObject(says("ENOENT", source, to));
      expect(beside(gone)).toEqual(replaced ? ["from"] : []);
    }
  });

  it("gives a second name written since the first was copied a file of its own, which a third shares", async () => {
    const dir = freshDir();
    const { from, before, after } = crowd(dir);
    const [first, second, third] = [before[0], after[0], after[1]];
    for (const name of [second, third]) {
      unlinkSync(join(from, "sub", name));
      linkSync(join(from, "sub", first), join(from, "sub", name));
    }
    const copying = cloneTree(from, join(dir, "to"), LIVE);
    half(dir, "sub/big");
    appendFileSync(join(from, "sub", second), " more");
    await copying;

    expect(readFileSync(join(dir, "to/sub", first), "utf8")).toBe(
      readFileSync(join(from, "sub", first), "utf8").slice(0, -5),
    );
    expect(readFileSync(join(dir, "to/sub", second), "utf8")).toMatch(/ more$/);
    expect(statSync(join(dir, "to/sub", third)).ino).toBe(statSync(join(dir, "to/sub", second)).ino);
  });

  it.skipIf(isRoot)("fails on a folder whose entries are listed and cannot be looked at", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    put(from, "sub/file");
    chmodSync(join(from, "sub"), 0o444);

    expect(await failure(from, join(dir, "to"), LIVE)).toMatchObject(
      says("EACCES", join(from, "sub/file"), join(dir, "to")),
    );
    expect(beside(dir)).toEqual(["from"]);
    chmodSync(join(from, "sub"), 0o755);
  });

  // The temporary folder of macOS holds one name in either case.
  it.runIf(isMac)("fails on a folder whose name the target holds in another case", async () => {
    const dir = freshDir();
    const { from, after } = crowd(dir);
    const name = after.at(-1)!;
    unlinkSync(join(from, "sub", name));
    mkdirSync(join(from, "sub", name));
    const to = join(dir, "to");
    const failing = failure(from, to, LIVE);
    half(dir, "sub/big");
    mkdirSync(join(dir, beside(dir)[0], "sub", name.toUpperCase()));

    expect(await failing).toMatchObject(says("EEXIST", join(from, "sub", name), to));
    expect(beside(dir)).toEqual(["from"]);
  });

  // Btrfs and tmpfs list again an entry made anew during the listing: one put in the copy stands for its first copy.
  it("keeps the first copy of a name listed twice, which no other name of its file joins", async () => {
    const dir = freshDir();
    const { from, before, after } = crowd(dir);
    const [relisted, , second, relinked, third] = after;
    for (const [first, name] of [
      [relisted, second],
      [before[0], relinked],
      [before[0], third],
    ]) {
      unlinkSync(join(from, "sub", name));
      linkSync(join(from, "sub", first), join(from, "sub", name));
    }
    const copying = cloneTree(from, join(dir, "to"), LIVE);
    half(dir, "sub/big");
    const copy = join(dir, beside(dir)[0]);
    put(copy, `sub/${relisted}`, "first");
    put(copy, `sub/${relinked}`, "first");
    mkdirSync(join(copy, "sub", after[1]));
    await copying;

    const texts = [relisted, second, relinked, third].map((name) => readFileSync(join(dir, "to/sub", name), "utf8"));
    expect(texts).toEqual(["first", relisted, "first", before[0]]);
    expect(statSync(join(dir, "to/sub", third)).ino).toBe(statSync(join(dir, "to/sub", before[0])).ino);
    expect(statSync(join(dir, "to/sub", after[1])).isDirectory()).toBe(true);
    expect(beside(join(dir, "to/sub"))).toEqual(beside(join(from, "sub")));
  });

  it.runIf(isLinux)("copies the attributes still there, read again when they grew", () => {
    const dir = freshDir();
    const from = put(dir, "from");
    const python = (code: string, path: string): string =>
      execFileSync("python3", ["-c", `import os, sys; ${code}`, path], { encoding: "utf8" }).trim();
    python("[os.setxattr(sys.argv[1], 'user.' + name, b'value') for name in ('gone', 'grown', 'kept')]", from);
    const env = { LD_PRELOAD: faultsIn(dir), CHANGE_ATTRIBUTES: "1" };
    const [strict, to] = [join(dir, "strict"), join(dir, "to")];

    expect(ends({ from, to: [strict], rounds: 1, options: { copyOnWrite: false } }, "", env)).toEqual(["ENODATA"]);
    expect(ends({ from, to: [to], rounds: 1, options: LIVE }, "", env)).toEqual(["copied"]);
    expect(python("print(*sorted(os.listxattr(sys.argv[1])))", to)).toBe("user.grown user.kept");
  });

  it.runIf(isLinux)("copies what a file holds that says it is empty", async () => {
    const dir = freshDir();
    expect(statSync("/proc/version").size).toBe(0);

    await cloneTree("/proc/version", join(dir, "to"), LIVE);

    expect(readFileSync(join(dir, "to"), "utf8")).toBe(readFileSync("/proc/version", "utf8"));
  });

  it("copies a folder whose entries come, go and change kind without a pause", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    for (let i = 0; i < 200; ++i) {
      put(from, `${i % 10}/keep${i}`);
    }
    put(dir, "outside/secret");
    // By read: node's recursive listing goes through links.
    const names = (root: string): string[] => read(root).map((line) => line.slice(0, line.indexOf(" ")));
    const steady = names(from);
    let changes = 0;
    for (const options of [{}, { exclude: "none" }, { copyOnWrite: false }, isMac ? { copyOnWrite: true } : {}]) {
      const to = join(dir, "to");
      let copied = false;
      const copying = cloneTree(from, to, { ...options, live: true }).finally(() => (copied = true));
      while (!copied) {
        for (let i = 0; i < 20; ++i, ++changes) {
          const path = join(from, String(changes % 10), `change${changes % 70}`);
          rmSync(path, { recursive: true, force: true });
          if (changes % 4 === 0) {
            mkdirSync(path);
          } else if (changes % 4 === 1) {
            symlinkSync(join(dir, "outside"), path);
          } else if (changes % 4 === 2) {
            writeFileSync(path, "text");
          }
        }
        await new Promise(setImmediate);
      }
      await copying;

      expect(names(to).filter((path) => !/^\d\/change\d+$/.test(path))).toEqual(steady);
      rmSync(to, { recursive: true });
    }
    expect(beside(dir)).toEqual(["from", "outside"]);
  });
});

describe("cloneTree calls", () => {
  it("answers and fails the same from the sync form", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    for (let i = 0; i < 40; ++i) {
      put(from, `${i}/a/file`);
    }
    const missing = join(dir, "missing");
    for (const [, options] of WAYS) {
      expect(cloneTreeSync(from, join(dir, "to"), options)).toEqual({ skipped: [] });
      expect(read(join(dir, "to"))).toEqual(read(from));
      rmSync(join(dir, "to"), { recursive: true });
    }
    let thrown: unknown;
    try {
      cloneTreeSync(missing, join(dir, "to"));
    } catch (error) {
      thrown = error;
    }
    for (const error of [thrown, await failure(missing, join(dir, "to"))]) {
      expect(error).toMatchObject(says("ENOENT", missing, join(dir, "to")));
    }
    expect(beside(dir)).toEqual(["from"]);
  });

  it.skipIf(isWindows)(
    "refuses a from that is no file, link or folder, a parent of to that is a file, and a name too long",
    async () => {
      const dir = freshDir();
      put(dir, "file");
      const below = join(dir, "file/to");
      const long = join(dir, "n".repeat(300));

      expect(await failure("/dev/null", join(dir, "to"))).toMatchObject(says("EINVAL", "/dev/null", join(dir, "to")));
      expect(await failure(join(dir, "file"), below)).toMatchObject(says("ENOTDIR", below, below));
      expect(await failure(join(dir, "file"), long)).toMatchObject(says("ENAMETOOLONG", long, long));
      expect(beside(dir)).toEqual(["file"]);
    },
  );

  it.skipIf(isWindows || isRoot)(
    "fails once, and leaves nothing, when many entries or the folder of to refuse",
    async () => {
      const dir = freshDir();
      const from = join(dir, "from");
      for (let i = 0; i < 60; ++i) {
        put(from, `${i}/file`, "x", 0);
      }
      put(dir, "fine");
      mkdirSync(join(dir, "closed"));
      chmodSync(join(dir, "closed"), 0o555);
      const closed = join(dir, "closed/to");
      for (const [, options] of WAYS) {
        expect(await failure(from, join(dir, "to"), options)).toMatchObject({
          code: "EACCES",
          path: expect.stringMatching(/\/from\/\d+\/file$/),
        });
        expect(await failure(join(dir, "fine"), closed, options)).toMatchObject(says("EACCES", closed, closed));
      }
      expect(beside(dir)).toEqual(["closed", "fine", "from"]);
      expect(beside(join(dir, "closed"))).toEqual([]);
    },
  );

  it("throws a TypeError for a path with a NUL, which would cut it, and makes nothing", () => {
    const dir = freshDir();
    put(dir, "from/file");
    for (const [from, to] of [
      ["from", "to\0.bak"],
      ["from\0.bak", "to"],
    ]) {
      expect(() => cloneTree(join(dir, from), join(dir, to))).toThrow(TypeError);
      expect(() => cloneTreeSync(join(dir, from), join(dir, to))).toThrow(TypeError);
    }
    expect(beside(dir)).toEqual(["from"]);
  });

  it.skipIf(isWindows)("leaves nothing when the process runs out of descriptors", () => {
    const dir = freshDir();
    for (const branch of ["a", "b", "c", "d"]) {
      put(dir, `from/${branch}/${"d/".repeat(40)}file`);
    }
    const to = Array.from({ length: 8 }, (_, i) => join(dir, `to-${i}`));
    // one call holds two descriptors a level: none can end, and each removes its copy beside the others' copying
    const codes = ends({ from: join(dir, "from"), to, rounds: 15, options: { copyOnWrite: false } }, "ulimit -n 90;");

    expect(codes).toEqual(Array.from({ length: 120 }, () => "EMFILE"));
    expect(beside(dir)).toEqual(["from"]);
  });

  it.runIf(isLinux)("refuses a to whose folder is a part of from mounted elsewhere", async (context) => {
    const dir = freshDir();
    put(dir, "from/part/file");
    mkdirSync(join(dir, "view"));
    if (spawnSync("mount", ["--bind", join(dir, "from/part"), join(dir, "view")]).status !== 0) {
      context.skip("this process may not mount");
    }
    try {
      const to = join(dir, "view/to");
      expect(await failure(join(dir, "from"), to)).toMatchObject(says("EINVAL", to, to));
      expect(beside(join(dir, "view"))).toEqual(["file"]);
    } finally {
      execFileSync("umount", [join(dir, "view")]);
    }
  });

  it.runIf(isLinux).each([
    ["fails on a file whose bytes are lost at its close", "LOSE_FILE"],
    ["takes another temporary name when its own is taken, and leaves that one alone", "TAKE_NAME"],
  ])("%s", (_title, fault) => {
    const dir = freshDir();
    put(dir, "from/file");
    const faults = faultsIn(dir);
    const call = { from: join(dir, "from"), to: [join(dir, "to")], rounds: 1, options: { copyOnWrite: false } };

    const codes = ends(call, "", { LD_PRELOAD: faults, [fault]: "1" });

    if (fault === "LOSE_FILE") {
      expect(codes).toEqual(["ENOSPC"]);
      expect(beside(dir)).toEqual(["faults", "from"]);
    } else {
      expect(codes).toEqual(["copied"]);
      expect(beside(dir)).toEqual([expect.stringMatching(/^\.fsh-[0-9a-f]{16}\.tmp$/), "faults", "from", "to"]);
      expect(read(join(dir, "to"))).toEqual(read(join(dir, "from")));
    }
  });

  it("throws a TypeError for an empty path, or a copyOnWrite or live that is no boolean", () => {
    const dir = freshDir();
    expect(() => cloneTree("", join(dir, "to"))).toThrow(TypeError);
    expect(() => cloneTreeSync(dir, "")).toThrow(TypeError);
    // @ts-expect-error: the wrong type is the case
    expect(() => cloneTree(dir, join(dir, "../to"), { copyOnWrite: "yes" })).toThrow(TypeError);
    // @ts-expect-error: the wrong type is the case
    expect(() => cloneTree(dir, join(dir, "../to"), { live: 1 })).toThrow(TypeError);
    expect(existsSync(join(dir, "../to"))).toBe(false);
  });

  it("copies from more calls than the pool has threads, and leaves no descriptor open", async () => {
    const dir = freshDir();
    const from = join(dir, "from");
    for (let i = 0; i < 16; ++i) {
      put(from, `${i % 4}/${i}/file`);
    }
    const before = read(from);
    const open = (): number => (isWindows ? 0 : readdirSync("/dev/fd").length);
    const opened = open();

    const calls = Array.from({ length: 40 }, (_, i) =>
      cloneTree(from, join(dir, "to", String(i)), WAYS[i % WAYS.length][1]),
    );
    await Promise.all(calls);

    for (let i = 0; i < calls.length; ++i) {
      expect(read(join(dir, "to", String(i)))).toEqual(before);
    }
    if (!isWindows && !isRoot) {
      chmodSync(join(from, "3/3/file"), 0);
      for (const [, options] of WAYS) {
        await failure(from, join(dir, "failed"), options);
      }
    }
    expect(open()).toBe(opened);
  });
});
