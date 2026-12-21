import { createHash } from "node:crypto";
import { rmSync, unlinkSync, writeFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { binding } from "../../packages/fast-fs-hash/src/core/init-native";
import { diffArgs, GitCases } from "./_git-cases";
import { hashGit } from "./_run-git";

// Each size limit of the git reader set small, so that a row a KiB on each side reaches the way past it at no cost.
// The limits are the process's: vitest runs this file in a process of its own (pool: forks).

const cases = new GitCases("git-cases-limits");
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
  expect(SHIPPED).toEqual([64 * MiB, 64 * MiB, 512 * MiB, 2 ** 28 - 16, 32 * MiB, 1023 * MiB]);
});

describe("an answer past the bytes copied into a Buffer", () => {
  const LIMIT = 64 * KiB;
  limited(COPY, LIMIT);
  let dir = "";
  beforeAll(() => {
    dir = cases.init();
  });

  it.each([-KiB, KiB])("of diff() %d bytes off it is git's", async (off) => {
    const empty = cases.gitIn(dir, "", "mktree");
    const id = cases.blob(dir, "x\n");
    const named = (length: number) => cases.gitIn(dir, `100644 blob ${id}\t${"n".repeat(length)}\n`, "mktree");
    const short = await hashGit(dir, diffArgs({ from: empty, to: named(1), format: "raw" }), cases.env);
    const options = { from: empty, to: named(1 + LIMIT + off - short.bytes), format: "raw" } as const;
    const listed = await hashGit(dir, diffArgs(options), cases.env);
    expect(listed.bytes).toBe(LIMIT + off);
    expect(digest(await cases.repository(dir).diff(options))).toEqual(listed);
  });

  it.each([-KiB, KiB])("of read() of an object %d bytes off it holds the object", async (off) => {
    const text = Buffer.alloc(LIMIT + off, "a line\n");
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

  // changes() hashes the file, then reads it again to pair it: its text kept, or the filter asked again past the limit
  it.each([-KiB, KiB])("is paired by a rename as git %d bytes off it", async (off) => {
    const text = Buffer.alloc(LIMIT + off, "a line\n");
    const dir = cases.repo({ ".gitattributes": "* filter=cat\n", old: text });
    cases.git(dir, "config", "filter.cat.clean", "cat");
    unlinkSync(`${dir}/old`);
    writeFileSync(`${dir}/big`, "");
    cases.git(dir, "add", "--intent-to-add", "big");
    writeFileSync(`${dir}/big`, Buffer.concat([text, Buffer.from("more\n")]));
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

  // sorted, so that past the limit it is looked up in pieces (an unsorted one is sorted whole whatever its size)
  it.each([-KiB, KiB])("of packed-refs, sorted, %d bytes off it, finds each ref as git", async (off) => {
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

  // a ref listed takes some 60 bytes
  it.each([200, 400])("lists %d refs as git", async (count) => {
    const names = Array.from({ length: count }, (_, i) => `refs/tags/t${String(i).padStart(4, "0")}`);
    writeFileSync(`${dir}/.git/packed-refs`, names.map((name) => `${id} ${name}\n`).join(""));
    const listed = await cases.expectRefs(dir, [names[0]!]);
    expect(listed.map((ref) => ref.name)).toEqual(["refs/heads/main", ...names]);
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
  const texts = (word: string, count: number) =>
    Object.fromEntries(names.slice(0, count).map((name) => [name, `${word}${name}\n`.repeat(KiB)]));
  const commits: string[] = [];
  let dir = "";
  beforeAll(() => {
    dir = cases.repo(texts("one", 4));
    commits.push(cases.git(dir, "rev-parse", "HEAD"));
    for (const count of [1, 4]) {
      cases.puts(dir, texts("two", count));
      commits.push(cases.commit(dir));
    }
  });

  // each side of each file 6 KiB: 12 KiB kept for one, 48 KiB for four. The kept side changes no answer (bytes dropped
  // are read again when counted): commit 1's row compares with git, and only commit 2's can fail on the limit
  it.each([1, 2])("counts the lines of the files of commit %d as git", async (commit) => {
    const count = commit === 1 ? 1 : 4;
    const options = { from: commits[0]!, to: commits[commit]!, format: "numstat" } as const;
    expect(await cases.expectDiff(dir, options)).toBe(
      names
        .slice(0, count)
        .map((name) => `1024\t1024\t${name}\0`)
        .join(""),
    );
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
