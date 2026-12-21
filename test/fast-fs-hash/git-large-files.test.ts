import { createHash } from "node:crypto";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { diffArgs, GitCases } from "./_git-cases";
import { hashGit } from "./_run-git";
import { writeSparse, zeroBlob } from "./_sparse-file";

const cases = new GitCases("git-large-files");
const MiB = 2 ** 20;
const INDEX = { index: true } as const;
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

/** Writes `name` below `dir` as `head` then `mib` MiB of NULs, taking no room where the system can. */
const putZeros = (dir: string, name: string, head: string, mib: number) =>
  writeSparse(`${dir}/${name}`, head.length + mib * MiB, head);

/** A tree whose recursive listing doubles at each of 11 levels, two folders over one tree, down to a blob of `text`
 *  under a name of 34,000 bytes: 2^11 files, a list past GIT_COPY_MAX (64 MiB, past it the answer is moved into its
 *  Buffer), from 13 small objects. */
function doubling(dir: string, text: string): string {
  let tree = cases.gitIn(dir, `100644 blob ${cases.blob(dir, text)}\t${"n".repeat(34_000)}\n`, "mktree");
  for (let level = 0; level < 11; ++level) {
    tree = cases.gitIn(dir, `040000 tree ${tree}\ta\n040000 tree ${tree}\tb\n`, "mktree");
  }
  return tree;
}

/** What {@link hashGit} gives of the same bytes; null for none. */
const digest = (bytes: Buffer | null) =>
  bytes && { hash: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };

describe("GitRepository over large files and lists, as git", { timeout: 60_000 }, () => {
  it("lists a tree and the changes of two trees past 64 MiB, raw and counted", async () => {
    const dir = cases.init();
    const [from, to] = [doubling(dir, "x\n"), doubling(dir, "y\n")];
    const listed = await hashGit(dir, ["ls-tree", "--full-tree", "-z", "-r", to], cases.env);
    expect(listed.bytes).toBeGreaterThan(64 * MiB);
    expect(digest(await cases.repository(dir).tree(to, { recursive: true }))).toEqual(listed);
    for (const format of ["raw", "numstat"] as const) {
      // raw streams the changes to the answer; numstat collects them first, then counts their lines
      const options = { from, to, format };
      const changed = await hashGit(dir, diffArgs(options), cases.env);
      expect(changed.bytes, format).toBeGreaterThan(64 * MiB);
      expect(digest(await cases.repository(dir).diff(options)), format).toEqual(changed);
    }
  });

  it("counts the lines of files past 512 MiB under a diff attribute, and takes them for binary without one", async () => {
    const dir = cases.repo({ ".gitattributes": "big diff\n" });
    for (const head of ["a\nline\n", "b\nline\n"]) {
      const id = zeroBlob(dir, head, 513);
      cases.git(dir, "update-index", "--add", "--cacheinfo", `100644,${id},big`, "--cacheinfo", `100644,${id},plain`);
      cases.git(dir, "commit", "-q", "-m", head);
    }
    expect(await cases.expectDiff(dir, { from: "HEAD~1", to: "HEAD", format: "numstat" })).toBe(
      "1\t1\tbig\0-\t-\tplain\0",
    );
  });

  it("counts a staged file past 512 MiB that git reads on disk in place of its blob", async () => {
    const dir = cases.repo({ ".gitattributes": "big diff\n", big: "a\nline\n" });
    const id = zeroBlob(dir, "b\nline\n", 513);
    putZeros(dir, "big", "b\nline\n", 513);
    cases.git(dir, "update-index", "--cacheinfo", `100644,${id},big`);
    cases.git(dir, "update-index", "--refresh"); // its stat is the file's
    expect(await cases.expectDiff(dir, { to: INDEX, format: "numstat" })).toBe("2\t1\tbig\0");
  });

  // git holds whole what a filter makes of a file and a file it decodes, of any size: past the 64 MiB of a filter's
  // text kept, past 128 MiB decoded
  const UTF16 = (text: string) => Buffer.from(text, "utf16le").toString("latin1");
  it.skipIf(isWindows).each<[string, string, (text: string) => string, number, number]>([
    ["a filter", "filter=cat", (text) => text, 65, 65],
    ["a working-tree-encoding", "working-tree-encoding=UTF-16LE", UTF16, 65, 130], // a NUL of UTF-16 is two bytes
  ])("hashes and counts a large file that %s converts", async (_, attribute, encode, mib, onDisk) => {
    const dir = cases.repo({ ".gitattributes": `big ${attribute} diff\n` });
    cases.git(dir, "config", "filter.cat.clean", "cat");
    cases.puts(dir, { big: Buffer.from(encode("a\nline\n"), "latin1") });
    cases.commit(dir);
    const id = zeroBlob(dir, "b\nline\n", mib);
    putZeros(dir, "big", encode("b\nline\n"), onDisk);
    cases.git(dir, "update-index", "--cacheinfo", `100644,${id},big`);
    await cases.expectStates(dir, { big: "clean" });
    expect(await cases.expectDiff(dir, { format: "numstat" })).toBe("2\t1\tbig\0");
  });
});
