import { createHash } from "node:crypto";
import { readdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { gitRepositoryEnv } from "../../packages/fast-fs-hash/src/git/git-env";
import { diffArgs, GitCases } from "./_git-cases";
import { hashGit } from "./_run-git";

// Each git size limit set small, in this file's own process (pool: forks). Where both ways answer alike (copied or
// handed over, kept or asked again, read whole or in pieces) one row past it; else rows at it and one byte past.

const cases = new GitCases("git-cases-limits", { loose: true });
const SHIPPED = binding.gitLimitsForTests();
const KiB = 1024;
const MiB = KiB * KiB;
const isWindows = process.platform === "win32";

afterAll(() => {
  binding.gitLimitsForTests(SHIPPED);
  cases.clean();
});

// By git-limits.h's GitLimit
const COPY = 0;
const FILTER_KEPT = 1;
const READ = 2;
const TEXT_STRING = 3;
const DIFF_HELD = 4;
const LINES = 5;
const START = 6;
const THREAD_OBJECT = 7;
const DIFF_ROOM = 8;

/** The limit `which` at `size` in the rows of the describe it is called in. */
function limited(which: number, size: number): void {
  const at = (value: number) => {
    const limits: (number | undefined)[] = [];
    limits[which] = value;
    binding.gitLimitsForTests(limits);
  };
  beforeAll(() => at(size));
  afterAll(() => at(SHIPPED[which]!));
}

/** What {@link hashGit} gives of the same bytes; null for none. */
const digest = (bytes: Buffer | string | null) =>
  bytes === null ? null : { hash: createHash("sha256").update(bytes).digest("hex"), bytes: Buffer.byteLength(bytes) };

it("ships the limits git-limits.h names", () => {
  expect(SHIPPED).toEqual([
    64 * MiB,
    64 * MiB,
    512 * MiB,
    2 ** 28 - 16,
    32 * MiB,
    1023 * MiB,
    16 * MiB,
    4 * MiB,
    128 * MiB,
    64 * MiB,
  ]);
});

describe("an answer past the bytes copied into a Buffer", () => {
  const LIMIT = 64 * KiB;
  limited(COPY, LIMIT);
  let dir = "";
  beforeAll(() => {
    dir = cases.init();
  });

  // copied or handed over to the Buffer, the bytes are the same: past the limit, the handed-over one
  it("of diff() a KiB past it is git's", async () => {
    const off = KiB;
    const empty = cases.gitIn(dir, "", "mktree");
    const id = cases.blob(dir, "x\n");
    const named = (length: number) => cases.gitIn(dir, `100644 blob ${id}\t${"n".repeat(length)}\n`, "mktree");
    const short = await hashGit(dir, diffArgs({ from: empty, to: named(1), format: "raw" }), cases.env);
    const options = { from: empty, to: named(1 + LIMIT + off - short.bytes), format: "raw" } as const;
    const listed = await hashGit(dir, diffArgs(options), cases.env);
    expect(listed.bytes).toBe(LIMIT + off);
    expect(digest(await cases.repository(dir).diff(options))).toEqual(listed);
  });

  it("of read() of an object a KiB past it holds the object", async () => {
    const text = Buffer.alloc(LIMIT + KiB, "a line\n");
    const id = cases.blob(dir, text);
    const read = await cases.repository(dir).read([id, id]);
    expect(read?.map((object) => object && [object.id, object.type, Buffer.compare(object.data, text)])).toEqual([
      [id, "blob", 0],
      [id, "blob", 0],
    ]);
  });
});

describe.skipIf(isWindows)("a file whose filter's text is past the texts kept", () => {
  const LIMIT = 16 * KiB;
  limited(FILTER_KEPT, LIMIT);

  // changes() hashes the file, then reads it again to pair it: its text kept, or past the limit the filter asked again,
  // with the same answer
  it("is paired by a rename as git a KiB past it", async () => {
    const text = Buffer.alloc(LIMIT + KiB, "a line\n");
    const dir = cases.keptRepo({ ".gitattributes": "* filter=cat\n", old: text }, (dir) => {
      cases.git(dir, "config", "filter.cat.clean", "cat");
      unlinkSync(`${dir}/old`);
      writeFileSync(`${dir}/big`, "");
      cases.git(dir, "add", "--intent-to-add", "big");
      writeFileSync(`${dir}/big`, Buffer.concat([text, Buffer.from("more\n")]));
    });
    expect(await cases.expectChanges(dir, undefined, { renames: true })).toEqual([" R big", "old"]);
  });
});

describe("a small file of git's own past the most read at once", () => {
  const LIMIT = 41 * 400; // lines of an id
  limited(READ, LIMIT);
  let dir = "";
  let id = "";
  beforeAll(() => {
    dir = cases.repo({ a: "1\n" });
    id = cases.git(dir, "rev-parse", "HEAD");
  });

  it("is read where it is that long, and left to git past it", () => {
    writeFileSync(`${dir}/.git/shallow`, `${id}\n`.repeat(400));
    expect(cases.git(dir, "log", "--format=%H")).toBe(id);
    expect(cases.repository(dir).logSync()).toEqual([id]);
    writeFileSync(`${dir}/.git/shallow`, `${id}\n`.repeat(401));
    expect(cases.repository(dir).logSync()).toBeNull();
    rmSync(`${dir}/.git/shallow`);
  });

  // sorted, so that past the limit it is looked up in pieces (an unsorted one is sorted whole whatever its size); read
  // whole, it gives the same answers
  it("of packed-refs, sorted, a KiB past it, finds each ref as git", async () => {
    const off = KiB;
    const lines = ["# pack-refs with: peeled fully-peeled sorted \n", `${id} refs/heads/a\n`];
    let size = lines[0]!.length + lines[1]!.length;
    for (let i = 1000; size < LIMIT + off; ++i) {
      const line = `${id} refs/heads/z${i}\n`;
      const left = LIMIT + off - size;
      lines.push(left < 2 * line.length ? `${id} refs/heads/z${i}${"y".repeat(left - line.length)}\n` : line);
      size += lines.at(-1)!.length;
    }
    const text = lines.join("");
    expect(text.length).toBe(LIMIT + off);
    writeFileSync(`${dir}/.git/packed-refs`, text);
    await cases.expectRefs(dir, ["refs/heads/a", "refs/heads/b", "refs/heads/z1100", "refs/heads/main"]);
  });
});

describe("a text answer past the longest string", () => {
  const LIMIT = 16 * KiB;
  limited(TEXT_STRING, LIMIT);
  let dir = "";
  let id = "";
  beforeAll(() => {
    dir = cases.repo({ a: "1\n" });
    id = cases.git(dir, "rev-parse", "HEAD");
  });

  // 400 refs of some 60 bytes each: a Buffer, read as the string would be
  const names = Array.from({ length: 400 }, (_, i) => `refs/tags/t${String(i).padStart(4, "0")}`);

  it("lists refs past it as git", async () => {
    writeFileSync(`${dir}/.git/packed-refs`, names.map((name) => `${id} ${name}\n`).join(""));
    const listed = await cases.expectRefs(dir, [names[0]!]);
    expect(listed.map((ref) => ref.name)).toEqual(["refs/heads/main", ...names]);
  });

  it("is a string as long as the limit, and a Buffer of the same bytes one byte past it", () => {
    writeFileSync(`${dir}/.git/packed-refs`, names.map((name) => `${id} ${name}\n`).join(""));
    const native = binding.gitRepositoryCreate(dir, gitRepositoryEnv(cases.env), true, false);
    const at = (limit: number) => {
      const limits: (number | undefined)[] = [];
      limits[TEXT_STRING] = limit;
      binding.gitLimitsForTests(limits);
      return binding.gitRefListSync(native, "refs/");
    };
    try {
      const text = at(SHIPPED[TEXT_STRING]!);
      if (typeof text !== "string") {
        throw new Error(`expected a string, got ${String(text)}`);
      }
      const size = Buffer.byteLength(text);
      expect(at(size)).toBe(text);
      const past = at(size - 1);
      expect(Buffer.isBuffer(past) && past.toString()).toBe(text);
    } finally {
      at(LIMIT);
    }
  });

  it("lists a work tree locked for a reason of its length as git, and none past it", async () => {
    cases.git(dir, "worktree", "add", "-q", `${dir}-linked`);
    const locked = `${dir}/.git/worktrees/${dir.slice(dir.lastIndexOf("/") + 1)}-linked/locked`;
    writeFileSync(locked, "r".repeat(LIMIT));
    expect((await cases.expectWorktrees(dir))[1]?.locked).toBe("r".repeat(LIMIT));
    writeFileSync(locked, "r".repeat(LIMIT + 1));
    expect(cases.repository(dir).worktreesSync()).toBeNull();
  });
});

describe("a diff whose objects pass the bytes kept from weighing them", () => {
  const LIMIT = 16 * KiB;
  limited(DIFF_HELD, LIMIT);

  const names = ["f0", "f1", "f2", "f3"];
  const texts = (word: string) => Object.fromEntries(names.map((name) => [name, `${word}${name}\n`.repeat(KiB)]));
  const commits: string[] = [];
  let dir = "";
  beforeAll(() => {
    dir = cases.repo(texts("one"));
    commits.push(cases.git(dir, "rev-parse", "HEAD"));
    cases.puts(dir, texts("two"));
    commits.push(cases.commit(dir));
  });

  // each side of each file 6 KiB, 48 KiB in all: past the limit bytes are dropped and read again when counted, with the
  // same answer as kept
  it("counts the lines of files past it as git", async () => {
    const options = { from: commits[0]!, to: commits[1]!, format: "numstat" } as const;
    expect(await cases.expectDiff(dir, options)).toBe(names.map((name) => `1024\t1024\t${name}\0`).join(""));
  });

  // a loose object past the first bytes inflated has its size read alone: those dropped are read whole again
  it("counts the lines of a file past what weighing reads of it as git", async () => {
    const big = (word: string) => ({ big: `${word}\n`.repeat(20 * KiB) }); // 80 KiB, 100 KiB
    cases.puts(dir, big("one"));
    const from = cases.commit(dir);
    cases.puts(dir, big("three"));
    const options = { from, to: cases.commit(dir), format: "numstat" } as const;
    expect(await cases.expectDiff(dir, options)).toBe(`20480\t20480\tbig\0`);
  });
});

describe("a text past the largest whose lines are compared", () => {
  const LIMIT = 16 * KiB;
  limited(LINES, LIMIT);

  it("is compared up to it, and not past it", () => {
    const lines = (size: number, line: string) => new Uint8Array(Buffer.alloc(size, line));
    const counted = binding.gitLines(lines(LIMIT, "a\n"), lines(LIMIT, "b\n"), false);
    expect(counted && [counted.removed, counted.added]).toEqual([LIMIT / 2, LIMIT / 2]);
    expect(binding.gitLines(lines(LIMIT + 2, "a\n"), lines(LIMIT, "b\n"), false)).toBeNull();
    expect(binding.gitLines(lines(LIMIT, "a\n"), lines(LIMIT + 2, "b\n"), false)).toBeNull();
  });
});

describe("a blob past the size whose start is read alone", () => {
  const LIMIT = 4 * KiB;
  limited(START, LIMIT);
  // Past the limit, and past the 64 KiB a file's start is held against: a difference after them is told by the hash
  const SIZE = 160 * KiB;
  // Past the limit, within the rooms its start is read in (64 KiB, and 8000 bytes to judge it binary, and the 65 KiB of
  // a block deflate stores): read whole
  const SMALL = 40 * KiB;
  /** `size` bytes of lines, the last one cut short, `put` written at `at`. */
  const text = (at = -1, put = "b", size = SIZE) => {
    const bytes = Buffer.alloc(size, "a line\n");
    if (at >= 0) {
      bytes.write(put, at);
    }
    return bytes;
  };
  const NUL = "\0";
  /** SIZE bytes binary to git, nothing alike the lines of text(): no pack holds one as a delta of the other. */
  const binary = (at = -1) => {
    const bytes = Buffer.alloc(SIZE, "0123456789\0");
    if (at >= 0) {
      bytes.write("b", at);
    }
    return bytes;
  };
  /** SIZE bytes no deflate shrinks: kept in blocks stored as they are, up to 65535 bytes each. */
  const noise = () => {
    const bytes = Buffer.alloc(SIZE);
    let x = 2463534242;
    for (let i = 0; i < SIZE; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      bytes[i] = x & 255;
    }
    return bytes;
  };
  /** `bytes` with the byte at `at` changed. */
  const changed = (bytes: Buffer, at: number) => {
    const copy = Buffer.from(bytes);
    copy[at] = copy[at]! ^ 1;
    return copy;
  };

  // git diff holds the work file against the old blob and stops at the first byte that differs; git status hashes it:
  // the same answer, from the blob's start where that differs, from the hash where it does not
  for (const packed of [false, true]) {
    it(`tells a file changed in its start, past it or not at all as git, ${packed ? "packed" : "loose"}`, async () => {
      const dir = cases.repo({ start: text(), late: text(), same: text(), sized: text(), bin: binary() });
      if (packed) {
        cases.git(dir, "repack", "-a", "-d", "-q");
      }
      cases.puts(dir, {
        start: text(0),
        late: text(SIZE - 3),
        same: text(),
        sized: Buffer.concat([text(), Buffer.from("x")]),
        bin: binary(SIZE - 3),
      });
      await cases.expectStates(dir, {
        start: "modified",
        late: "modified",
        same: "clean",
        sized: "modified",
        bin: "modified",
      });
      const names = "M\0bin\0M\0late\0M\0sized\0M\0start\0";
      expect(await cases.expectDiff(dir, { format: "name-status" })).toBe(names);
      expect(await cases.expectDiff(dir, { format: "numstat" })).toBe(
        `-\t-\tbin\x001\t1\tlate\x001\t1\tsized\x001\t1\tstart\0`,
      );
      await cases.expectDiff(dir, { format: "hunks" });
    });

    // Deflated at level 0, a blob is blocks stored as they are, up to 65535 bytes each, which inflating refuses whole
    // where one does not fit; an incompressible one too at any level. A small one's start is the whole blob
    for (const [kind, made, numstat] of [
      ["an incompressible", noise, "-\t-\tlate\x00-\t-\tstart\0"],
      ["a small", () => text(-1, "", SMALL), "1\t1\tlate\x001\t1\tstart\0"],
    ] as const) {
      it(`tells ${kind} file changed in its start, past it or not at all as git, ${packed ? "packed" : "loose"}`, async () => {
        const bytes = made();
        const dir = cases.init();
        cases.git(dir, "config", "core.compression", "0");
        cases.puts(dir, { start: bytes, late: bytes, same: bytes });
        cases.commit(dir);
        expect(cases.git(dir, "count-objects", "-v")).toContain("in-pack: 0"); // each object a file
        if (packed) {
          cases.git(dir, "repack", "-a", "-d", "-q");
        }
        cases.puts(dir, { start: changed(bytes, 0), late: changed(bytes, bytes.length - 3), same: bytes });
        await cases.expectStates(dir, { start: "modified", late: "modified", same: "clean" });
        expect(await cases.expectDiff(dir, { format: "name-status" })).toBe("M\0late\0M\0start\0");
        expect(await cases.expectDiff(dir, { format: "numstat" })).toBe(numstat);
      });
    }
  }

  // git takes a side for binary by its first 8000 bytes: of one read by its start alone, a NUL there, past it or none
  it("counts a pair of commits whose side is binary by its start, or text, as git", async () => {
    const dir = cases.repo({ text: text(), bin: text(5, NUL), late: text(), tobin: text() });
    const from = cases.commit(dir);
    cases.puts(dir, { text: text(9, "c"), bin: text(9, "c"), late: text(9000, NUL), tobin: text(5, NUL) });
    const to = cases.commit(dir);
    const counted = `-\t-\tbin\x001\t1\tlate\x001\t1\ttext\x00-\t-\ttobin\0`;
    expect(await cases.expectDiff(dir, { from, to, format: "numstat" })).toBe(counted);
    await cases.expectDiff(dir, { from, to, format: "patch" });
    // The older of each a delta of the newer, read whole, no start of it read alone; but bin's, a base kept whole
    cases.git(dir, "repack", "-a", "-d", "-f", "-q");
    const olds = ["text", "bin", "late", "tobin"].map((name) => cases.git(dir, "rev-parse", `${from}:${name}`));
    const bases = cases.gitIn(dir, `${olds.join("\n")}\n`, "cat-file", "--batch-check=%(deltabase)");
    expect(bases.split("\n").map((base) => /^[0-9a-f]+$/.test(base) && !/^0+$/.test(base))).toEqual([
      true,
      false,
      true,
      true,
    ]);
    expect(await cases.expectDiff(dir, { from, to, format: "numstat" })).toBe(counted);
    expect(await cases.expectDiff(dir, { from: to, to: from, format: "numstat" })).toBe(counted);
    // Each file as the older commit has it, its stat moved: a delta's bytes are no start of the blob, which is hashed
    cases.git(dir, "checkout", from, "--", ".");
    const later = new Date(Date.now() + 5000);
    for (const name of ["text", "bin", "late", "tobin"]) {
      utimesSync(`${dir}/${name}`, later, later);
    }
    await cases.expectStates(dir, { text: "clean", bin: "clean", late: "clean", tobin: "clean" });
  });

  // git diff -p of a file become a link takes each side for binary apart: of a text file then a binary link, the
  // text's lines and the link's "Binary files differ"
  it("judges each side of a file become a link by its own start, as git", async () => {
    const dir = cases.init();
    const tree = (mode: string, bytes: Buffer) =>
      cases.gitIn(dir, `${mode} blob ${cases.blob(dir, bytes)}\tx\n`, "mktree");
    const [file, link] = [tree("100644", text()), tree("120000", text(5, NUL))];
    for (const format of ["hunks", "patch"] as const) {
      expect(await cases.expectDiff(dir, { from: file, to: link, format })).not.toBeNull();
      expect(await cases.expectDiff(dir, { from: link, to: file, format })).not.toBeNull();
    }
  });

  // git status hashes a file against the id its index names, as git diff does only where the stat is the index's, in
  // whole seconds, and may be racy; else git diff reads the blob through its replacement
  it("holds a file against its index's id, and reads a side through its replacement, as git", async () => {
    const dir = cases.repo({ same: text(), side: text(1, "s") });
    const from = cases.commit(dir);
    const id = cases.git(dir, "rev-parse", `${from}:same`);
    cases.git(dir, "replace", id, cases.blob(dir, text(0)));
    cases.git(dir, "config", "core.trustctime", "false");
    const mtime = statSync(`${dir}/same`).mtime;
    cases.puts(dir, { same: text() });
    for (const [at, state, diff] of [
      [mtime, "clean", ""],
      [new Date(mtime.getTime() + 5000), "modified", "M\0same\0"],
    ] as const) {
      utimesSync(`${dir}/same`, at, at);
      utimesSync(`${dir}/.git/index`, mtime, mtime);
      await cases.expectStates(dir, { same: state });
      expect(await cases.expectDiff(dir, { format: "name-status" })).toBe(diff);
      expect(cases.git(dir, "--no-optional-locks", "status", "--porcelain")).toBe("");
      expect(cases.repository(dir).changesSync()?.toString()).toBe("");
    }
    cases.puts(dir, { side: text(9, "c") });
    const to = cases.commit(dir);
    cases.git(dir, "replace", cases.git(dir, "rev-parse", `${from}:side`), cases.blob(dir, text(5, NUL)));
    expect(await cases.expectDiff(dir, { from, to, format: "numstat" })).toBe(`-\t-\tside\0`);
    // A binary blob replaced by a text: its own start would call it binary
    cases.puts(dir, { back: text(5, NUL) });
    const before = cases.commit(dir);
    cases.puts(dir, { back: text(9, "c") });
    const after = cases.commit(dir);
    cases.git(dir, "replace", cases.git(dir, "rev-parse", `${before}:back`), cases.blob(dir, text(2, "r")));
    expect(await cases.expectDiff(dir, { from: before, to: after, format: "numstat" })).toBe(`1\t1\tback\0`);
  });
});

describe("a packed text past what a thread counting lines reads by itself", () => {
  const LIMIT = 4 * KiB;
  limited(THREAD_OBJECT, LIMIT);

  // [what of a chain of deltas passes the limit, the bytes of its first, second and third text]
  it.each([
    ["none", [LIMIT, LIMIT, LIMIT]],
    ["the last", [LIMIT, LIMIT, LIMIT + 1]],
    ["the first", [LIMIT + 1, LIMIT, LIMIT]],
    ["the middle one", [LIMIT, 3 * LIMIT, LIMIT]],
  ] as const)("is counted as git, several files at once: %s", async (_which, sizes) => {
    const dir = cases.init();
    const files = Array.from({ length: 12 }, (_, i) => `f${i}`);
    const text = (name: string, version: number, size: number) => {
      const lines = Array.from({ length: 50 }, (_, i) => createHash("sha256").update(`${name}${i}`).digest("hex"));
      lines[version] = "changed";
      return Buffer.alloc(size, `${lines.join("\n")}\n`); // repeated, so its delta is small whatever its size
    };
    const ids = cases.blobs(
      dir,
      files.flatMap((name) => sizes.map((size, version) => text(name, version, size))),
    );
    const folder = `${dir}/.git/objects/pack`;
    const pack = readdirSync(folder).find((name) => name.endsWith(".idx"))!;
    const packed = cases
      .git(dir, "verify-pack", "-v", `${folder}/${pack}`)
      .split("\n")
      .map((line) => line.split(/ +/));
    const depths = ids.map((id) => Number(packed.find((fields) => fields[0] === id)?.[5] ?? 0));
    expect(depths, "each a delta of the one before").toEqual(files.flatMap(() => [0, 1, 2]));
    const tree = (version: number) =>
      cases
        .gitIn(dir, files.map((name, i) => `100644 blob ${ids[i * 3 + version]}\t${name}\n`).join(""), "mktree")
        .trim();
    const trees = [tree(0), tree(1), tree(2)] as const;
    const repository = cases.repository(dir);
    for (const [from, to] of [
      [0, 1],
      [0, 2],
      [2, 1],
    ] as const) {
      for (const format of ["numstat", "hunks"] as const) {
        const options = { from: trees[from], to: trees[to], format };
        const said = await cases.expectDiff(dir, options);
        expect((await repository.diff(options))?.toString("latin1")).toBe(said);
      }
    }
  });
});

describe("a patch past the bytes copied into a Buffer, of objects past those kept from weighing", () => {
  const LIMIT = 64 * KiB;
  limited(COPY, LIMIT);
  limited(DIFF_HELD, KiB);

  it("is git's, its pieces in git's order whichever is made first, awaited too", async () => {
    const lines = (n: number, end: string) => Array.from({ length: n }, (_, i) => `${i} of ${n}\n`).join("") + end;
    const files = (end: string) =>
      Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`f${i}`, lines(1 + ((i * 7919) % 2000), end)]));
    const dir = cases.init();
    const [from, to] = cases.trees(dir, [files("old\n"), files("new")]);
    const options = { from: from!, to: to!, format: "patch", context: Infinity } as const;
    const patch = await cases.expectDiff(dir, options);
    expect(patch!.length).toBeGreaterThan(LIMIT);
    expect((await cases.repository(dir).diff(options))?.toString("latin1")).toBe(patch);
  });

  it("is git's of files of more than a MiB, added, deleted and edited", async () => {
    const lines = "a line of a file that is long\n".repeat(40_000);
    const files: Record<string, string>[] = [
      { deleted: lines, edited: lines + "old\n" },
      { added: lines, edited: lines + "new\n" },
    ];
    const dir = cases.init();
    const [from, to] = cases.trees(dir, files);
    const patch = await cases.expectDiff(dir, { from: from!, to: to!, format: "patch", context: Infinity });
    expect(patch!.length).toBeGreaterThan(3 * MiB);
  });
});

describe("changes past the room of those whose lines are counted at once", () => {
  const ROOM = 64 * KiB;
  limited(DIFF_ROOM, ROOM);

  it("are git's, each counted once: larger than the room, waiting for some, and small", async () => {
    const side = (end: string) => {
      const sizes = [3 * ROOM, 2 * ROOM, ...Array<number>(9).fill(ROOM / 3), ...Array<number>(60).fill(ROOM / 64)];
      return Object.fromEntries(
        sizes.map((size, i) => ["f" + i, "same\n".repeat(9) + `${i} ${end}\n`.repeat(size / 8)]),
      );
    };
    const dir = cases.init();
    const [from, to] = cases.trees(dir, [side("old"), side("new")]);
    const forms = (["patch", "numstat", "hunks"] as const).map((format) => ({ format }));
    const options = { from: from!, to: to! };
    const says = await cases.expectForms(dir, options, forms);
    const awaited = await Promise.all(forms.map((form) => cases.repository(dir).diff({ ...options, ...form })));
    expect(awaited.map((text) => text?.toString("latin1"))).toEqual(says);
    // f0 is left to git, which ends the wait of the others
    cases.puts(dir, { ".git/info/attributes": "f0 diff=tex\n" });
    expect(cases.repository(dir).diffSync({ ...options, format: "patch" })).toBeNull();
  });
});
