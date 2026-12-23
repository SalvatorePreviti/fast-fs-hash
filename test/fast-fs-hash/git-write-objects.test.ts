import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";

import type { GitNewObject } from "fast-fs-hash";
import { GitRepository } from "fast-fs-hash";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS } from "./_git-cases";
import { readGit, runGit } from "./_run-git";
import { tmpRoot } from "./_tmp-root";

const ROOT = tmpRoot("git-write-objects");
const isWindows = process.platform === "win32";
const PERSON = "A U Thor <a@example.com> 1700000000 +0130";

const blob = (text: string): GitNewObject => ({ type: "blob", data: Buffer.from(text) });

describe.each(BOTH_FORMATS)("GitRepository.writeObjects in %s", (_, init) => {
  const hash = init.includes("--object-format=sha256") ? "sha256" : "sha1";
  const width = hash === "sha256" ? 64 : 40;
  let root = "";
  let repository: GitRepository;
  let made = 0;

  beforeEach(() => {
    root = join(ROOT, `${hash}-${made++}`);
    mkdirSync(root, { recursive: true });
    runGit(root, ["init", "-q", ...init]);
    repository = new GitRepository({ root });
  });

  afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

  /** The id git's documentation gives an object: the hash of its type, size, a NUL and its bytes. */
  const idOf = ({ type, data }: GitNewObject) =>
    createHash(hash).update(`${type} ${data.length}\0`).update(data).digest("hex");

  const tree = (...entries: [mode: string, name: string, id: string][]): GitNewObject => ({
    type: "tree",
    data: Buffer.concat(
      entries.flatMap(([mode, name, id]) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]),
    ),
  });
  const commit = (lines: string, message: string | Buffer = "one\n"): GitNewObject => ({
    type: "commit",
    data: Buffer.concat([Buffer.from(`${lines}\n`), Buffer.from(message)]),
  });
  const people = `author ${PERSON}\ncommitter C <> 0 -1200\n`;

  /** A file and a program in a folder beside a link and a submodule, a commit, a merge of it and a tag. */
  const everyKind = (): GitNewObject[] => {
    const file = blob("hello\n");
    const empty = blob("");
    const folder = tree(["100644", "a", idOf(file)], ["100755", "run", idOf(empty)]);
    const top = tree(
      ["120000", "a.link", idOf(file)],
      ["40000", "a", idOf(folder)], // after a.link, as a/
      ["160000", "module", "1".repeat(width)],
    );
    const first = commit(`tree ${idOf(top)}\n${people}`);
    const second = commit(`tree ${idOf(folder)}\n${people}`, Buffer.from([0xe9, 0x0a, 0x0a, 0x20]));
    const merge = commit(
      `tree ${idOf(top)}\nparent ${idOf(first)}\nparent ${idOf(second)}\n${people}encoding ISO-8859-1\n`,
      "no line end",
    );
    const tag: GitNewObject = {
      type: "tag",
      data: Buffer.from(`object ${idOf(merge)}\ntype commit\ntag v/1.0\ntagger ${PERSON}\n\ntold\n`),
    };
    return [tag, merge, first, second, top, folder, empty, file]; // each before what it names
  };

  const filesOf = (folder: string) =>
    readdirSync(join(root, ".git", "objects", folder), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();

  const fsck = () => readGit(root, ["fsck", "--full", "--strict", "--no-dangling"]).toString();

  /** Whether git reads each back byte for byte. */
  const expectRead = (objects: readonly GitNewObject[]) => {
    const input = objects.map((object) => `${idOf(object)}\n`).join("");
    const bytes = objects.flatMap((object) => [
      Buffer.from(`${idOf(object)} ${object.type} ${object.data.length}\n`),
      object.data,
      Buffer.from("\n"),
    ]);
    expect(readGit(root, ["cat-file", "--batch"], { input }).equals(Buffer.concat(bytes))).toBe(true);
  };

  it("writes every kind in one pack, which git and an open GitRepository read back", async () => {
    const objects = everyKind();
    const ids = objects.map(idOf);
    expect(repository.readSync(ids)).toEqual(ids.map(() => null));

    expect(repository.writeObjectsSync([...objects, objects[0]!])).toEqual([...ids, ids[0]]);

    expect(filesOf("")).toEqual([expect.stringMatching(/^pack-[0-9a-f]+\.idx$/), expect.stringMatching(/\.pack$/)]);
    expect(repository.readSync(ids)).toEqual(objects.map((object, i) => ({ ...object, id: ids[i] })));
    expectRead(objects);
    expect(fsck()).toBe("");
    runGit(root, ["update-ref", "refs/tags/v", ids[0]!]);
    runGit(root, ["repack", "-a", "-d", "-q"]);
    expectRead(objects);
    expect(await repository.writeObjects([])).toEqual([]);
  });

  it("writes each alone as a loose file, one there already made young and not written again", async () => {
    const objects = everyKind();
    for (const object of objects) {
      expect(await repository.writeObjects([object])).toEqual([idOf(object)]);
    }
    expect(filesOf("").length).toBe(objects.length);
    expectRead(objects);
    expect(fsck()).toBe("");

    const id = idOf(objects[0]!);
    const path = join(root, ".git", "objects", id.slice(0, 2), id.slice(2));
    const { ino, mode } = statSync(path);
    expect(isWindows || (mode & 0o222) === 0).toBe(true);
    utimesSync(path, 1000, 1000);
    repository.writeObjectsSync(objects);
    expect(filesOf("").length).toBe(objects.length);
    expect(statSync(path).ino).toBe(ino);
    expect(statSync(path).mtimeMs).toBeGreaterThan(1e12);
  });

  it("indexes a pack of a thousand objects as git does", () => {
    const objects = Array.from({ length: 1000 }, (_unused, i) => blob(`${i}\n`.repeat(i)));
    repository.writeObjectsSync(objects);
    expect(filesOf("").length).toBe(2);
    expectRead(objects);
    expect(fsck()).toBe("");
  });

  it("refuses what git hash-object refuses, nothing written", async () => {
    const id = "2".repeat(width);
    const head = `tree ${id}\n`;
    const tagged = `object ${id}\ntype blob\n`;
    const bad: [why: RegExp, object: GitNewObject][] = [
      [/order/, tree(["100644", "b", id], ["100644", "a", id])],
      [/order/, tree(["40000", "a", id], ["100644", "a.b", id])],
      [/one name/, tree(["100644", "a", id], ["100644", "a", id])],
      [/one name/, tree(["100644", "a", id], ["100644", "a.b", id], ["40000", "a", id])],
      [/mode/, tree(["040000", "a", id])],
      [/mode/, tree(["100664", "a", id])],
      [/null id/, tree(["100644", "a", "0".repeat(width)])],
      [/'\.git'/, tree(["40000", ".GIT", id])],
      [/'\.git'/, tree(["40000", "..", id])],
      [/a link/, tree(["120000", ".gitmodules", id])],
      [/an entry that/, tree(["100644", "a/b", id])],
      [/an entry that/, tree(["100644", "", id])],
      [/an entry that/, tree(["100644", "a", id.slice(2)])],
      [/'tree <id>'/, commit(people)],
      [/'tree <id>'/, commit(`tree ${id.slice(1)}\n${people}`)],
      [/'parent'/, commit(`${head}parent 12\n${people}`)],
      [/'author'/, commit(`${head}committer ${PERSON}\n`)],
      [/'author'/, commit(`${head}author ${PERSON}\nauthor ${PERSON}\n`)],
      ...["A <a> x +0000", "A <a> 01 +0000", "A <a> 1 0000", "A 1 +0000", "<a> 1 +0000", "A <a>", "A <a> 1 +0000 "].map(
        (person): [RegExp, GitNewObject] => [/'author'/, commit(`${head}author ${person}\ncommitter ${PERSON}\n`)],
      ),
      [/NUL/, commit(head + people, "a\0")],
      [/end/, { type: "commit", data: Buffer.from(`${head}${people}x y`) }],
      [/'object <id>'/, { type: "tag", data: Buffer.from(`type blob\ntag v\ntagger ${PERSON}\n\n`) }],
      [/'object <id>'/, { type: "tag", data: Buffer.from(`object ${id}\ntype file\ntag v\ntagger ${PERSON}\n\n`) }],
      [/'tag <name>'/, { type: "tag", data: Buffer.from(`${tagged}tag a..b\ntagger ${PERSON}\n\n`) }],
      [/'tagger'/, { type: "tag", data: Buffer.from(`${tagged}tag v\n\n`) }],
    ];
    for (const [why, object] of bad) {
      const write = () => repository.writeObjectsSync([blob("fine"), object]);
      expect(write, object.data.toString()).toThrow(TypeError);
      expect(write, object.data.toString()).toThrow(why);
      expect(write).toThrow(`objects[1] is no ${object.type} git takes`);
    }
    await expect(repository.writeObjects([bad[0]![1]])).rejects.toThrow(TypeError);
    const untyped = (json: string) => () => repository.writeObjectsSync(JSON.parse(json));
    expect(untyped('[{ "type": "file" }]')).toThrow("no such type: file");
    expect(untyped('[{ "type": "blob", "data": "text" }]')).toThrow("must be a Uint8Array");
    const large: GitNewObject = { type: "blob", data: new Uint8Array(2 ** 30 + 1) };
    expect(() => repository.writeObjectsSync([large])).toThrow("at most 1 GiB");
    expect(filesOf("")).toEqual([]);
  });

  it.skipIf(isWindows || process.getuid?.() === 0)("tells why a file cannot be written, none left half way", () => {
    const pack = join(root, ".git", "objects", "pack");
    chmodSync(pack, 0o555);
    try {
      expect(() => repository.writeObjectsSync(everyKind())).toThrow(
        expect.objectContaining({ code: "EACCES", message: expect.stringContaining(pack) }),
      );
    } finally {
      chmodSync(pack, 0o755);
    }
    expect(filesOf("")).toEqual([]);
    expect(repository.writeObjectsSync(everyKind())).toHaveLength(8);
  });

  it("leaves a repository git reads where the writer is killed half way", async () => {
    const objects = everyKind();
    repository.writeObjectsSync(objects);
    const pack = join(root, ".git", "objects", "pack");
    const child = spawn(
      process.execPath,
      [join(import.meta.dirname, "_child-process-helper.mjs"), JSON.stringify({ mode: "write-objects", root })],
      { stdio: "inherit" },
    );
    const ended = once(child, "exit");
    const half = () => readdirSync(pack).some((name) => name.startsWith("tmp_"));
    while (child.exitCode === null && !half()) {
      await new Promise(setImmediate);
    }
    child.kill("SIGKILL");
    expect(await ended).toEqual([null, "SIGKILL"]);

    expect(fsck()).toBe("");
    expectRead(objects);
    expect(repository.writeObjectsSync([blob("after")])).toEqual([idOf(blob("after"))]);
    expectRead([blob("after")]);
  });
});

it("answers null outside a repository, nothing written", () => {
  const folder = join(ROOT, "none");
  mkdirSync(folder, { recursive: true });
  const repository = new GitRepository({ root: folder, env: { ...process.env, GIT_CEILING_DIRECTORIES: ROOT } });
  expect(repository.writeObjectsSync([blob("a")])).toBeNull();
  expect(readdirSync(folder)).toEqual([]);
  expect(existsSync(join(ROOT, ".git"))).toBe(false);
});
