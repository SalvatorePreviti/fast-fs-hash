import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { constants, deflateRawSync } from "node:zlib";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { writeSparse } from "./_sparse-file";

const cases = new GitCases("git-large-files");
const MiB = 2 ** 20;
const INDEX = { index: true } as const;
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

/** Writes the loose blob of `head` then `mib` MiB of NULs, its zlib stream made by hand so no test deflates gigabytes;
 *  its id. */
function zeroBlob(dir: string, head: string, mib: number): string {
  const start = Buffer.concat([Buffer.from(`blob ${head.length + mib * MiB}\0`), Buffer.from(head, "latin1")]);
  const zero = Buffer.alloc(MiB);
  const sha = createHash("sha1").update(start);
  for (let i = 0; i < mib; ++i) {
    sha.update(zero);
  }
  const id = sha.digest("hex");
  const flush = { finishFlush: constants.Z_FULL_FLUSH };
  let a = 1;
  let b = 0;
  for (const byte of start) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  b = Number((BigInt(b) + BigInt(a) * BigInt(mib) * BigInt(MiB)) % 65521n); // a NUL adds a to b, and nothing to a
  const end = Buffer.alloc(6); // an empty last block, then the Adler-32 sum
  end[0] = 3;
  end.writeUInt32BE(((b << 16) | a) >>> 0, 2);
  const one = deflateRawSync(zero, flush);
  const folder = `${dir}/.git/objects/${id.slice(0, 2)}`;
  mkdirSync(folder, { recursive: true });
  const body = [Buffer.from([0x78, 1]), deflateRawSync(start, flush), ...Array<Buffer>(mib).fill(one), end];
  writeFileSync(`${folder}/${id.slice(2)}`, Buffer.concat(body));
  return id;
}

/** Writes `name` below `dir` as `head` then `mib` MiB of NULs, taking no room where the system can. */
const putZeros = (dir: string, name: string, head: string, mib: number) =>
  writeSparse(`${dir}/${name}`, head.length + mib * MiB, head);

describe("GitRepository over files past 512 MiB, as git", { timeout: 60_000 }, () => {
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

  // git holds whole what a filter makes of a file and a file it decodes, of any size: over 512 MiB, over 128 MiB here
  const UTF16 = (text: string) => Buffer.from(text, "utf16le").toString("latin1");
  it.skipIf(isWindows).each<[string, string, (text: string) => string, number, number]>([
    ["a filter", "filter=cat", (text) => text, 513, 513],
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
