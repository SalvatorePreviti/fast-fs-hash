/**
 * `writeFileAtomic` and `writeFileAtomicSync`: a temp file beside the target, renamed over it, so a reader sees the
 * old bytes or the new ones; equal bytes are not written again; a failure throws and leaves no temp file.
 */
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { WriteFileAtomicOptions } from "fast-fs-hash";
import { digestFile, writeFileAtomic, writeFileAtomicSync } from "fast-fs-hash";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vite-plus/test";

import { tmpRoot } from "./_tmp-root";

const ROOT = tmpRoot("write-file-atomic");
const posixTest = test.skipIf(process.platform === "win32");

type Data = string | ArrayBufferView | ArrayBuffer;
type Write = (file: string, data: Data, options?: WriteFileAtomicOptions) => Promise<boolean>;

const twins: [string, Write][] = [
  ["writeFileAtomic", writeFileAtomic],
  ["writeFileAtomicSync", async (file, data, options) => writeFileAtomicSync(file, data, options)],
];

// Root gives a file to anyone, another user to a second group of its own alone
const root = process.getuid?.() === 0;
const otherGroup = root ? 1 : process.getgroups?.().find((id) => id !== process.getgid!());

const onTmpfs = process.platform === "linux" && statfsSync(tmpdir()).type === 0x01021994;

const modeOf = (file: string): number => statSync(file).mode & 0o7777;

beforeAll(() => rmSync(ROOT, { recursive: true, force: true }));
beforeEach(() => mkdirSync(ROOT, { recursive: true }));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe.each(twins)("%s", (name, write) => {
  let dir = "";
  beforeEach(() => {
    dir = path.join(ROOT, name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
  });

  test("writes, replaces with shorter text, and leaves no temp file behind", async () => {
    const file = path.join(dir, "basic.txt");
    const wrote = [await write(file, "first"), await write(file, "2nd")];
    expect([wrote, readFileSync(file, "utf8"), readdirSync(dir)]).toEqual([[true, true], "2nd", ["basic.txt"]]);
  });

  test("equal bytes are not written, so the file keeps its mtime; the same length with other bytes is", async () => {
    const file = path.join(dir, "same.txt");
    writeFileSync(file, "aaaa");
    utimesSync(file, 1000, 1000);
    expect([await write(file, "aaaa"), statSync(file).mtimeMs]).toEqual([false, 1_000_000]);
    expect([await write(file, "aaab"), readFileSync(file, "utf8")]).toEqual([true, "aaab"]);
  });

  test("onlyIfChanged: false writes equal bytes again, for a new mtime", async () => {
    const file = path.join(dir, "touched.txt");
    writeFileSync(file, "aaaa");
    utimesSync(file, 1000, 1000);
    const wrote = await write(file, "aaaa", { onlyIfChanged: false });
    expect([wrote, statSync(file).mtimeMs > 1_000_000]).toEqual([true, true]);
  });

  posixTest.each([0o755, 0o4755, 0o2755])("keeps the mode the file had: %o", async (mode) => {
    const file = path.join(dir, "script.sh");
    writeFileSync(file, "echo 1\n");
    chownSync(file, -1, process.getgid!()); // its folder's group is another on macOS, which takes no set-group-ID then
    chownSync(dir, -1, process.getgid!());
    chmodSync(file, mode);
    await write(file, "echo 2\n");
    expect([readFileSync(file, "utf8"), modeOf(file)]).toEqual(["echo 2\n", mode]);
  });

  test.skipIf(otherGroup === undefined)("a set-ID bit does not pass to another owner or group", async () => {
    const file = path.join(dir, "script.sh");
    chownSync(dir, -1, process.getgid!());
    writeFileSync(file, "echo 1\n");
    chownSync(file, root ? 1 : -1, otherGroup!);
    chmodSync(file, 0o6750);
    await write(file, "echo 2\n");
    expect(modeOf(file)).toBe(0o750);
  });

  test("flush: false writes, replaces and leaves no temp file as well", async () => {
    const file = path.join(dir, "cache.txt");
    const wrote = [await write(file, "first", { flush: false }), await write(file, "2nd", { flush: false })];
    expect([wrote, readFileSync(file, "utf8"), readdirSync(dir)]).toEqual([[true, true], "2nd", ["cache.txt"]]);
  });

  posixTest("a mode asked for is set exactly on a new file, on a changed one and on one of equal bytes", async () => {
    const file = path.join(dir, "mode.txt");
    const wrote = [await write(file, "a", { mode: 0o666 }), modeOf(file)];
    wrote.push(await write(file, "b", { mode: 0o600 }), modeOf(file));
    utimesSync(file, 1000, 1000);
    wrote.push(await write(file, "b", { mode: 0o640 }), modeOf(file), statSync(file).mtimeMs);
    expect(wrote).toEqual([true, 0o666, true, 0o600, false, 0o640, 1_000_000]);
  });

  posixTest("a new file's mode is set on one not there yet alone, and `mode` wins over it", async () => {
    const file = path.join(dir, "new.txt");
    const plain = path.join(dir, "plain.txt");
    writeFileSync(plain, "a");
    await write(file, "a");
    expect(modeOf(file)).toBe(modeOf(plain));
    rmSync(file);
    const modes: number[] = [];
    for (const data of ["a", "b", "b"]) {
      await write(file, data, { newMode: 0o666 });
      modes.push(modeOf(file));
      chmodSync(file, 0o640);
    }
    await write(file, "c", { newMode: 0o666, mode: 0o600 });
    modes.push(modeOf(file));
    const other = path.join(dir, "other.txt");
    await write(other, "c", { newMode: 0o666, mode: 0o600 });
    modes.push(modeOf(other));
    expect(modes).toEqual([0o666, 0o640, 0o640, 0o600, 0o600]);
  });

  posixTest("a new file's mode is for one put where a link led nowhere too, not for the target of a link", async () => {
    const link = path.join(dir, "link.txt");
    symlinkSync("target.txt", link);
    await write(link, "a", { newMode: 0o666 });
    const replaced = [lstatSync(link).isFile(), modeOf(link)];
    rmSync(link);
    writeFileSync(path.join(dir, "target.txt"), "old", { mode: 0o600 });
    symlinkSync("target.txt", link);
    await write(link, "b", { newMode: 0o666 });
    expect([...replaced, lstatSync(link).isSymbolicLink(), modeOf(link)]).toEqual([true, 0o666, true, 0o600]);
  });

  posixTest("writes through a link to a file, keeping the link", async () => {
    const target = path.join(dir, "target.txt");
    const link = path.join(dir, "link.txt");
    writeFileSync(target, "old");
    symlinkSync("target.txt", link);
    const wrote = [await write(link, "new"), await write(link, "new")];
    expect([wrote, lstatSync(link).isSymbolicLink(), readFileSync(target, "utf8")]).toEqual([
      [true, false],
      true,
      "new",
    ]);
  });

  posixTest("replaces a link to nothing or to a folder with the file", async () => {
    mkdirSync(path.join(dir, "folder"));
    for (const to of ["nothing", "folder"]) {
      const link = path.join(dir, `to-${to}`);
      symlinkSync(to, link);
      await write(link, "data");
      expect([lstatSync(link).isFile(), readFileSync(link, "utf8")]).toEqual([true, "data"]);
    }
    expect(readdirSync(path.join(dir, "folder"))).toEqual([]);
  });

  test("writes a file whose name is of 255 bytes, in folders not there yet", async () => {
    const names = ["n".repeat(255), `n${"é".repeat(127)}`];
    if (process.platform !== "win32") {
      names.push(`${"n".repeat(250)}\\bcde`); // no separator there
    }
    for (const name of names) {
      const file = path.join(dir, "a/b", name);
      await write(file, "long");
      expect(readFileSync(file, "utf8")).toBe("long");
    }
  });

  test("takes every kind of bytes, a view its own part alone, and nothing at all", async () => {
    const file = path.join(dir, "bytes.bin");
    const bytes = new Uint8Array([9, 0, 254, 255, 0, 9]);
    const kinds: Data[] = [bytes.subarray(1, 5), new DataView(bytes.buffer, 1, 4), bytes.slice(1, 5).buffer];
    for (const data of kinds) {
      await write(file, data, { onlyIfChanged: false });
      expect([...readFileSync(file)]).toEqual([0, 254, 255, 0]);
    }
    expect([await write(file, ""), await write(file, new Uint8Array(0)), statSync(file).size]).toEqual([
      true,
      false,
      0,
    ]);
  });

  test("makeFolders: false refuses a missing parent folder and makes none, and writes into one there", async () => {
    const missing = path.join(dir, "gone/file.txt");
    const refused = { code: "ENOENT", syscall: "writeFileAtomic", path: missing };
    await expect((async () => write(missing, "x", { makeFolders: false }))()).rejects.toMatchObject(refused);
    const file = path.join(dir, "there.txt");
    expect([await write(file, "x", { makeFolders: false }), readdirSync(dir)]).toEqual([true, ["there.txt"]]);
    expect(await write(missing, "x", { makeFolders: true })).toBe(true);
  });

  test("a file that cannot be written throws the system's error and leaves no temp file", async () => {
    const blocker = path.join(dir, "blocker");
    writeFileSync(blocker, "not a folder");
    const child = path.join(blocker, "child.txt");
    const code = process.platform === "win32" ? expect.any(String) : "ENOTDIR";
    await expect(write(child, "nope")).rejects.toMatchObject({ code, syscall: "writeFileAtomic", path: child });
    const folder = path.join(dir, "folder");
    mkdirSync(folder);
    await expect(write(folder, "nope")).rejects.toThrow(folder);
    expect(readdirSync(dir)).toEqual(["blocker", "folder"]);
  });

  test("refuses a path, data or a mode of the wrong kind", async () => {
    const file = path.join(dir, "refused.txt");
    const calls: unknown[][] = [
      [1, "x"],
      ["a\0b", "x"],
      [file, 1],
      [file, "x", { mode: "600" }],
      [file, "x", { mode: 0o10000 }],
      [file, "x", { mode: 1.5 }],
      [file, "x", { newMode: -1 }],
    ];
    for (const args of calls) {
      await expect(async () => Reflect.apply(write, undefined, args)).rejects.toThrow(TypeError);
    }
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("writeFileAtomic", () => {
  test("concurrent writers leave one whole file, and no temp file", async () => {
    const dir = path.join(ROOT, "concurrent");
    const file = path.join(dir, "file.txt");
    const values = Array.from({ length: 16 }, (_, i) => "x".repeat(i + 1));
    await Promise.all(values.map((v) => writeFileAtomic(file, v)));
    expect(values).toContain(readFileSync(file, "utf8"));
    expect(readdirSync(dir)).toEqual(["file.txt"]);
  });

  // On Linux's tmpfs a write has no disk to wait for
  test.skipIf(onTmpfs)("a write that waits for the disk holds up no other call", async () => {
    const small = path.join(ROOT, "small.txt");
    writeFileSync(small, "a");
    let overtook = false;
    for (let round = 0; round < 10 && !overtook; ++round) {
      let settled = 0;
      const writes = Array.from({ length: 4 }, (_, i) =>
        writeFileAtomic(path.join(ROOT, `many-${i}`), `${round}`).then(() => ++settled),
      );
      await digestFile(small);
      overtook = settled < 3; // one after the other, all four end first
      await Promise.all(writes);
    }
    expect(overtook).toBe(true);
  });

  test("writes the bytes its buffer held at the call", async () => {
    const file = path.join(ROOT, "copied.bin");
    const bytes = new Uint8Array([1, 2, 3]);
    const written = writeFileAtomic(file, bytes);
    bytes.fill(9);
    await written;
    expect([...readFileSync(file)]).toEqual([1, 2, 3]);
  });
});
