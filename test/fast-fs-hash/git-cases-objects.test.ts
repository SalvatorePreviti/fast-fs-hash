import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { crc32, deflateSync } from "node:zlib";

import { GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { FORMATS, GitCases, INDEX } from "./_git-cases";
import type { Env } from "./_run-git";

const cases = new GitCases("git-cases-objects", { loose: true });

afterAll(() => cases.clean());

const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `line ${from + i}\n`).join("");

/** Expects of each object named, of HEAD's tree, history and short id, and of the changes since its parent what git
 *  answers in `root`; gives the objects' bytes. */
async function expectObjects(root: string, names: readonly string[], env: Env = cases.env) {
  const ask = (...args: string[]) => cases.ask(root, args, env);
  const repository = cases.repository(root, env);
  const [short, tree, log, ...says] = await Promise.all([
    ask("rev-parse", "--short", "HEAD"),
    ask("ls-tree", "-z", "--full-tree", "HEAD"),
    ask("log", "--format=%H"),
    ...names.map((name) => ask("cat-file", "blob", name)),
  ]);
  const texts = says.map((said) => said?.toString() ?? null);
  const ours = repository.readSync(names)?.map((object) => object && object.data.toString());
  expect(ours ?? names.map(() => null)).toEqual(texts);
  expect(repository.shortIdSync("HEAD")).toEqual(short?.toString().trimEnd() ?? null);
  expect(repository.treeSync("HEAD")?.toString() ?? null).toEqual(tree?.toString() ?? null);
  expect(
    repository
      .logSync()
      ?.map((id) => `${id}\n`)
      .join("") ?? null,
  ).toEqual(log?.toString() ?? null);
  const asked = { root, env };
  if (tree === null) {
    expect(repository.diffSync({ from: "HEAD~1", to: "HEAD" })).toBeNull(); // git diff compares files named HEAD there
    return texts;
  }
  await Promise.all([
    cases.expectDiff(root, { from: "HEAD~1", to: "HEAD" }, asked),
    cases.expectDiff(root, { from: "HEAD~1", to: INDEX }, asked),
    cases.expectChanges(root, undefined, asked),
  ]);
  return texts;
}

/** Two commits, the second's change of `a` one a pack holds as a delta. */
function commits(...init: string[]): string {
  const dir = cases.repo({ a: lines(0, 200), "s/b": "b\n" }, ...init);
  cases.puts(dir, { a: `${lines(0, 199)}last\n` });
  cases.commit(dir);
  return dir;
}

const objectsOf = (dir: string) => `${dir}/.git/objects`;

/** The file of the loose object `id` in `dir`. */
const looseFile = (dir: string, id: string) => `${objectsOf(dir)}/${id.slice(0, 2)}/${id.slice(2)}`;

/** What GitRepositoryDamagedError holds for the file `path`, of the object `object` or of none. */
const damagedAt = (path: string, object: string | null) => expect.objectContaining({ code: "EDAMAGED", path, object });

/** The error `call` throws, which is a GitRepositoryDamagedError. */
function damage(call: () => unknown): GitRepositoryDamagedError {
  try {
    call();
  } catch (error) {
    if (error instanceof GitRepositoryDamagedError) {
      return error;
    }
    return expect.fail(`not a GitRepositoryDamagedError: ${String(error)}`);
  }
  return expect.fail("no GitRepositoryDamagedError thrown");
}

const blobId = (data: Buffer) => createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

/** Writes the blob `data` into the objects folder `store` as a file of its own that starts with `header`; gives its
 *  id. */
function loose(store: string, data: Buffer, header = `blob ${data.length}\0`): string {
  const id = blobId(data);
  mkdirSync(`${store}/${id.slice(0, 2)}`, { recursive: true });
  writeFileSync(`${store}/${id.slice(0, 2)}/${id.slice(2)}`, deflateSync(Buffer.concat([Buffer.from(header), data])));
  return id;
}

describe.each(FORMATS)("a pack index of version 1, %s", (_, init) => {
  const indexes = (dir: string) =>
    readdirSync(`${objectsOf(dir)}/pack`)
      .filter((name) => name.endsWith(".idx"))
      .map((name) => `${objectsOf(dir)}/pack/${name}`);
  const repack = (dir: string, version: number, ...options: string[]) =>
    cases.git(dir, "-c", `pack.indexVersion=${version}`, "repack", "-dq", ...options);

  it.each([
    ["alone", [1]],
    ["beside one of version 2", [2, 1]],
    ["under a multi-pack-index", [1, 1]],
  ] as const)("is read %s", async (name, versions) => {
    const { dir, found } = cases.kept(() => {
      const dir = commits(...init);
      for (const version of versions) {
        repack(dir, version);
        cases.puts(dir, { [`more${version}`]: `${version}\n` });
        cases.commit(dir);
      }
      repack(dir, versions.at(-1)!);
      if (name.startsWith("under")) {
        cases.git(dir, "multi-pack-index", "write");
      }
      // Version 2 starts with a signature
      const found = indexes(dir).map((file) => (readFileSync(file).readUInt32BE(0) === 0xff744f63 ? "2" : "1"));
      return { dir, found };
    });
    expect(found.sort()).toEqual([...versions, versions.at(-1)].map(String).sort());
    const texts = await expectObjects(dir, ["HEAD:a", "HEAD:s/b", "HEAD~2:a", "HEAD:none"]);
    expect(texts).toEqual([expect.any(String), "b\n", expect.any(String), null]);
    const ids = cases.git(dir, "rev-list", "--objects", "--no-object-names", "HEAD").split("\n");
    await cases.expectRevisions(dir, [...ids, ...ids.map((id) => id.slice(0, 6)), "0".repeat(7)]);
  });

  it.each([
    ["a byte too long", (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(1)]), true],
    ["a byte too short", (bytes: Buffer) => bytes.subarray(0, -1), true],
    ["cut in its first table", (bytes: Buffer) => bytes.subarray(0, 1000), true],
    [
      "of a later version's start",
      (bytes: Buffer) => Buffer.concat([Buffer.from([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 3]), bytes]),
      false,
    ],
  ])("is none of its pack's %s: damaged where git wrote none so", async (_name, broken, damaged) => {
    const dir = cases.kept(() => {
      const dir = commits(...init);
      repack(dir, 1, "-a");
      const [index] = indexes(dir);
      const bytes = readFileSync(index!);
      rmSync(index!);
      writeFileSync(index!, broken(bytes));
      return dir;
    });
    expect(await cases.ask(dir, ["cat-file", "blob", "HEAD:a"])).toBeNull();
    const repository = cases.repository(dir);
    if (damaged) {
      expect(() => repository.readSync(["HEAD:a"])).toThrow(GitRepositoryDamagedError);
      expect(() => repository.logSync()).toThrow(GitRepositoryDamagedError);
    } else {
      expect(repository.readSync(["HEAD:a"])?.[0] ?? undefined).toBeUndefined();
      expect(repository.logSync()).toBeNull();
    }
  });
});

describe.each(FORMATS)("a GitRepository kept between calls, %s", (_, init) => {
  it("reads the packs as they are at each call: packed, under a multi-pack-index, added, removed", async () => {
    const dir = commits(...init);
    const names = ["HEAD:a", "HEAD~1:a", "HEAD:s/b"];
    const kept = cases.repository(dir);
    let settled = 1e9;
    // its pack folder older than the second it is listed in: kept from the second call, asked again at the third
    const step = async () => {
      settled += 10;
      utimesSync(`${objectsOf(dir)}/pack`, settled, settled);
      for (let i = 0; i < 3; ++i) {
        const says = await Promise.all(names.map((name) => cases.ask(dir, ["cat-file", "blob", name])));
        const ours = kept.readSync(names)?.map((object) => object?.data.toString() ?? null);
        expect(ours).toEqual(says.map((said) => said?.toString() ?? null));
      }
    };
    await step();
    cases.git(dir, "repack", "-adq");
    await step();
    cases.git(dir, "multi-pack-index", "write");
    await step();
    cases.puts(dir, { a: "later\n" });
    cases.commit(dir);
    cases.git(dir, "repack", "-dq"); // a pack beside the multi-pack-index
    await step();
    const ask = async (args: string[], input?: string) =>
      (await cases.ask(dir, args, cases.env, input))!.toString().trimEnd();
    const gone = await ask(["hash-object", "-w", "--stdin"], "gone\n");
    const pack = `${objectsOf(dir)}/pack/pack-${await ask(["pack-objects", "-q", ".git/objects/pack/pack"], `${gone}\n`)}`;
    cases.git(dir, "prune-packed");
    names.push(gone);
    await step();
    rmSync(`${pack}.pack`); // as gc prunes it
    rmSync(`${pack}.idx`);
    expect(await cases.ask(dir, ["cat-file", "blob", gone])).toBeNull();
    await step();
  });

  it("walks the history as it is at each call, where its packs keep what their commits say: replaced, a loose parent gone", async () => {
    const dir = commits(...init);
    cases.puts(dir, { "s/b": "c\n" });
    cases.commit(dir);
    cases.git(dir, "repack", "-adq");
    utimesSync(`${objectsOf(dir)}/pack`, 1e9, 1e9); // older than its listing: kept from the second call
    const kept = cases.repository(dir);
    const said = async (args: string[]) => (await cases.ask(dir, args))?.toString().trimEnd() ?? null;
    const root = (await said(["rev-list", "--max-parents=0", "HEAD"]))!;
    /** `gone`: the commit git fails at, gone from the store: each call throws GitRepositoryDamagedError for it. */
    const step = async (gone?: string) => {
      const log = await said(["log", "--format=%H", root, "HEAD"]);
      for (let i = 0; i < 3; ++i) {
        // the third call reads what the second kept with the packs; the root, packed, first: the packs are listed
        // before any loose commit is read
        if (gone === undefined) {
          expect(kept.logSync({ from: [root, "HEAD"] })).toEqual(log!.split("\n"));
        } else {
          expect(log).toBeNull();
          expect(() => kept.logSync({ from: [root, "HEAD"] })).toThrow(
            expect.objectContaining({ code: "EDAMAGED", object: gone }),
          );
        }
      }
    };
    await step();
    const instead = await said(["commit-tree", "HEAD~1^{tree}", "-m", "instead"]);
    cases.git(dir, "replace", "HEAD~1", instead!);
    await step();
    cases.git(dir, "replace", "-d", "HEAD~1");
    await step();
    cases.puts(dir, { a: "loose\n" });
    cases.commit(dir);
    const parent = (await said(["rev-parse", "HEAD"]))!;
    cases.puts(dir, { a: "on top\n" });
    cases.commit(dir);
    await step();
    rmSync(`${objectsOf(dir)}/${parent.slice(0, 2)}/${parent.slice(2)}`); // no pack holds it
    await step(parent);
  });

  it("answers several history calls together as git while they build what the packs keep", async () => {
    const dir = commits(...init);
    const said = async (args: string[]) => (await cases.ask(dir, args))?.toString().trimEnd() ?? null;
    const main = (await said(["symbolic-ref", "--short", "HEAD"]))!;
    cases.git(dir, "checkout", "-qb", "side", "HEAD~1");
    for (let i = 0; i < 6; ++i) {
      cases.puts(dir, { [`side${i}`]: `${i}\n` });
      cases.commit(dir);
    }
    cases.git(dir, "checkout", "-q", main);
    for (let i = 0; i < 6; ++i) {
      cases.puts(dir, { [`main${i}`]: `${i}\n` });
      cases.commit(dir);
      if (i === 3) {
        cases.git(dir, "merge", "-q", "--no-ff", "-m", "merged", "side~2");
      }
    }
    cases.git(dir, "repack", "-adq");
    utimesSync(`${objectsOf(dir)}/pack`, 1e9, 1e9); // older than its listing: kept from the second call
    const kept = cases.repository(dir);
    const split = (text: string | null) => text?.split("\n") ?? null;
    const [log, logNot, counts, bases, ancestor] = await Promise.all([
      said(["log", "--format=%H", "HEAD"]),
      said(["log", "--format=%H", "side", "--not", "HEAD~2"]),
      said(["rev-list", "--left-right", "--count", `${main}...side`]),
      said(["merge-base", "--all", "HEAD~1", "side"]),
      cases.ask(dir, ["merge-base", "--is-ancestor", "side~2", "HEAD"]),
    ]);
    const [ahead, behind] = counts!.split("\t").map(Number);
    // lists the packs: the calls below build their records
    expect(kept.logSync({ limit: 1 })).toEqual([split(log)![0]]);
    for (let round = 0; round < 3; ++round) {
      const ours = await Promise.all([
        kept.log({ from: "HEAD" }),
        kept.log({ from: "side", not: "HEAD~2" }),
        kept.aheadBehind(main, "side"),
        kept.mergeBases("HEAD~1", "side"),
        kept.isAncestor("side~2", "HEAD"),
        kept.log({ from: "HEAD" }),
      ]);
      expect(ours).toEqual([split(log), split(logNot), { ahead, behind }, split(bases), ancestor !== null, split(log)]);
    }
  });

  it("keeps what a commit that does not read says as git reads it: a parent line that is no id", async () => {
    const dir = commits(...init);
    cases.git(dir, "repack", "-adq");
    const said = async (args: string[]) => (await cases.ask(dir, args))?.toString().trimEnd() ?? null;
    const head = (await said(["rev-parse", "HEAD"]))!;
    const tree = (await said(["rev-parse", "HEAD^{tree}"]))!;
    const people = "author a <a@b.c> 1700000000 +0000\ncommitter a <a@b.c> 1700000000 +0000\n";
    const text = `tree ${tree}\nparent ${head}\nparent ${"z".repeat(head.length)}\n${people}\nbroken\n`;
    const broken = cases.gitIn(dir, text, "hash-object", "-t", "commit", "-w", "--literally", "--stdin");
    cases.gitIn(dir, `${broken}\n`, "pack-objects", "-q", ".git/objects/pack/pack");
    cases.git(dir, "prune-packed");
    // a child, loose: a call reads the broken commit as a parent, where what the packs keep is asked
    const child = cases.gitIn(
      dir,
      `tree ${tree}\nparent ${broken}\n${people}\nchild\n`,
      "hash-object",
      "-t",
      "commit",
      "-w",
      "--stdin",
    );
    utimesSync(`${objectsOf(dir)}/pack`, 1e9, 1e9); // older than its listing: kept from the second call
    const kept = cases.repository(dir);
    expect(await said(["log", "--format=%H", head, child])).toBeNull();
    for (let i = 0; i < 3; ++i) {
      // the third call reads the broken commit from what the second kept, a record that ends at the line git stops
      // at; HEAD, packed, first: the packs are listed before the loose child is read. Each throws for it, damaged
      expect(() => kept.logSync({ from: [head, child] })).toThrow(
        expect.objectContaining({ code: "EDAMAGED", object: broken.trim() }),
      );
    }
  });

  it("keeps the records of a history past its table's first size", async () => {
    const { dir, count } = cases.kept(() => {
      const dir = cases.init(...init);
      const count = 300; // the first table holds 256 slots, at most half of them taken
      const stream = Array.from(
        { length: count },
        (_, i) => `commit refs/heads/main\ncommitter a <a@b.c> ${1700000000 + i} +0000\ndata 2\n${i % 10}\n\n`,
      ).join("");
      cases.gitIn(dir, stream, "fast-import", "--quiet");
      cases.git(dir, "repack", "-adq");
      utimesSync(`${objectsOf(dir)}/pack`, 1e9, 1e9);
      return { dir, count };
    });
    const kept = cases.repository(dir);
    const log = (await cases.ask(dir, ["log", "--format=%H", "main"]))!.toString().trimEnd().split("\n");
    expect(log).toHaveLength(count);
    for (let i = 0; i < 3; ++i) {
      expect(await kept.log({ from: "main" })).toEqual(log);
    }
  });

  // As root, a mode does not stop a read; on Windows nothing is kept
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "maps again a pack index that failed to map at the calls before",
    async () => {
      const { dir, index } = cases.kept(() => {
        const dir = commits(...init);
        cases.git(dir, "repack", "-adq");
        utimesSync(`${objectsOf(dir)}/pack`, 1e9, 1e9);
        const [index] = readdirSync(`${objectsOf(dir)}/pack`).filter((name) => name.endsWith(".idx"));
        return { dir, index };
      });
      const path = `${objectsOf(dir)}/pack/${index}`;
      const kept = cases.repository(dir);
      chmodSync(path, 0);
      for (let i = 0; i < 3; ++i) {
        kept.shortIdSync("HEAD"); // its answer while the index cannot be opened is not what this asks
      }
      chmodSync(path, 0o444);
      const short = await cases.ask(dir, ["rev-parse", "--short", "HEAD"]);
      expect(kept.shortIdSync("HEAD")).toEqual(short!.toString().trimEnd());
    },
  );
});

describe("objects borrowed from another repository", () => {
  const octal = (text: string) =>
    [...Buffer.from(text)].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("");
  let home: string;
  let dir: string;
  let ids: string[];

  beforeAll(() => {
    home = `${cases.dir}/lent`;
    dir = `${home}/own`;
    ids = ["one", "two"].map((from) => {
      mkdirSync(`${home}/${from}`, { recursive: true });
      cases.git(`${home}/${from}`, "init", "-q");
      return cases.blob(`${home}/${from}`, `${from}\n`);
    });
    cpSync(commits(), dir, { recursive: true, preserveTimestamps: true });
  });

  it.each([
    ["quoted", (one: string) => `"${one}"`],
    ["quoted in octal bytes", (one: string) => `"${octal(one)}"`],
    ["quoted, and a second one", (one: string, two: string, end: string) => `"${one}"${end}"${two}"${end}`],
    ["quoted, and a second one after another byte than the separator", (one: string, two: string) => `"${one}"x${two}`],
    ["quoted, then one whose first byte is taken for the separator", (one: string, two: string) => `"${one}"${two}`],
    ["with an end missing to its quotes", (one: string, two: string, end: string) => `"${one}${end}${two}`],
    ["with an escape git has not", (one: string, two: string, end: string) => `"${one}\\q"${end}${two}`],
    ["commented out", (one: string, two: string, end: string) => `#${one}${end}${two}`],
    ["relative", (_one: string, _two: string, _end: string, up: string) => `${up}one/.git/objects`],
    ["relative and quoted", (_one: string, _two: string, _end: string, up: string) => `"${up}one/.git/objects"`],
  ])("are read where the name is %s", async (_name, name) => {
    rmSync(`${dir}/.git/objects/info/alternates`, { force: true }); // the row before's
    const [one, two] = [`${home}/one/.git/objects`, `${home}/two/.git/objects`];
    const separator = process.platform === "win32" ? ";" : ":";
    for (const root of [dir, `${dir}/s`]) {
      const env = { ...cases.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: name(one, two, separator, "../") };
      expect(await expectObjects(root, ids, env)).toContainEqual(expect.any(String));
    }
    cases.puts(dir, { ".git/objects/info/alternates": name(one, two, "\n", "../../../") });
    expect(await expectObjects(dir, ids)).toContainEqual(expect.any(String));
  });
});

describe("stores that borrow from each other", () => {
  const separator = process.platform === "win32" ? ";" : ":";

  /** `count` stores of an object each, each borrowing from the next and the last from `last`. */
  function chain(count: number, last?: number) {
    const dir = commits();
    const stores = Array.from({ length: count }, (_, i) => `${dir}/store${i + 1}`);
    const ids = stores.map((store, i) => {
      const next = i + 1 === count ? last : i + 2;
      mkdirSync(`${store}/info`, { recursive: true });
      if (next !== undefined) {
        writeFileSync(`${store}/info/alternates`, `../store${next}\n`);
      }
      return loose(store, Buffer.from(`${i + 1}\n`));
    });
    return { dir, stores, ids };
  }

  // By number, the stores each place names; git goes six deep, the environment's first
  it.each<readonly [name: string, file: number[], environment: number[], last: number | undefined, found: number]>([
    ["a chain the file starts", [1], [], undefined, 6],
    ["a chain the environment starts", [], [1], undefined, 6],
    ["a cycle", [1], [], 4, 6],
    ["a chain the environment enters further on than the file", [1], [5], undefined, 9],
    ["a chain the file enters further on than the environment", [5], [1], undefined, 6],
  ])("are read as deep as git reads them: %s", async (_name, inFile, inEnvironment, last, found) => {
    const { dir, stores, ids } = chain(9, last);
    const named = (numbers: number[]) => numbers.map((number) => stores[number - 1]!);
    cases.puts(dir, { ".git/objects/info/alternates": named(inFile).join("\n") });
    const env = { ...cases.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: named(inEnvironment).join(separator) };
    const texts = ids.map((_, i) => (i < found ? `${i + 1}\n` : null));
    expect(await expectObjects(dir, ids, env)).toEqual(texts);
  });

  it("are those before the file's first NUL", async () => {
    const { dir, ids } = cases.kept(() => {
      const { dir, stores, ids } = chain(2);
      writeFileSync(`${stores[0]!}/info/alternates`, "");
      cases.puts(dir, { ".git/objects/info/alternates": `${stores[0]!}\0\n${stores[1]!}\n` });
      return { dir, ids };
    });
    expect(await expectObjects(dir, ids)).toEqual(["1\n", null]);
  });
});

describe("an object in a file of its own", () => {
  it("is read whatever its size", async () => {
    const dir = cases.repo({ a: "a\n" });
    const sizes = [
      0, 1, 1000, 1015, 1016, 1017, 4000, 16_300, 16_400, 65_520, 65_530, 65_540, 70_000, 300_000, 3_000_000,
    ];
    const datas = sizes.flatMap((size) => [randomBytes(size), Buffer.alloc(size, "line\n")]);
    const ids = datas.map((data) => loose(objectsOf(dir), data));
    expect(cases.gitIn(dir, `${ids.join("\n")}\n`, "cat-file", "--batch-check")).toBe(
      ids.map((id, i) => `${id} blob ${datas[i]!.length}`).join("\n"),
    );
    const read = cases.repository(dir).readSync(ids);
    expect(read?.map((object) => object && blobId(object.data))).toEqual(ids);
  });

  it("is read without a zero before its size", async () => {
    const { dir, id } = cases.kept(() => {
      const dir = cases.repo({ a: "a\n" });
      const id = loose(objectsOf(dir), Buffer.from("0123456789"), "blob 10\0");
      return { dir, id };
    });
    expect((await cases.ask(dir, ["cat-file", "blob", id]))?.toString()).toBe("0123456789");
    expect(
      cases
        .repository(dir)
        .readSync([id])
        ?.map((object) => object?.data.toString()),
    ).toEqual(["0123456789"]);
  });

  it.each([
    ["with a zero before it", "blob 010\0"],
    ["and no digit", "blob \0"],
  ])("throws GitRepositoryDamagedError where its header has a size %s", async (_name, header) => {
    const { dir, id } = cases.kept(() => {
      const dir = cases.repo({ a: "a\n" });
      const id = loose(objectsOf(dir), Buffer.from("0123456789"), header);
      return { dir, id };
    });
    expect(await cases.ask(dir, ["cat-file", "blob", id])).toBeNull(); // git refuses it too
    const repository = cases.repository(dir);
    expect(() => repository.readSync([id])).toThrow(damagedAt(looseFile(dir, id), id));
    await expect(repository.read([id])).rejects.toEqual(damagedAt(looseFile(dir, id), id));
  });

  it.each([true, false])(
    "that does not inflate is read from a pack holding it, packed first: %s",
    async (packedFirst) => {
      const { dir, id, packed } = cases.kept(() => {
        const dir = cases.repo({ a: "a\n", p: "p\n" });
        cases.git(dir, "repack", "-a", "-q"); // the loose files kept
        const [id, packed] = ["HEAD:a", "HEAD:p"].map((name) => cases.git(dir, "rev-parse", name));
        rmSync(`${objectsOf(dir)}/${packed!.slice(0, 2)}/${packed!.slice(2)}`); // read first, it lists the packs
        const path = `${objectsOf(dir)}/${id!.slice(0, 2)}/${id!.slice(2)}`;
        rmSync(path);
        writeFileSync(path, "no zlib stream");
        return { dir, id, packed };
      });
      const names = packedFirst ? [packed!, id!] : [id!];
      const says = await Promise.all(
        names.map(async (name) => (await cases.ask(dir, ["cat-file", "blob", name]))?.toString()),
      );
      expect(says).toEqual(packedFirst ? ["p\n", "a\n"] : ["a\n"]);
      expect(
        cases
          .repository(dir)
          .readSync(names)
          ?.map((object) => object?.data.toString()),
      ).toEqual(says);
    },
  );
});

it.each([
  ["commit", "HEAD", false],
  ["tree", "HEAD^{tree}", false],
  ["tag", "v1", false],
  ["blob", "HEAD:a", true],
])("bytes after the end of a %s's file are refused as git refuses them", async (type, name, told) => {
  const { dir, id, path } = cases.kept(() => {
    const dir = cases.repo({ a: "a\n" });
    cases.git(dir, "tag", "-a", "-m", "one", "v1");
    const id = cases.git(dir, "rev-parse", name);
    const path = looseFile(dir, id);
    const bytes = readFileSync(path);
    rmSync(path); // git made it read-only
    writeFileSync(path, Buffer.concat([bytes, Buffer.from("xyz")]));
    return { dir, id, path };
  });
  const said = await cases.ask(dir, ["cat-file", type, id]);
  expect(said !== null).toBe(told);
  const repository = cases.repository(dir);
  if (told) {
    // a blob a stream alone reads, as git's cat-file does
    expect(repository.readSync([id])).toEqual([{ id, type, data: said }]);
    await expectObjects(dir, []);
  } else {
    // the file of a commit, a tree or a tag is read whole, and one with bytes after its stream is damaged
    expect(() => repository.readSync([id])).toThrow(damagedAt(path, id));
    await expect(repository.read([id])).rejects.toEqual(damagedAt(path, id));
    if (type === "tag") {
      await expectObjects(dir, []); // HEAD does not go through the tag
    } else {
      expect(() => repository.treeSync("HEAD")).toThrow(GitRepositoryDamagedError); // it reads each
    }
  }
});

it.each([
  ["numstat", { format: "numstat" }],
  ["hunks", { format: "hunks" }],
  ["renames", { renames: true }],
] as const)(
  "a loose blob with bytes after its stream is read by cat-file alone: %s throws GitRepositoryDamagedError where git fails",
  async (_, asked) => {
    const dir = cases.keptRepo({ a: "a\n", c: lines(0, 20) }, (dir) => {
      writeFileSync(`${dir}/a`, "a\nb\n");
      rmSync(`${dir}/c`);
      writeFileSync(`${dir}/d`, lines(0, 21));
      cases.commit(dir);
      for (const name of ["HEAD:a", "HEAD:d"]) {
        const id = cases.git(dir, "rev-parse", name);
        const path = `${objectsOf(dir)}/${id.slice(0, 2)}/${id.slice(2)}`;
        const bytes = readFileSync(path);
        rmSync(path);
        writeFileSync(path, Buffer.concat([bytes, Buffer.from("xyz")]));
      }
    });
    expect(cases.repository(dir).readSync(["HEAD:a"])?.[0]?.data.toString()).toBe("a\nb\n");
    const form = { from: "HEAD~1", to: "HEAD", ...asked };
    expect(await cases.diff(dir, form)).toBeNull(); // git fails to read the blobs whole
    const error = damage(() => cases.repository(dir).diffSync(form));
    expect(error.object).toMatch(/^[0-9a-f]+$/);
    expect(error.path).toBe(looseFile(dir, error.object!));
    await expect(cases.repository(dir).diff(form)).rejects.toBeInstanceOf(GitRepositoryDamagedError);
    expect(await cases.expectDiff(dir, { from: "HEAD~1", to: "HEAD", format: "name-status" })).toBe(
      "M\0a\0D\0c\0A\0d\0",
    );
  },
);

describe("a pack whose entry says more than it holds", () => {
  const GIB = 2 ** 30;
  const BASE = Buffer.from("0123456789");

  /** An entry's start, and `data` deflated. */
  function entry(type: number, size: number, start: Buffer, data: Buffer): Buffer {
    const head = [(type << 4) | (size % 16)];
    for (let left = Math.floor(size / 16); left > 0; left = Math.floor(left / 128)) {
      head[head.length - 1]! |= 0x80;
      head.push(left % 128);
    }
    return Buffer.concat([Buffer.from(head), start, deflateSync(data)]);
  }

  const number = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
  };
  const sha1 = (data: Buffer) => createHash("sha1").update(data).digest();

  /** Puts a pack of `entries` and its index of version 2 into `store`. */
  function pack(store: string, entries: readonly (readonly [id: string, bytes: Buffer])[]): void {
    let offset = 12;
    const rows = entries.map(([id, bytes]) => {
      const row = { id: Buffer.from(id, "hex"), crc: crc32(bytes), offset };
      offset += bytes.length;
      return row;
    });
    rows.sort((left, right) => left.id.compare(right.id));
    const body = Buffer.concat([Buffer.from("PACK"), number(2), number(rows.length), ...entries.map((one) => one[1])]);
    const fanout = Array.from({ length: 256 }, (_, byte) => number(rows.filter((row) => row.id[0]! <= byte).length));
    const index = Buffer.concat([
      Buffer.from([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 2]),
      ...fanout,
      ...rows.map((row) => row.id),
      ...rows.map((row) => number(row.crc)),
      ...rows.map((row) => number(row.offset)),
      sha1(body),
    ]);
    mkdirSync(`${store}/pack`, { recursive: true });
    writeFileSync(`${store}/pack/pack-${"1".repeat(40)}.pack`, Buffer.concat([body, sha1(body)]));
    writeFileSync(`${store}/pack/pack-${"1".repeat(40)}.idx`, Buffer.concat([index, sha1(index)]));
  }

  // The delta: its base's size, the size it makes, then a copy of the base's first 10 bytes
  const COPY = [0x90, 10];

  /** A pack of a base and a delta of `bytes`, the entry of the delta saying `size`; gives the base's and its ids. */
  function deltaPack(dir: string, bytes: number[], size: (delta: Buffer) => number) {
    const delta = Buffer.from(bytes);
    const id = "2".repeat(40);
    const baseId = blobId(BASE);
    pack(objectsOf(dir), [
      [baseId, entry(3, BASE.length, Buffer.alloc(0), BASE)],
      [id, entry(7, size(delta), Buffer.from(baseId, "hex"), delta)],
    ]);
    return { baseId, id, file: `${objectsOf(dir)}/pack/pack-${"1".repeat(40)}.pack` };
  }

  it.each([
    ["nothing", [10, 10, ...COPY], (delta: Buffer) => delta.length, "0123456789"],
    ["nothing, it being of 4 bytes", [0x8a, 0x80, 0, 0], (delta: Buffer) => delta.length, ""],
  ])("is refused where that is, of a delta, %s", async (_name, bytes, size, text) => {
    const dir = cases.repo({ a: "a\n" });
    const { baseId, id } = deltaPack(dir, bytes, size);
    expect(await Promise.all([baseId, id].map((one) => cases.ask(dir, ["cat-file", "blob", one])))).toEqual([
      BASE,
      Buffer.from(text),
    ]);
    const read = cases.repository(dir).readSync([baseId, id]);
    expect(read?.map((object) => object && object.data.toString())).toEqual([BASE.toString(), text]);
  });

  it.each([
    ["its own size", [10, 10, ...COPY], () => 8 * GIB],
    ["the size it makes", [10, 0x80, 0x80, 0x40, ...COPY], (delta: Buffer) => delta.length],
    ["nothing, it being under 4 bytes", [10, 0], (delta: Buffer) => delta.length],
  ])("throws GitRepositoryDamagedError where that is, of a delta, %s", async (_name, bytes, size) => {
    const dir = cases.repo({ a: "a\n" });
    const { baseId, id, file } = deltaPack(dir, bytes, size);
    expect(await Promise.all([baseId, id].map((one) => cases.ask(dir, ["cat-file", "blob", one])))).toEqual([
      BASE,
      null, // git refuses it too
    ]);
    const repository = cases.repository(dir);
    expect(repository.readSync([baseId])?.map((object) => object?.data.toString())).toEqual([BASE.toString()]);
    expect(() => repository.readSync([baseId, id])).toThrow(damagedAt(file, id));
    await expect(repository.read([baseId, id])).rejects.toEqual(damagedAt(file, id));
  });

  it("throws GitRepositoryDamagedError where that is the size of a whole object", async () => {
    const { dir, id } = cases.kept(() => {
      const dir = cases.repo({ a: "a\n" });
      const id = blobId(BASE);
      pack(objectsOf(dir), [[id, entry(3, 8 * GIB, Buffer.alloc(0), BASE)]]);
      return { dir, id };
    });
    // Not as a stream, which git prints what there is of
    expect(await cases.ask(dir, ["-c", "core.bigFileThreshold=9g", "cat-file", "blob", id])).toBeNull();
    const file = `${objectsOf(dir)}/pack/pack-${"1".repeat(40)}.pack`;
    expect(() => cases.repository(dir).readSync([id])).toThrow(damagedAt(file, id));
  });
});

it("gives many objects in memory of a bounded size", async () => {
  const MIB = 2 ** 20;
  const { dir, smallId, largeId } = cases.kept(() => {
    const dir = cases.repo({ a: "a\n" });
    const [small, large] = [randomBytes(3 * MIB), randomBytes(5 * MIB)];
    const [smallId, largeId] = [loose(objectsOf(dir), small), loose(objectsOf(dir), large)];
    return { dir, smallId, largeId };
  });
  const names = Array.from({ length: 50 }, (_, i) => (i % 10 === 5 ? largeId : i % 10 === 7 ? "none" : smallId));
  const read = await cases.repository(dir).read(names);
  expect(read?.map((object) => object && object.id + blobId(object.data))).toEqual(
    names.map((name) => (name === "none" ? null : name + name)),
  );
  for (const object of read ?? []) {
    expect(object?.data.buffer.byteLength ?? 0).toBeLessThanOrEqual(64 * MIB);
  }
});

it("holds no memory of the objects read one after the other on the JS thread", () => {
  const MIB = 2 ** 20;
  const { dir, ids } = cases.kept(() => {
    const dir = cases.repo({ a: "a\n" });
    const ids = [loose(objectsOf(dir), randomBytes(5 * MIB)), loose(objectsOf(dir), randomBytes(3 * MIB))];
    return { dir, ids };
  });
  const names = [ids[0]!, ...Array<string>(10).fill(ids[1]!)];
  const repository = cases.repository(dir);
  const before = process.memoryUsage.rss();
  for (let i = 0; i < 60; ++i) {
    expect(repository.readSync(names)?.length).toBe(names.length); // 35 MiB, 2 GiB in all
  }
  expect(process.memoryUsage.rss() - before).toBeLessThan(1024 * MIB);
});

describe("GIT_OBJECT_DIRECTORY, relative", () => {
  const FULL = "full";
  const EMPTY = "empty";
  let template: string | undefined;

  it.each([
    ["the top", "dir", "dir", {}],
    ["a folder below the top", "dir/s", "dir", {}],
    ["a folder that is the top by itself, as GIT_DIR names the repository", "out", "out", { GIT_DIR: "dir/.git" }],
    ["below the top GIT_WORK_TREE names", "dir/s", "dir", { GIT_DIR: "dir/.git", GIT_WORK_TREE: "dir" }],
    ["outside the work tree", "out", "dir", { GIT_DIR: "dir/.git", GIT_WORK_TREE: "dir" }],
    ["the git directory", "dir/.git", "dir", {}],
  ])(
    "is looked for in the folder git starts in, and read from the one it goes to: %s",
    async (_name, start, top, set) => {
      template ??= commits();
      const home = `${cases.dir}/named${cases.init().split("/").pop()}`;
      mkdirSync(`${home}/out`, { recursive: true });
      cpSync(template, `${home}/dir`, { recursive: true, preserveTimestamps: true });
      const env = {
        ...cases.env,
        ...Object.fromEntries(Object.entries(set).map(([key, value]) => [key, `${home}/${value}`])),
        GIT_OBJECT_DIRECTORY: "store",
      };
      const place = (at: string, kind: string | undefined) => {
        rmSync(`${home}/${at}/store`, { recursive: true, force: true });
        if (kind === EMPTY) {
          mkdirSync(`${home}/${at}/store`);
        } else if (kind === FULL) {
          cpSync(objectsOf(template!), `${home}/${at}/store`, { recursive: true });
        }
      };
      const read: string[] = [];
      for (const here of [undefined, EMPTY, FULL]) {
        for (const there of start === top ? [here] : [undefined, EMPTY, FULL]) {
          place(top, there);
          place(start, here);
          const [text] = await expectObjects(`${home}/${start}`, ["HEAD:s/b"], env);
          expect(existsSync(`${home}/${start}/store`)).toBe(here !== undefined);
          if (text !== null) {
            read.push(`${here}, ${there}`);
          }
        }
      }
      expect(read).not.toEqual([]);
    },
  );
});

describe("core.abbrev", () => {
  it.each(["0x8", "010", "1k", " 9", "9 ", "-1", "auto"])("of %j gives the digits git reads in it", async (value) => {
    const dir = cases.keptRepo({ a: "a\n" }, (dir) => cases.git(dir, "config", "core.abbrev", value));
    const said = await cases.ask(dir, ["rev-parse", "--short", "HEAD"]);
    expect(cases.repository(dir).shortIdSync("HEAD")).toEqual(said?.toString().trimEnd() ?? null);
  });
});

describe("GIT_BASENAME_FACTOR", () => {
  // old/f's likeness to new/f is 60%, to other 90%
  let dir: string;
  let from: string;
  let to: string;

  // HEAD is at `from` and the index holds `to`: a rename of what is staged too
  beforeAll(() => {
    dir = cases.repo({ "old/f": lines(100, 200) });
    from = cases.git(dir, "rev-parse", "HEAD");
    rmSync(`${dir}/old`, { recursive: true });
    cases.puts(dir, { "new/f": lines(100, 160) + lines(500, 540), other: lines(100, 190) + lines(600, 610) });
    to = cases.commit(dir);
    cases.git(dir, "reset", "-q", "--soft", from);
  });

  it.each([
    [undefined, "other"],
    ["50", "other"],
    ["", "new/f"],
    ["0", "new/f"],
    ["x", "new/f"],
    [" +10%", "new/f"],
    ["30", "other"],
    ["100", "other"],
    ["0x32", "new/f"],
  ])("of %j pairs a file by its name where git does", async (factor, name) => {
    const env = { ...cases.env, ...(factor === undefined ? {} : { GIT_BASENAME_FACTOR: factor }) };
    const list = await cases.expectDiff(dir, { from, to, renames: true }, { env });
    expect(list).toContain(`old/f\0${name}\0`);
    expect(await cases.expectChanges(dir, undefined, { env, renames: true })).toContain(`R  ${name}`);
  });

  it.each(["-1", "101", "99999999999999999999"])("of %s, which git aborts on, leaves a rename untold", (factor) => {
    const repository = cases.repository(dir, { ...cases.env, GIT_BASENAME_FACTOR: factor });
    expect(repository.diffSync({ from, to, renames: true })).toBeNull();
    expect(repository.diffSync({ from, to })).not.toBeNull();
  });
});
