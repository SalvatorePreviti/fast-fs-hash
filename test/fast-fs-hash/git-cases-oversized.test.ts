import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

import { GitRepository } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";
import { appendSparse, hasHugeFiles, HUGE, writeSparse } from "./_sparse-file";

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

describe("GitRepository over files of sizes rare or damaged", () => {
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

  it("finds a ref in an unsorted packed-refs over 512 MiB", () => {
    const dir = cases.repo({ a: "1\n" });
    const id = cases.git(dir, "rev-parse", "HEAD");
    const path = `${dir}/.git/packed-refs`;
    writeFileSync(path, "# pack-refs with: peeled \n");
    let end = 26;
    for (let i = 0; i < 500; ++i) {
      end = appendSparse(path, end, `${id} refs/heads/z${999 - i}`, (i === 250 ? 15 : 1) << 20);
    }
    appendSparse(path, end, `${id} refs/heads/a`, 0);
    expect(statSync(path).size).toBeGreaterThan(TOO_LONG);
    expect(cases.git(dir, "rev-parse", "refs/heads/a")).toBe(id);
    expect(open(dir).refsSync(["refs/heads/a", "refs/heads/b"])).toEqual([
      { name: "refs/heads/a", oid: id, target: null },
      null,
    ]);
    rmSync(path);
  });

  it("reads an index over 512 MiB", () => {
    const dir = cases.repo({ a: "1\n", b: "1\n" });
    const path = `${dir}/.git/index`;
    const index = readFileSync(path);
    const head = Buffer.alloc(8);
    head.write("ZZZZ");
    head.writeUInt32BE(TOO_LONG, 4); // an extension git may pass over
    writeFileSync(path, Buffer.concat([index.subarray(0, -20), head]));
    truncateSync(path, index.length + 8 + TOO_LONG);
    expect(open(dir).trackedSync()?.toString()).toBe("a\0b\0");
    expect(open(dir).statusSync([`${dir}/a`])).toEqual(["clean"]);
    writeFileSync(path, index);
  });

  it.skipIf(process.platform === "win32")("answers null where a small file of git's own is past 512 MiB", () => {
    const dir = cases.repo({ a: "1\n" });
    const id = cases.git(dir, "rev-parse", "HEAD");
    const linked = `${dir}-linked`;
    cases.git(dir, "worktree", "add", "-q", linked);
    cases.git(dir, "update-index", "--add", "--cacheinfo", `160000,${id},module`);
    const record = `.git/worktrees/${basename(linked)}`;
    const from = (file: string, head: string, ask: (repository: GitRepository) => unknown, root = dir) => {
      const path = `${dir}/${file}`;
      const held = existsSync(path) ? readFileSync(path) : undefined;
      const kept = open(root);
      const before = ask(kept);
      mkdirSync(dirname(path), { recursive: true });
      writeSparse(path, TOO_LONG, head);
      const answer = ask(open(root));
      expect([file, before]).not.toEqual([file, answer]);
      expect([file, ask(kept)]).toEqual([file, answer]);
      rmSync(path);
      if (held !== undefined) {
        writeFileSync(path, held);
      }
      expect([file, ask(kept)]).toEqual([file, before]);
      return answer;
    };
    const text = (file: string) => readFileSync(`${dir}/${file}`, "utf8");
    expect({
      config: from(".git/config", `${text(".git/config")}#`, (git) => git.configSync()),
      configInfo: from(".git/config", `${text(".git/config")}#`, (git) => git.infoSync()),
      commondir: from(`${record}/commondir`, "../..\n", (git) => git.infoSync(), linked),
      gitdir: from(`${record}/gitdir`, `${linked}/.git\n`, (git) => git.worktreesSync()),
      locked: from(`${record}/locked`, "why\n", (git) => git.worktreesSync()),
      alternates: from(".git/objects/info/alternates", "/none\n", (git) => git.resolveSync(["1234567"])),
      grafts: from(".git/info/grafts", `${id}\n`, (git) => git.logSync()),
      shallow: from(".git/shallow", `${id}\n`, (git) => git.logSync()),
      modules: from(".gitmodules", "[submodule]\n", (git) => git.changesSync()),
    }).toEqual({
      config: null,
      configInfo: null,
      commondir: null,
      gitdir: null,
      locked: null,
      alternates: [undefined],
      grafts: null,
      shallow: null,
      modules: null,
    });
    expect(open(dir).changesSync()).not.toBeNull();
    expect(open(dir).logSync()).toEqual([id]);
    expect(open(dir).worktreesSync()).toHaveLength(2);
  });

  it("takes a repository whose HEAD is past 512 MiB by its first bytes, as git, never the one above", () => {
    const dir = cases.repo({ a: "1\n" });
    const inner = `${dir}/inner`;
    mkdirSync(inner);
    cases.git(inner, "init", "-q", "-b", "main");
    cases.git(inner, "commit", "-q", "--allow-empty", "-m", "c");
    const answers = (git: GitRepository) => [git.infoSync()?.gitDir, git.logSync()];
    const kept = open(inner);
    const told = [cases.git(inner, "rev-parse", "--absolute-git-dir"), [cases.git(inner, "rev-parse", "HEAD")]];
    expect(answers(kept)).toEqual(told);
    writeSparse(`${inner}/.git/HEAD`, TOO_LONG, "ref: refs/heads/main"); // a ref read to its first NUL, as git
    expect(cases.git(inner, "rev-parse", "--absolute-git-dir", "HEAD").split("\n")).toEqual(told.flat());
    expect([answers(open(inner)), answers(kept)]).toEqual([told, told]);
    rmSync(`${inner}/.git/HEAD`);
  });

  it.each([
    ["whitespace alone after it, past the window its start is read in", "", true],
    ["a byte that is no whitespace at its end", "x", false],
    ["a NUL at its end", "\0", false],
  ])("reads a HEAD and a branch of a ref, then %s, as git", async (_name, tail, taken) => {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "branch", "side");
    cases.puts(`${dir}/.git`, { "on-main": "[on]\nmain = 1\n" });
    cases.git(dir, "config", "includeIf.onbranch:main.path", "on-main");
    const kept = open(dir);
    expect(kept.configSync()).toEqual(await cases.configEntries(dir));
    const text = `ref: refs/heads/main${" \n\t\r".repeat(16384)}${tail}`; // 64 KiB, past the start's 4 KiB
    writeFileSync(`${dir}/.git/HEAD`, text);
    writeFileSync(`${dir}/.git/refs/heads/side`, text);
    const entries = await cases.configEntries(dir);
    expect(entries?.some(([key]) => key === "on.main")).toBe(taken);
    expect([open(dir).configSync(), kept.configSync()]).toEqual([entries, entries]);
    await cases.expectRefs(dir, ["HEAD", "refs/heads/side", "refs/heads/main"]);
    const id = cases.git(dir, "rev-parse", "main");
    expect([open(dir).logSync({ from: ["side"] }), kept.logSync()]).toEqual(taken ? [[id], [id]] : [null, null]);
    writeFileSync(`${dir}/.git/HEAD`, "ref: refs/heads/main\n");
  });

  it.each([
    [
      "whitespace past the window its start is read in, then the name",
      `ref:${" ".repeat(5000)}refs/heads/main\n`,
      true,
    ],
    ["a name of 900 bytes, which no file can have", `ref: refs/heads/${"a".repeat(900)}\n`, false],
    ["a name past the window", `ref: refs/heads/${"a".repeat(5000)}\n`, false],
    ["a name past the window to a NUL", `ref: refs/heads/main${"b".repeat(5000)}\0x`, false],
  ])("reads a ref: with %s whole, as git", async (_name, text, found) => {
    const dir = cases.repo({ a: "1\n" });
    writeFileSync(`${dir}/.git/refs/heads/l`, text);
    await cases.expectRefs(dir, ["refs/heads/l"]);
    const oid = cases.git(dir, "rev-parse", "main");
    if (found) {
      expect(cases.git(dir, "symbolic-ref", "refs/heads/l")).toBe("refs/heads/main");
      expect(open(dir).refsSync(["refs/heads/l"])).toEqual([{ name: "refs/heads/l", oid, target: "refs/heads/main" }]);
    } else {
      // git takes no name it cannot look up for a target
      expect(() => cases.git(dir, "symbolic-ref", "refs/heads/l")).toThrow(/No such ref/);
      expect(open(dir).refsSync(["refs/heads/l"])).toEqual([null]);
    }
  });

  it("reads a ref: whose name runs past any path in a file of 64 MiB as git, keeping none of it past that", async () => {
    const dir = cases.repo({ a: "1\n" });
    writeSparse(`${dir}/.git/refs/heads/l`, 64 * 1024 * 1024, `ref: refs/heads/${"a".repeat(8192)}`, "x\n");
    await cases.expectRefs(dir, ["refs/heads/l"]);
    expect(
      open(dir)
        .refsSync(["refs/heads/l", "HEAD"])
        ?.map((ref) => ref?.name ?? null),
    ).toEqual([null, "HEAD"]);
  });

  it("hangs an include on the branch a HEAD past 512 MiB names by its start, as git", async () => {
    const dir = cases.repo({ a: "1\n" });
    cases.puts(`${dir}/.git`, { "on-main": "[on]\nmain = 1\n" });
    cases.git(dir, "config", "includeIf.onbranch:main.path", "on-main");
    const kept = open(dir);
    const before = kept.configSync();
    writeSparse(`${dir}/.git/HEAD`, TOO_LONG, "ref: refs/heads/main");
    const entries = await cases.configEntries(dir);
    expect(entries).toEqual(before);
    expect([open(dir).configSync(), kept.configSync()]).toEqual([entries, entries]);
    writeFileSync(`${dir}/.git/HEAD`, "ref: refs/heads/main\n");
  });

  it.each([
    ["small", 64],
    ["past 512 MiB", TOO_LONG],
  ])("has no HEAD where it is a ref, a line end, then NULs, as git: %s", (_name, size) => {
    const dir = cases.repo({ a: "1\n" });
    const kept = open(dir);
    const answers = (git: GitRepository) => [git.logSync(), git.refsSync(["HEAD"]), git.resolveSync(["HEAD"])];
    const before = answers(kept);
    writeSparse(`${dir}/.git/HEAD`, size, "ref: refs/heads/main\n"); // the referent keeps its line end
    expect(() => cases.git(dir, "rev-parse", "HEAD")).toThrow(/exit 128/);
    const none = [null, [null], [null]];
    expect([answers(open(dir)), answers(kept)]).toEqual([none, none]);
    writeFileSync(`${dir}/.git/HEAD`, "ref: refs/heads/main\n");
    expect(answers(kept)).toEqual(before);
  });

  it.each([
    ["spaces past its first 255 bytes", `ref:${" ".repeat(300)}refs/heads/main\n`],
    ["refs/ whose slash is its 256th byte", `ref:${" ".repeat(247)}refs/heads/main\n`],
    ["refs/ ending at its 255th byte", `ref:${" ".repeat(246)}refs/heads/main\n`],
    ["a ref and more after it", `ref: refs/heads/main\n${"x".repeat(300)}`],
    ["an id and more after it", `${"1".repeat(40)}${"x".repeat(300)}`],
  ])("judges a HEAD by its first 255 bytes, as git: %s", (_name, head) => {
    const dir = cases.repo({ a: "1\n" });
    const inner = `${dir}/inner`;
    mkdirSync(inner);
    cases.git(inner, "init", "-q");
    writeFileSync(`${inner}/.git/HEAD`, head);
    expect(open(inner).infoSync()?.gitDir).toBe(cases.git(inner, "rev-parse", "--absolute-git-dir"));
  });

  it.each(["d/e", "d"])("judges a HEAD past 512 MiB by its first bytes, as git, from %s", (below) => {
    const dir = cases.repo({ a: "1\n", "d/e/f": "1\n" });
    const root = `${dir}/${below}`;
    const answers = (git: GitRepository) => [git.infoSync()?.top, git.trackedSync()?.toString(), git.logSync()?.length];
    const told = [dir, "a\0d/e/f\0", 1];
    const kept = open(root);
    expect(answers(kept)).toEqual(told);
    writeSparse(`${dir}/d/HEAD`, TOO_LONG, "ref: refs/heads/main\n");
    expect(cases.git(root, "rev-parse", "--show-toplevel")).toBe(dir);
    expect(answers(open(root))).toEqual(told);
    expect(answers(kept)).toEqual(told);
    mkdirSync(`${dir}/d/objects`);
    expect(answers(open(root))).toEqual(told);
    mkdirSync(`${dir}/d/refs`); // now it is one, by its HEAD's first bytes
    const gitDir = cases.git(root, "rev-parse", "--absolute-git-dir");
    expect(gitDir).toBe(`${dir}/d`);
    expect([open(root).infoSync()?.gitDir, kept.infoSync()?.gitDir]).toEqual([gitDir, gitDir]);
    writeSparse(`${dir}/d/HEAD`, TOO_LONG, "junk\n"); // no HEAD's first bytes: git goes on above
    expect(cases.git(root, "rev-parse", "--show-toplevel")).toBe(dir);
    expect([answers(open(root)), answers(kept)]).toEqual([told, told]);
    rmSync(`${dir}/d/HEAD`);
  });

  it("takes git's own limits: 1 MiB for a .git file, 100 MiB for ignore and attribute files", async () => {
    const dir = cases.repo({ a: "1\n" });
    const linked = `${dir}-linked`;
    cases.git(dir, "worktree", "add", "-q", linked);
    const dotGit = readFileSync(`${linked}/.git`, "utf8");
    for (const [size, found] of [
      [1 << 20, true],
      [(1 << 20) + 1, false],
    ] as const) {
      writeFileSync(`${linked}/.git`, dotGit.trimEnd().padEnd(size, "\n"));
      expect([size, open(linked).infoSync() !== null]).toEqual([size, found]);
      expect([size, (await cases.ask(linked, ["rev-parse", "HEAD"])) !== null]).toEqual([size, found]);
    }
    const rules = 100 * 1024 * 1024;
    for (const [size, read] of [
      [rules - 1, true],
      [rules, false],
    ] as const) {
      writeSparse(`${dir}/.gitignore`, size, "x\n");
      writeSparse(`${dir}/.gitattributes`, size, "a x\n");
      expect([size, open(dir).isIgnoredSync([`${dir}/x`])]).toEqual([size, [read]]);
      expect([size, open(dir).attributeSync([`${dir}/a`], "x")]).toEqual([size, [read ? "set" : "unspecified"]]);
      expect([size, (await cases.ask(dir, ["check-ignore", "x"]))?.toString()]).toEqual([size, read ? "x\n" : ""]);
      expect(cases.git(dir, "check-attr", "x", "a")).toBe(`a: x: ${read ? "set" : "unspecified"}`);
    }
  });

  it.each([["info/exclude"], ["core.excludesFile"]])(
    "fails with git where %s reaches git's 100 MiB, listing nothing untracked",
    async (which) => {
      const dir = cases.repo({ a: "1\n" });
      writeFileSync(`${dir}/b`, "2\n");
      const file = which === "info/exclude" ? `${dir}/.git/info/exclude` : `${dir}/.git/excludes`;
      if (which === "core.excludesFile") {
        cases.git(dir, "config", "core.excludesFile", file);
      }
      const rules = 100 * 1024 * 1024;
      for (const [size, read] of [
        [rules - 1, true],
        [rules, false],
      ] as const) {
        writeSparse(file, size, "b\n");
        const untracked = await cases.ask(dir, ["ls-files", "-z", "--others", "--exclude-standard"]);
        expect([size, untracked?.toString() ?? null]).toEqual([size, read ? "" : null]);
        expect([size, open(dir).untrackedSync()?.toString() ?? null]).toEqual([size, read ? "" : null]);
        expect([size, open(dir).changesSync()?.toString() ?? null]).toEqual([size, read ? "" : null]);
      }
    },
  );
});
