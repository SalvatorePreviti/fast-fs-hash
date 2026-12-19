import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { GitRepository } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { hasHugeFiles, HUGE, writeSparse } from "./_sparse-file";

const cases = new GitCases("git-cases-oversized");
const TOO_LONG = 512 * 1024 * 1024 + 1;

afterAll(() => cases.clean());

const open = (dir: string) => new GitRepository({ root: dir, env: cases.env });

/** `index`, split, with each bitmap of its link (gitformat-index(5)) kept but 2^32 - 1 bits long, the rest unset. */
function withLongBitmaps(index: Buffer): Buffer {
  const at = index.indexOf("link");
  const size = index.readUInt32BE(at + 4);
  const bitmaps: Buffer[] = [];
  for (let from = at + 28; from < at + 8 + size;) {
    const words = index.readUInt32BE(from + 4);
    const held = index.subarray(from + 8, from + 8 + words * 8);
    const bitmap = Buffer.alloc(held.length + 20);
    bitmap.writeUInt32BE(0xffffffff, 0);
    bitmap.writeUInt32BE(words + 1, 4);
    held.copy(bitmap, 8);
    bitmap.writeBigUInt64BE((2n ** 26n - 1n) << 1n, held.length + 8); // 64 bits a word, and a word for the bits held
    bitmap.writeUInt32BE(words, held.length + 16);
    bitmaps.push(bitmap);
    from += held.length + 12;
  }
  const link = Buffer.concat([index.subarray(at, at + 28), ...bitmaps]);
  link.writeUInt32BE(link.length - 8, 4);
  const body = Buffer.concat([index.subarray(0, at), link, index.subarray(at + 8 + size, -20)]);
  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

describe("GitRepository over files whose size is damaged", () => {
  it.skipIf(!hasHugeFiles)("answers null for a packed-refs no memory holds", () => {
    const dir = cases.repo({ a: "1\n" });
    const tail = `\n${"a".repeat(40)} refs/heads/x\n`;
    for (const head of ["# pack-refs with: peeled \n", "# pack-refs with: peeled sorted \n", "#", ""]) {
      writeSparse(`${dir}/.git/packed-refs`, HUGE, head, tail);
      expect([head, open(dir).refsSync(["refs/heads/x"])]).toEqual([head, null]);
      expect([head, open(dir).refListSync()]).toEqual([head, null]);
    }
  });

  it.skipIf(!hasHugeFiles)("leaves a revision to git where its reflog is one line with no end", () => {
    const dir = cases.repo({ a: "1\n" });
    const branch = cases.git(dir, "symbolic-ref", "HEAD");
    mkdirSync(`${dir}/.git/logs/refs/heads`, { recursive: true });
    writeSparse(`${dir}/.git/logs/${branch}`, HUGE);
    expect(open(dir).resolveSync([`${branch}@{1}`])).toEqual([undefined]);
  });

  it("reads a split index whose bitmaps name far more entries than there are, in no more memory", () => {
    const dir = cases.repo({ a: "1\n", b: "1\n" });
    cases.git(dir, "update-index", "--split-index");
    const index = `${dir}/.git/index`;
    writeFileSync(index, withLongBitmaps(readFileSync(index)));
    const before = process.resourceUsage().maxRSS;
    expect(open(dir).trackedSync()?.toString()).toBe("a\0b\0");
    expect(open(dir).statusSync([`${dir}/a`])).toEqual(["clean"]);
    expect(process.resourceUsage().maxRSS - before).toBeLessThan(200 * 1024); // the bitmaps are 1 GiB
  });

  it.skipIf(process.platform === "win32")("answers null where a file past 512 MiB has the say", () => {
    const dir = cases.repo({ a: "1\n" });
    const id = cases.git(dir, "rev-parse", "HEAD");
    const from = (file: string, head: string, ask: (repository: GitRepository) => unknown) => {
      const path = `${dir}/${file}`;
      let kept: Buffer | undefined;
      try {
        kept = readFileSync(path);
      } catch {
        mkdirSync(dirname(path), { recursive: true });
      }
      writeSparse(path, TOO_LONG, head);
      const answer = ask(open(dir));
      writeFileSync(path, kept ?? "");
      return answer;
    };
    const config = readFileSync(`${dir}/.git/config`, "utf8");
    expect({
      config: from(".git/config", `${config}#`, (git) => git.configSync()),
      grafts: from(".git/info/grafts", `${id}\n`, (git) => git.logSync()),
      shallow: from(".git/shallow", `${id}\n`, (git) => git.logSync()),
      ignored: from(".gitignore", "x\n", (git) => git.isIgnoredSync([`${dir}/x`])),
      attribute: from(".gitattributes", "a x\n", (git) => git.attributeSync([`${dir}/a`], "x")),
    }).toEqual({ config: null, grafts: null, shallow: null, ignored: [false], attribute: ["unspecified"] });
    expect(open(dir).logSync()).toEqual([id]);
  });
});
