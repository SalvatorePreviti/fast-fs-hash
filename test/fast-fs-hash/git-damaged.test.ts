import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { deflateSync } from "node:zlib";

import { GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { addIndexExtension } from "./_git-index";

const cases = new GitCases("git-damaged", { loose: true });

afterAll(() => cases.clean());

/** What a GitRepositoryDamagedError for the file `path`, of the object `object` or of none, holds: its code, its
 *  fields and its message. */
function expectDamaged(error: unknown, path: string, object: string | null): void {
  if (!(error instanceof GitRepositoryDamagedError)) {
    return expect.fail(`not a GitRepositoryDamagedError: ${String(error)}`);
  }
  const damaged = error;
  expect(damaged.code).toBe("EDAMAGED");
  expect(damaged.path).toBe(path);
  expect(damaged.object).toBe(object);
  const at = object === null ? path : `${path}, object ${object}`;
  expect(damaged.message).toBe(`git repository damaged at ${at}: repair it with git (git fsck)`);
}

/** The error a sync call throws. */
function thrown(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return expect.fail("nothing was thrown");
}

/** The error an async call rejects with. */
async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return expect.fail("nothing was rejected");
}

const sha1 = (data: Buffer) => createHash("sha1").update(data).digest();

describe("GitRepositoryDamagedError", () => {
  it("is thrown, and rejected, for a loose object whose file does not inflate to an object", async () => {
    const { dir, id, path } = cases.kept(() => {
      const dir = cases.repo({ a: "1\n" });
      const id = "ab".repeat(20);
      const path = `${dir}/.git/objects/ab/${id.slice(2)}`;
      cases.puts(dir, { [path]: deflateSync(Buffer.from("blob three\0abc")) }); // a size that is no number
      return { dir, id, path };
    });
    const repository = cases.repository(dir);
    expectDamaged(
      thrown(() => repository.readSync([id])),
      path,
      id,
    );
    expectDamaged(await rejected(repository.read([id])), path, id);
    // the sound objects of the repository are read still
    expect(repository.readSync(["HEAD:a"])?.map((object) => object?.data.toString())).toEqual(["1\n"]);
  });

  it("is thrown for a loose object whose file is empty, on each platform", () => {
    const { dir, id, path } = cases.kept(() => {
      const dir = cases.repo({ a: "1\n" });
      const id = cases.git(dir, "rev-parse", "HEAD:a");
      const path = `${dir}/.git/objects/${id.slice(0, 2)}/${id.slice(2)}`;
      chmodSync(path, 0o644);
      writeFileSync(path, "");
      return { dir, id, path };
    });
    expectDamaged(
      thrown(() => cases.repository(dir).readSync([id])),
      path,
      id,
    );
  });

  it("is thrown, and rejected, for an object a pack lists whose entry does not inflate", async () => {
    const { dir, id, folder, name } = cases.kept(() => {
      const dir = cases.repo({ a: "1\n" });
      cases.git(dir, "repack", "-adq");
      const id = cases.git(dir, "rev-parse", "HEAD:a");
      const folder = `${dir}/.git/objects/pack`;
      const name = readdirSync(folder)
        .find((each) => each.endsWith(".idx"))!
        .replace(/\.idx$/, "");
      // <id> blob <size> <size in the pack> <offset>: the entry's own header is one byte for a size below 16
      const row = cases
        .git(dir, "verify-pack", "-v", `${folder}/${name}.idx`)
        .split("\n")
        .find((line) => line.startsWith(id))!;
      const [, , , inPack, offset] = row.split(/\s+/).map(Number);
      // the stream of the entry made no zlib stream, the pack and its index otherwise whole, their checksums right
      const pack = readFileSync(`${folder}/${name}.pack`);
      pack.fill(0xff, offset! + 1, offset! + inPack!);
      const packed = Buffer.concat([pack.subarray(0, -20), sha1(pack.subarray(0, -20))]);
      const index = readFileSync(`${folder}/${name}.idx`);
      const body = Buffer.concat([index.subarray(0, -40), packed.subarray(-20)]);
      rmSync(`${folder}/${name}.pack`); // git made them read-only
      rmSync(`${folder}/${name}.idx`);
      writeFileSync(`${folder}/${name}.pack`, packed);
      writeFileSync(`${folder}/${name}.idx`, Buffer.concat([body, sha1(body)]));
      return { dir, id, folder, name };
    });

    const repository = cases.repository(dir);
    const path = `${folder}/${name}.pack`;
    expectDamaged(
      thrown(() => repository.readSync([id])),
      path,
      id,
    );
    expectDamaged(await rejected(repository.read([id])), path, id);
  });

  it("is thrown, and rejected, for an index that does not parse, and not for one of another version", async () => {
    const dir = cases.repo({ a: "1\n" });
    const path = `${dir}/.git/index`;
    const sound = readFileSync(path);
    const repository = cases.repository(dir);
    expect(repository.trackedSync()?.toString()).toBe("a\0");

    writeFileSync(path, "DIRC, cut short");
    expectDamaged(
      thrown(() => repository.trackedSync()),
      path,
      null,
    );
    expectDamaged(await rejected(repository.status([`${dir}/a`])), path, null);

    // a version git writes none of (2 to 4 are known), below or above, is not damage: no answer, as git has none
    for (const version of [1, 5]) {
      const other = Buffer.from(sound);
      other.writeUInt32BE(version, 4);
      writeFileSync(path, other);
      expect(repository.trackedSync(), `version ${version}`).toBeNull();
      expect(await repository.tracked(), `version ${version}`).toBeNull();
      expect(repository.statusSync([`${dir}/a`]), `version ${version}`).toEqual(["unknown"]);
    }

    // nor is an extension of a lowercase signature, which git must not skip
    writeFileSync(path, sound);
    addIndexExtension(path, "zzzz");
    expect(repository.trackedSync()).toBeNull();
    expect(await repository.tracked()).toBeNull();
  });

  it("is thrown, and rejected, for a split index whose shared index is gone or does not parse", async () => {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "update-index", "--split-index");
    cases.puts(dir, { b: "2\n" });
    cases.git(dir, "add", "b");
    const named = cases.git(dir, "rev-parse", "--shared-index-path");
    expect(named).toMatch(/sharedindex\.[0-9a-f]+$/);
    const path = `${dir}/.git/${named.split("/").pop()}`;
    const repository = cases.repository(dir);
    expect(repository.trackedSync()?.toString()).toBe("a\0b\0");
    const shared = readFileSync(path);

    writeFileSync(path, "not a shared index");
    expectDamaged(
      thrown(() => repository.trackedSync()),
      path,
      null,
    );
    expectDamaged(await rejected(repository.status([`${dir}/a`])), path, null);

    rmSync(path);
    expectDamaged(
      thrown(() => repository.trackedSync()),
      path,
      null,
    );
    expectDamaged(await rejected(repository.status([`${dir}/a`])), path, null);

    writeFileSync(path, shared); // put back, it is read again
    expect(repository.trackedSync()?.toString()).toBe("a\0b\0");
  });

  // As root, a mode does not stop a read; on Windows a mode does not stop one either
  const modes = process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!modes)("is not thrown for a file that cannot be opened now: no answer, as only git can tell", () => {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "update-index", "--split-index");
    cases.puts(dir, { b: "2\n" });
    cases.git(dir, "add", "b");
    const shared = `${dir}/.git/${cases.git(dir, "rev-parse", "--shared-index-path").split("/").pop()}`;
    const id = cases.git(dir, "rev-parse", "HEAD:a");
    const loose = `${dir}/.git/objects/${id.slice(0, 2)}/${id.slice(2)}`;
    const repository = cases.repository(dir);
    expect(repository.trackedSync()?.toString()).toBe("a\0b\0");
    expect(repository.readSync([id])?.map((object) => object?.data.toString())).toEqual(["1\n"]);

    chmodSync(loose, 0);
    try {
      expect(repository.readSync([id])).toEqual([undefined]);
    } finally {
      chmodSync(loose, 0o444);
    }
    chmodSync(shared, 0);
    try {
      expect(repository.trackedSync()).toBeNull();
    } finally {
      chmodSync(shared, 0o444);
    }
    expect(repository.trackedSync()?.toString()).toBe("a\0b\0");
  });

  it("is not thrown for a pack of a version git does not write: no answer", () => {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "repack", "-adq");
    const id = cases.git(dir, "rev-parse", "HEAD:a");
    const folder = `${dir}/.git/objects/pack`;
    const pack = `${folder}/${readdirSync(folder).find((each) => each.endsWith(".pack"))!}`;
    const repository = cases.repository(dir);
    expect(repository.readSync([id])?.map((object) => object?.data.toString())).toEqual(["1\n"]);

    const bytes = readFileSync(pack);
    bytes.writeUInt32BE(4, 4); // "PACK", then the version: git writes 2 and 3
    chmodSync(pack, 0o644);
    writeFileSync(pack, bytes);
    expect(cases.repository(dir).readSync([id])).toEqual([undefined]);
  });
});

describe("GitRepositoryDamagedError, of the files of a store", () => {
  /** A repository of one commit whose objects are in one pack: its stem, and the id of its one blob. */
  function packed(): { dir: string; stem: string; id: string } {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "repack", "-adq");
    const folder = `${dir}/.git/objects/pack`;
    const name = readdirSync(folder)
      .find((each) => each.endsWith(".idx"))!
      .replace(/\.idx$/, "");
    return { dir, stem: `${folder}/${name}`, id: cases.git(dir, "rev-parse", "HEAD:a") };
  }

  /** Writes `change`'s bytes of the file `path` in its place, which git made read-only. */
  function rewrite(path: string, change: (bytes: Buffer) => Buffer): void {
    const bytes = change(Buffer.from(readFileSync(path)));
    rmSync(path);
    writeFileSync(path, bytes);
  }

  // [the file, how it is damaged, its bytes so]
  const damages: [string, string, (bytes: Buffer) => Buffer][] = [
    [".pack", "has no PACK at its start", (bytes) => Buffer.concat([Buffer.from("PUCK"), bytes.subarray(4)])],
    [".pack", "is cut short", (bytes) => bytes.subarray(0, -30)],
    [".pack", "is shorter than a header", (bytes) => bytes.subarray(0, 8)],
    [".pack", "is empty", () => Buffer.alloc(0)],
    [
      ".pack",
      "ends in a checksum its .idx does not name",
      (bytes) => Buffer.concat([bytes.subarray(0, -1), Buffer.from([~bytes.at(-1)! & 255])]),
    ],
    [".idx", "is cut short", (bytes) => bytes.subarray(0, 100)],
    [".idx", "is empty", () => Buffer.alloc(0)],
    [".idx", "is a byte short of its size", (bytes) => bytes.subarray(0, -1)],
  ];

  it("is thrown, and rejected, for a text among several counted at once, whose one copy does not inflate", async () => {
    const names = ["a", "b", "c", "d"];
    const { dir, stem, id } = cases.kept(() => {
      const dir = cases.repo(Object.fromEntries(names.map((name) => [name, `${name}\n`.repeat(9)])));
      cases.puts(dir, Object.fromEntries(names.map((name) => [name, `${name}${name}\n`.repeat(9)])));
      cases.commit(dir);
      cases.puts(dir, Object.fromEntries(names.map((name) => [name, ""]))); // else the files are read, not the objects
      cases.commit(dir);
      cases.git(dir, "repack", "-adfq", "--window=0"); // whole, so their sizes are read without inflating them
      const folder = `${dir}/.git/objects/pack`;
      const stem = `${folder}/${basename(
        readdirSync(folder).find((name) => name.endsWith(".idx"))!,
        ".idx",
      )}`;
      const id = cases.git(dir, "rev-parse", "HEAD~1:c");
      const entry = cases
        .git(dir, "verify-pack", "-v", `${stem}.idx`)
        .split("\n")
        .find((line) => line.startsWith(id))!;
      const [, , , packed, offset] = entry.split(/ +/);
      const end = Number(offset) + Number(packed);
      rewrite(`${stem}.pack`, (bytes) => bytes.fill(0, end - 4, end)); // its checksum
      return { dir, stem, id };
    });
    const options = { from: "HEAD~2", to: "HEAD~1", format: "numstat" } as const;
    const repository = cases.repository(dir);
    expectDamaged(
      thrown(() => repository.diffSync(options)),
      `${stem}.pack`,
      id,
    );
    expectDamaged(await rejected(repository.diff(options)), `${stem}.pack`, id);
  });

  it("is thrown by writeIndex and search for a delta whose base's entry does not read, until a sound copy is there", () => {
    const text = Array.from({ length: 200 }, (_line, i) => `line ${i} ${i * 7919}\n`).join("");
    const dir = cases.repo({ a: text, b: `${text}more\n` });
    cases.git(dir, "repack", "-adfq");
    const folder = `${dir}/.git/objects/pack`;
    const stem = `${folder}/${basename(
      readdirSync(folder).find((name) => name.endsWith(".idx"))!,
      ".idx",
    )}`;
    // <id> blob <size> <size in the pack> <offset>, of a delta its depth and its base's id too
    const rows = cases
      .git(dir, "verify-pack", "-v", `${stem}.idx`)
      .split("\n")
      .map((line) => line.split(/ +/));
    const delta = rows.find((row) => row[1] === "blob" && row.length === 7)!;
    const base = rows.find((row) => row[0] === delta[6])!;
    rewrite(`${stem}.pack`, (bytes) => {
      bytes[Number(base[4])]! &= 0x8f; // its type, in three bits, one git has none of
      return bytes;
    });
    const id = delta[0]!;
    const data = id === cases.git(dir, "rev-parse", "HEAD:a") ? text : `${text}more\n`;
    const repository = cases.repository(dir);
    const folders = [id === cases.git(dir, "rev-parse", "HEAD:a") ? "a" : "b"];
    const found = Buffer.from(`${folders[0]}\0`);
    const search = (binary: boolean) => repository.searchSync("line 7 ", { index: true, binary, folders });
    expectDamaged(
      thrown(() => search(true)),
      `${stem}.pack`,
      id,
    );
    expectDamaged(
      thrown(() => search(false)),
      `${stem}.pack`,
      id,
    );
    expect(repository.searchSync("line 7 ", { folders })).toEqual(found); // from the disk
    const write = () => repository.writeIndexSync([{ path: "a", mode: 0o100644, id }]);
    rmSync(`${dir}/.git/index`);
    expectDamaged(thrown(write), `${stem}.pack`, id);
    mkdirSync(`${dir}/.git/objects/${id.slice(0, 2)}`, { recursive: true });
    writeFileSync(
      `${dir}/.git/objects/${id.slice(0, 2)}/${id.slice(2)}`,
      deflateSync(Buffer.from(`blob ${Buffer.byteLength(data)}\0${data}`)),
    );
    expect(write()).toBe(true);
    cases.git(dir, "read-tree", "HEAD");
    expect([search(true), search(false)]).toEqual([found, found]);
  });

  it("names a damaged pack by the objects folder asked, though a link leads there", async () => {
    const { dir, stem, id, link } = cases.kept(() => {
      const { dir, stem, id } = packed();
      rewrite(`${stem}.pack`, (bytes) => Buffer.concat([Buffer.from("PUCK"), bytes.subarray(4)]));
      const link = `${dir}-objects`;
      symlinkSync(`${dir}/.git/objects`, link, "junction");
      return { dir, stem, id, link };
    });
    const repository = cases.repository(dir, { ...cases.env, GIT_OBJECT_DIRECTORY: link });
    const path = `${link}/pack/${basename(stem)}.pack`;
    expectDamaged(
      thrown(() => repository.readSync([id])),
      path,
      id,
    );
    expectDamaged(await rejected(repository.read([id])), path, id);
  });

  for (const [extension, how, change] of damages) {
    it(`is thrown, and rejected, for an object looked for where a pack's ${extension} ${how}, as git fails`, async () => {
      const { dir, stem, id } = cases.kept(() => {
        const { dir, stem, id } = packed();
        rewrite(`${stem}${extension}`, change);
        return { dir, stem, id };
      });
      const repository = cases.repository(dir);
      expectDamaged(
        thrown(() => repository.readSync([id])),
        `${stem}${extension}`,
        id,
      );
      expectDamaged(await rejected(repository.read([id])), `${stem}${extension}`, id);
      expect(await cases.ask(dir, ["cat-file", "-p", id])).toBeNull();
    });
  }

  it("is not thrown for a pack's .idx of a version git does not write: no answer", () => {
    const { dir, id } = cases.kept(() => {
      const { dir, stem, id } = packed();
      rewrite(`${stem}.idx`, (bytes) => {
        bytes.writeUInt32BE(3, 4); // after its signature: git writes 2
        return bytes;
      });
      return { dir, id };
    });
    expect(cases.repository(dir).readSync([id])).toEqual([undefined]);
  });

  it("is thrown, and rejected, for an index of no bytes, where git fails too", async () => {
    const { dir, path } = cases.kept(() => {
      const dir = cases.repo({ a: "1\n" });
      const path = `${dir}/.git/index`;
      writeFileSync(path, "");
      return { dir, path };
    });
    const repository = cases.repository(dir);
    expectDamaged(
      thrown(() => repository.trackedSync()),
      path,
      null,
    );
    expectDamaged(await rejected(repository.status([`${dir}/a`])), path, null);
    expect(await cases.ask(dir, ["ls-files"])).toBeNull();
  });

  it("is thrown, and rejected, for a commit-graph whose commit has a parent past the commits it holds, where git fails too", async () => {
    const { dir, path } = cases.kept(() => {
      const dir = cases.repo({ a: "1\n" });
      for (const text of ["2\n", "3\n"]) {
        cases.puts(dir, { a: text });
        cases.commit(dir);
      }
      cases.git(dir, "commit-graph", "write", "--reachable");
      const tip = cases.git(dir, "rev-parse", "HEAD");
      const path = `${dir}/.git/objects/info/commit-graph`;
      rewrite(path, (bytes) => {
        // gitformat-commit-graph(5): a chunk table of 12-byte rows after the 8-byte header; each commit's row in CDAT
        // is its tree's id, then its first parent's position
        const chunk = (id: string) => {
          for (let row = 8; ; row += 12) {
            if (bytes.toString("latin1", row, row + 4) === id) {
              return Number(bytes.readBigUInt64BE(row + 4));
            }
          }
        };
        const names = chunk("OIDL");
        let at = 0;
        while (bytes.toString("hex", names + at * 20, names + at * 20 + 20) !== tip) {
          ++at;
        }
        bytes.writeUInt32BE(3, chunk("CDAT") + at * 36 + 20); // positions 0 to 2 are the graph's
        return bytes;
      });
      return { dir, path };
    });
    const repository = cases.repository(dir);
    expectDamaged(
      thrown(() => repository.logSync({ from: "HEAD" })),
      path,
      null,
    );
    expectDamaged(await rejected(repository.log({ from: "HEAD" })), path, null);
    expect(await cases.ask(dir, ["rev-list", "HEAD"])).toBeNull();
  });

  it.each([
    ["first", 20],
    ["second", 24],
  ])(
    "is thrown for a commit-graph chain whose lower layer names a merge's %s parent by a position of the layer above it",
    (_parent, offset) => {
      const dir = cases.repo({ a: "1\n" });
      const first = cases.git(dir, "rev-parse", "HEAD");
      cases.puts(dir, { a: "2\n" });
      cases.commit(dir);
      const merge = cases.git(dir, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-p", first, "-m", "m");
      cases.git(dir, "update-ref", "HEAD", merge);
      cases.git(dir, "commit-graph", "write", "--reachable", "--split");
      for (const text of ["3\n", "4\n"]) {
        cases.puts(dir, { a: text });
        cases.commit(dir);
      }
      cases.git(dir, "commit-graph", "write", "--reachable", "--split=no-merge");
      const graphs = `${dir}/.git/objects/info/commit-graphs`;
      const chain = readFileSync(`${graphs}/commit-graph-chain`, "utf8").trim().split("\n");
      expect(chain.length).toBe(2);
      const path = `${graphs}/graph-${chain[0]}.graph`;
      rewrite(path, (bytes) => {
        const chunk = (id: string) => {
          for (let row = 8; ; row += 12) {
            if (bytes.toString("latin1", row, row + 4) === id) {
              return Number(bytes.readBigUInt64BE(row + 4));
            }
          }
        };
        const names = chunk("OIDL");
        let at = 0;
        while (bytes.toString("hex", names + at * 20, names + at * 20 + 20) !== merge) {
          ++at;
        }
        // 0 to 2 are the lower layer's, 3 and 4 the upper's: past the first of those, a commit all the same
        bytes.writeUInt32BE(4, chunk("CDAT") + at * 36 + offset);
        return bytes;
      });
      expectDamaged(
        thrown(() => cases.repository(dir).logSync({ from: "HEAD" })),
        path,
        null,
      );
    },
  );
});

describe("GitRepositoryDamagedError, of an object another names", () => {
  /** Two commits of a, d/e/f, each changed in the second. */
  function twice(): string {
    const dir = cases.repo({ a: "a\n", "d/e/f": "1\n" });
    cases.puts(dir, { a: "b\n", "d/e/f": "2\n" });
    cases.commit(dir);
    return dir;
  }

  /** Puts `bytes`, deflated as a loose object, in the place of the object `id`, or none. */
  function swap(dir: string, id: string, bytes?: Buffer): void {
    const path = `${dir}/.git/objects/${id.slice(0, 2)}/${id.slice(2)}`;
    rmSync(path, { force: true });
    if (bytes !== undefined) {
      mkdirSync(`${dir}/.git/objects/${id.slice(0, 2)}`, { recursive: true });
      writeFileSync(path, deflateSync(bytes));
    }
  }

  it("is thrown, and rejected, for a tree a tree names that is gone, or whose entries do not parse, as git fails", async () => {
    for (const bytes of [undefined, Buffer.from("tree 9\u{0}100644 1\u{0}")]) {
      const dir = twice();
      const id = cases.git(dir, "rev-parse", bytes === undefined ? "HEAD:d/e" : "HEAD:d");
      swap(dir, id, bytes);
      const repository = cases.repository(dir);
      const at = `${dir}/.git/objects`;
      expectDamaged(
        thrown(() => repository.treeSync("HEAD", { recursive: true })),
        at,
        id,
      );
      expectDamaged(await rejected(repository.tree("HEAD", { recursive: true })), at, id);
      expectDamaged(
        thrown(() => repository.diffSync({ from: "HEAD~1", to: "HEAD" })),
        at,
        id,
      );
      expect(await cases.ask(dir, ["diff", "HEAD~1", "HEAD"])).toBeNull();
      expect(repository.treeSync("HEAD")?.toString()).toContain("\ta\0"); // the top tree alone reads
    }
  });

  it("is thrown for a blob a tree names that is gone, where its lines are counted, as git fails", () => {
    const { dir, id } = cases.kept(() => {
      const dir = twice();
      const id = cases.git(dir, "rev-parse", "HEAD:a");
      swap(dir, id);
      return { dir, id };
    });
    expectDamaged(
      thrown(() => cases.repository(dir).diffSync({ from: "HEAD~1", to: "HEAD", format: "numstat" })),
      `${dir}/.git/objects`,
      id,
    );
    expect(cases.git(dir, "diff", "--name-only", "HEAD~1", "HEAD")).toBe("a\nd/e/f"); // the trees alone read
  });

  it("is thrown for a commit whose bytes do not parse, as git fails", async () => {
    const { dir, id } = cases.kept(() => {
      const dir = twice();
      const id = cases.git(dir, "rev-parse", "HEAD~1");
      swap(dir, id, Buffer.from("commit 8\0garbage\n"));
      return { dir, id };
    });
    const repository = cases.repository(dir);
    const at = `${dir}/.git/objects`;
    expectDamaged(
      thrown(() => repository.logSync({ from: "HEAD" })),
      at,
      id,
    );
    expectDamaged(
      thrown(() => repository.resolveSync(["HEAD~1^{tree}"])),
      at,
      id,
    );
    expect(await cases.ask(dir, ["rev-list", "HEAD"])).toBeNull();
    expect(repository.resolveSync(["HEAD~1"])).toEqual([id]); // named, not read
  });

  it("is not thrown for a blob a tag of a blob leads to, nor past a folder replaced by such a tag, as git fails or passes", async () => {
    const dir = twice();
    const repository = cases.repository(dir);
    cases.git(dir, "tag", "-a", "-m", "t", "blobtag", cases.git(dir, "rev-parse", "HEAD:a"));
    expect(repository.diffSync({ from: "blobtag" })).toBeNull();
    expect(repository.diffSync({ from: "blobtag", to: "HEAD" })).toBeNull();
    expect(await cases.ask(dir, ["diff", "blobtag", "HEAD"])).toBeNull();
    cases.git(dir, "replace", "-f", cases.git(dir, "rev-parse", "HEAD~1:d"), cases.git(dir, "rev-parse", "blobtag"));
    expect(repository.resolveSync(["HEAD~1:d/e/f"])).toEqual([null]);
    expect(await cases.ask(dir, ["rev-parse", "HEAD~1:d/e/f"])).toBeNull();
    expect(repository.diffSync({ from: "HEAD~1", to: "HEAD" })).toBeNull();
    expect(await cases.ask(dir, ["diff", "HEAD~1", "HEAD"])).toBeNull();
    expect(repository.treeSync("HEAD~1", { recursive: true })).toBeNull();
  });

  it.each([
    ["remote.origin.promisor", "true", "the repository's config"],
    ["remote.promisor", "true", "the repository's config"],
    ["remote.origin.partialCloneFilter", "blob:none", "the repository's config"],
    ["extensions.partialClone", "origin", "the repository's config"],
    ["remote.origin.promisor", "true", "a global config file"],
    ["remote.origin.promisor", "true", "GIT_CONFIG_COUNT"],
  ])(
    "is not thrown for an object gone where %s is %s in %s, a partial clone without a .promisor file",
    (key, value, where) => {
      const dir = twice();
      let env = cases.env;
      if (where === "a global config file") {
        const global = `${dir}/.git/global-config`;
        cases.git(dir, "config", "--file", global, key, value);
        env = { ...cases.env, GIT_CONFIG_GLOBAL: global };
      } else if (where === "GIT_CONFIG_COUNT") {
        env = { ...cases.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: value };
      } else {
        cases.git(dir, "config", "core.repositoryFormatVersion", "1");
        cases.git(dir, "config", key, value);
      }
      swap(dir, cases.git(dir, "rev-parse", "HEAD:d/e"));
      const repository = cases.repository(dir, env);
      expect(repository.diffSync({ from: "HEAD~1", to: "HEAD", format: "numstat" })).toBeNull();
      expect(repository.resolveSync(["HEAD:d/e/f"])).toEqual([undefined]); // only git can tell: it may fetch it
      expect(repository.treeSync("HEAD", { recursive: true })).toBeNull();
    },
  );

  it("is thrown where the config names no promisor remote git takes: one set false, one whose name starts with /", () => {
    const { dir, id } = cases.kept(() => {
      const dir = twice();
      cases.git(dir, "config", "remote.origin.promisor", "false");
      cases.git(dir, "config", "remote./x.promisor", "true");
      const id = cases.git(dir, "rev-parse", "HEAD:a");
      swap(dir, id);
      return { dir, id };
    });
    expectDamaged(
      thrown(() => cases.repository(dir).diffSync({ from: "HEAD~1", to: "HEAD", format: "numstat" })),
      `${dir}/.git/objects`,
      id,
    );
  });

  // A folder entry's mode says tree, as an object before it would: git fsck and git ls-tree fail on any other
  it.each([
    "a commit whose tree is a blob",
    "a tag of a blob",
    "a tag that says tree of a blob",
    "a tag that says tree of a commit",
    "a commit of a tree",
    "a well-formed tag of a tree",
  ])("is thrown alike by tree, resolve and diff for a folder entry naming %s, nothing replaced", (kind) => {
    const { dir, named, commit } = cases.kept(() => {
      const dir = twice();
      const blob = cases.blob(dir, "no tree\n");
      const who = "a <a@a> 1700000000 +0000";
      const write = (type: string, text: string) =>
        cases.gitIn(dir, text, "hash-object", "-t", type, "--literally", "-w", "--stdin").trim();
      const named = {
        "a commit whose tree is a blob": () => write("commit", `tree ${blob}\nauthor ${who}\ncommitter ${who}\n\nc\n`),
        "a tag of a blob": () => write("tag", `object ${blob}\ntype blob\ntag t\ntagger ${who}\n\nt\n`),
        "a tag that says tree of a blob": () => write("tag", `object ${blob}\ntype tree\ntag t\ntagger ${who}\n\nt\n`),
        "a tag that says tree of a commit": () =>
          write("tag", `object ${cases.git(dir, "rev-parse", "HEAD")}\ntype tree\ntag t\ntagger ${who}\n\nt\n`),
        "a commit of a tree": () =>
          write("commit", `tree ${cases.git(dir, "rev-parse", "HEAD:d")}\nauthor ${who}\ncommitter ${who}\n\nc\n`),
        "a well-formed tag of a tree": () =>
          write("tag", `object ${cases.git(dir, "rev-parse", "HEAD:d")}\ntype tree\ntag t\ntagger ${who}\n\nt\n`),
      }[kind]!();
      const entry = (mode: string, name: string, id: string) =>
        Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]);
      const tree = cases.gitIn(
        dir,
        Buffer.concat([entry("100644", "a", cases.git(dir, "rev-parse", "HEAD:a")), entry("40000", "d", named)]),
        "hash-object",
        "-t",
        "tree",
        "--literally",
        "-w",
        "--stdin",
      );
      const commit = cases.git(dir, "commit-tree", tree.trim(), "-p", "HEAD", "-m", "c2");
      return { dir, named, commit };
    });
    const repository = cases.repository(dir);
    const at = `${dir}/.git/objects`;
    expectDamaged(
      thrown(() => repository.treeSync(commit, { recursive: true })),
      at,
      named,
    );
    expectDamaged(
      thrown(() => repository.resolveSync([`${commit}:d/e/f`])),
      at,
      named,
    );
    expectDamaged(
      thrown(() => repository.diffSync({ from: "HEAD", to: commit })),
      at,
      named,
    );
  });

  it.each([false, true])(
    "is thrown for a tag that says blob of a commit, peeled to a commit, with a commit-graph: %s",
    (graph) => {
      const { dir, commit } = cases.kept(() => {
        const dir = twice();
        if (graph) {
          cases.git(dir, "commit-graph", "write", "--reachable");
        }
        const commit = cases.git(dir, "rev-parse", "HEAD");
        const tag = cases.gitIn(
          dir,
          `object ${commit}\ntype blob\ntag x\ntagger a <a@a> 1700000000 +0000\n\nt\n`,
          "hash-object",
          "-t",
          "tag",
          "--literally",
          "-w",
          "--stdin",
        );
        cases.git(dir, "update-ref", "refs/tags/x", tag.trim());
        return { dir, commit };
      });
      expectDamaged(
        thrown(() => cases.repository(dir).resolveSync(["refs/tags/x^{commit}"])),
        `${dir}/.git/objects`,
        commit,
      );
    },
  );

  it("names the alternate's objects folder for a tree there whose entries do not parse", () => {
    const { lender, dir, id } = cases.kept(() => {
      const lender = twice();
      const dir = cases.repo({ x: "1\n" });
      writeFileSync(`${dir}/.git/objects/info/alternates`, `${lender}/.git/objects\n`);
      const id = cases.git(lender, "rev-parse", "HEAD:d");
      swap(lender, id, Buffer.from("tree 9\u{0}100644 1\u{0}"));
      return { lender, dir, id };
    });
    expectDamaged(
      thrown(() => cases.repository(dir).treeSync(cases.git(lender, "rev-parse", "HEAD"), { recursive: true })),
      `${lender}/.git/objects`,
      id,
    );
  });
});
