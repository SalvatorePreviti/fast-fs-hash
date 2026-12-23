/** diff()'s "patch" with `binary` beside git diff --binary: git's text around the data, which git apply takes back. */

import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

import type { GitDiffOptions } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, GitCases, INDEX } from "./_git-cases";
import type { Tree } from "./_git-trees";
import { changed, link, program, submodule, treesIn } from "./_git-trees";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-diff-binary");

afterAll(() => cases.clean());

/** `size` bytes that do not deflate, the same for one `seed`. */
function noise(size: number, seed = 1): Buffer {
  const out = Buffer.alloc(size);
  let state = seed * 2654435761;
  for (let i = 0; i < size; ++i) {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
    out[i] = state >>> 24;
  }
  out[0] = 0; // binary to git, whatever the size
  return out;
}

/** `text` with `put` in place of `count` bytes at `at`. */
const spliced = (text: Buffer, at: number, count: number, put: Buffer | string): Buffer =>
  Buffer.concat([text.subarray(0, at), Buffer.from(put), text.subarray(at + count)]);

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";
const HUNK = /^(literal|delta) (\d+)\n((?:[A-Za-z][^\n]+\n)*)\n/gm;

/** The bytes of lines in git's base 85. */
function decoded(lines: string): Buffer {
  const bytes: number[] = [];
  for (const line of lines.split("\n").slice(0, -1)) {
    const code = line.charCodeAt(0);
    const words = Buffer.alloc(((line.length - 1) / 5) * 4);
    for (let i = 0; i < words.length / 4; ++i) {
      let word = 0;
      for (const digit of line.slice(1 + i * 5, 6 + i * 5)) {
        word = word * 85 + DIGITS.indexOf(digit);
      }
      words.writeUInt32BE(word, i * 4);
    }
    const count = code <= 90 ? code - 64 : code - 70;
    expect(words.subarray(count).every((byte) => byte === 0)).toBe(true);
    bytes.push(...words.subarray(0, count));
  }
  return Buffer.from(bytes);
}

/** The bytes each hunk of a patch tells whole, and of a delta how many it makes: the second number of its start. */
const madeBy = (patch: string): (Buffer | number)[] =>
  [...patch.matchAll(HUNK)].map(([, kind, size, lines]) => {
    const data = inflateSync(decoded(lines!));
    expect(data).toHaveLength(Number(size));
    if (kind === "literal") {
      return data;
    }
    let at = data.findIndex((byte) => byte < 0x80) + 1;
    let made = 0;
    for (let shift = 0; shift === 0 || data[at - 1]! >= 0x80; shift += 7) {
      made += (data[at++]! & 0x7f) * 2 ** shift;
    }
    return made;
  });

/** Each hunk of a patch, `literal` or `delta`. */
const kindsOf = (patch: string): string[] => [...patch.matchAll(HUNK)].map((hunk) => hunk[1]!);

/** The patch with no data: what git and this library have alike. */
const bare = (patch: string): string => patch.replace(HUNK, "<data>\n");

/** Expects git's text but for the data, and that each hunk makes as many bytes as git's, those where both tell them
 *  whole; gives the patch. */
async function patchOf(dir: string, options: GitDiffOptions = {}): Promise<string> {
  const asked: GitDiffOptions = { ...options, format: "patch", binary: true };
  const repository = cases.repository(dir);
  const ours = await repository.diff(asked);
  expect(ours).not.toBeNull();
  expect(repository.diffSync(asked)).toEqual(ours);
  const git = await cases.diff(dir, asked);
  expect(git).not.toBeNull();
  const text = ours!.toString("latin1");
  expect(bare(text)).toBe(bare(git!));
  const theirs = madeBy(git!);
  for (const [i, made] of madeBy(text).entries()) {
    const other = theirs[i]!;
    if (typeof made === "object" && typeof other === "object") {
      expect(made.equals(other), `the bytes of hunk ${i}`).toBe(true);
    }
    const sizes = [made, other].map((side) => (typeof side === "object" ? side.length : side));
    expect(sizes[0], `the size of hunk ${i}`).toBe(sizes[1]);
  }
  return text;
}

/** Expects that git apply makes `to` of `from` by the patch and `from` of `to` by its reverse, each in a repository
 *  without the other's files: git takes a blob it has for the result, and never looks at the data then. It is asked
 *  once for a patch of a row. */
function expectApplied(format: readonly string[], patch: string, from: Tree, to: Tree): void {
  const name = `${expect.getState().currentTestName} ${createHash("sha256").update(patch, "latin1").digest("hex")}`;
  const trees = cases.shared(name, () =>
    (
      [
        [from, to, []],
        [to, from, ["-R"]],
      ] as const
    ).map(([old, now, args]) => {
      const dir = cases.init(...format);
      const [tree] = treesIn(cases, dir, old);
      cases.git(dir, "read-tree", tree!);
      cases.gitIn(dir, Buffer.from(patch, "latin1"), "apply", "--cached", "--whitespace=nowarn", ...args, "-");
      const applied = cases.git(dir, "write-tree", "--missing-ok");
      const [expected] = treesIn(cases, cases.init(...format), now);
      return { applied, expected };
    }),
  );
  for (const { applied, expected } of trees) {
    expect(applied).toBe(expected);
  }
}

/** Expects the patch between two trees, and what git apply makes of it; gives it. */
async function between(
  format: readonly string[],
  from: Tree,
  to: Tree,
  options: GitDiffOptions = {},
  config: readonly (readonly [string, string])[] = [],
): Promise<string> {
  const { dir, old, now } = cases.kept(() => {
    const dir = cases.init(...format);
    for (const [key, value] of config) {
      cases.git(dir, "config", key, value);
    }
    const [old, now] = treesIn(cases, dir, from, to);
    return { dir, old: old!, now: now! };
  });
  const patch = await patchOf(dir, { ...options, from: old, to: now });
  expectApplied(format, patch, from, to);
  return patch;
}

const sectionOf = (patch: string, name: string): string =>
  patch.split(/^(?=diff --git )/m).find((section) => section.startsWith(`diff --git a/${name} `))!;

describe.each(BOTH_FORMATS)("a binary patch between two trees, in %s:", (_, format) => {
  const commit = (digit: string): string => digit.repeat(format.includes("--object-format=sha256") ? 64 : 40);

  it("files added, deleted, changed, emptied, of another mode and kind, beside texts", async () => {
    const big = noise(3000);
    const edited = spliced(big, 1500, 1, "xy");
    const patch = await between(
      format,
      {
        changed: big,
        deleted: noise(100, 2),
        emptied: big,
        filled: "",
        "link-to-binary": link("t"),
        mode: big,
        "mode-too": big,
        s: submodule(commit("1")),
        text: changed(20),
        "text-to-binary": changed(20),
        "to-link": big,
        "to-submodule": big,
      },
      {
        added: noise(100, 3),
        changed: edited,
        emptied: "",
        filled: big,
        "link-to-binary": big,
        mode: program(big),
        "mode-too": program(edited),
        s: submodule(commit("2")),
        text: changed(20, 9),
        "text-to-binary": edited,
        "to-link": link("t"),
        "to-submodule": submodule(commit("1")),
      },
    );
    expect(patch).not.toContain("Binary files");
    expect(sectionOf(patch, "mode")).toBe("diff --git a/mode b/mode\nold mode 100644\nnew mode 100755\n");
    expect(sectionOf(patch, "text")).toContain("\n@@ -7,7 +7,7 @@\n");
    expect(sectionOf(patch, "emptied")).toContain("\nGIT binary patch\nliteral 0\n");
    expect(kindsOf(sectionOf(patch, "changed"))).toEqual(["delta", "delta"]);
    expect(kindsOf(sectionOf(patch, "added"))).toEqual(["literal", "literal"]);
    expect(sectionOf(patch, "changed").length).toBeLessThan(400);
  });

  // git's scores before 2.44 are others
  it.runIf(gitIs(44))("files renamed: as they are, edited, and of another mode", async () => {
    const [a, b, c] = [noise(3000, 1), noise(3000, 2), noise(3000, 3)];
    const patch = await between(
      format,
      { "as is": a, b, c },
      { "z is": a, 'b "2': spliced(b, 100, 5, ""), c2: program(spliced(c, 0, 0, "\0")) },
      { renames: true },
    );
    expect(patch.match(/^rename to /gm)).toHaveLength(3);
    expect(kindsOf(patch)).toEqual(["delta", "delta", "delta", "delta"]);
  });

  it("every length of the last line", async () => {
    const of = (seed: number) =>
      Object.fromEntries(Array.from({ length: 120 }, (_, i) => ["f" + i, noise(i + 2, seed + i)]));
    expect(kindsOf(await between(format, of(1), of(500)))).toHaveLength(240);
  });
});

describe("the data of a binary patch", () => {
  const base = noise(200_000);

  /** Expects the first hunk of each row's file to be the one named, and what git apply makes of the patch. */
  async function expectHunks(rows: readonly (readonly [string, Buffer, Buffer, string?])[]): Promise<string> {
    const side = (at: 1 | 2): Tree => Object.fromEntries(rows.map((row) => [row[0], row[at]]));
    const patch = await between([], side(1), side(2));
    for (const [name, , , head] of rows) {
      if (head !== undefined) {
        const [hunk] = sectionOf(patch, name).matchAll(HUNK);
        expect(`${hunk![1]} ${hunk![2]}`, name).toBe(head);
      }
    }
    return patch;
  }

  // The size of a delta, by gitformat-pack: both sizes, 7 bits a byte; 1 byte a copy of at most 64 KiB, and 1 for each
  // byte that is not 0 of its offset and of its size, 64 KiB having none; an insert's bytes and 1 for each 127
  it("is the shortest delta of what moved", async () => {
    const zeros = Buffer.alloc(100_000);
    const [block, blocks] = [noise(16), noise(48)];
    const alike = Buffer.concat([block, block.subarray(0, 8), noise(8, 2)]);
    await expectHunks([
      ["cut", base, base.subarray(0, 0x10000), "delta 7"], // 3 + 3, 1
      ["cut-more", base, base.subarray(0, 0x10001), "delta 10"], // 3 + 3, 1, 1 + 1 + 1
      ["start", base, spliced(base, 0, 0, "\0"), "delta 17"], // 3 + 3, 1 + 1, 1, 1 + 1, 1 + 1, 1 + 1 + 2
      ["end", base, spliced(base, base.length, 0, "end"), "delta 19"], // 3 + 3, 9 as above, 1 + 3
      ["late", base, spliced(base, 190_000, 1, "xy"), "delta 22"], // 3 + 3, 1, 1 + 1, 1 + 1 + 2, 1 + 2, 1 + 3 + 2
      ["swapped", base, Buffer.concat([base.subarray(100_000), base.subarray(0, 100_000)]), "delta 21"],
      ["doubled", base, Buffer.concat([base, base]), "delta 24"], // 3 + 3, 9 twice
      ["zeros", zeros, spliced(zeros, 50_000, 1, "1"), "delta 14"], // 3 + 3, 1 + 2, 1 + 1, 1 + 2: each from the start
      ["one-block", block, spliced(block, 16, 0, "more"), "delta 9"], // 1 + 1, 1 + 1, 1 + 4
      ["last-block", blocks, spliced(blocks.subarray(32), 16, 0, "x"), "delta 7"], // 1 + 1, 1 + 1 + 1, 1 + 1
      ["half-alike", alike, spliced(alike.subarray(16), 16, 0, "x"), "delta 7"], // as the last block
      ["at-128", base.subarray(0, 128), base.subarray(0, 129), "delta 8"], // 2 + 2, 1 + 1, 1 + 1
      ["no-block", noise(15), noise(16), "literal 16"],
      ["other", base, noise(200_000, 9), "literal 200000"],
    ]);
  });

  it("gives every byte back, at each size where its form changes and of random edits", async () => {
    const rows: [string, Buffer, Buffer][] = [];
    const few = Buffer.from(base.map((byte) => byte & 1));
    for (const size of [
      1, 15, 16, 17, 26, 27, 51, 52, 53, 127, 128, 129, 255, 0xffff, 0x10000, 0x10001, 0x20000, 0x30000,
    ]) {
      for (const [kind, text] of Object.entries({ base, few, zeros: Buffer.alloc(200_000) })) {
        const old = text.subarray(0, size);
        rows.push([`${kind}-inserted-${size}`, base.subarray(0, 300), spliced(base.subarray(0, 300), 100, 0, old)]);
        rows.push([`${kind}-edited-${size}`, old, spliced(old, size >> 1, 1, "\0new")]);
      }
    }
    // What no block of the old side has, zeros as the memory past it may be
    for (const size of [16, 48, 4096, 20_000, 100_000]) {
      const old = base.subarray(0, size);
      rows.push(["past-end-" + size, old, Buffer.concat([old, Buffer.alloc(64)])]);
    }
    let random = 7;
    const below = (n: number) => (random = Math.imul(random, 48271) >>> 1) % n;
    for (let i = 0; i < 150; ++i) {
      const old = base.subarray(0, 1 + below(3000));
      let now: Buffer = Buffer.from(old);
      for (let edits = 1 + below(5); edits > 0; --edits) {
        const at = below(now.length + 1);
        const source = below(3000);
        now = spliced(now, at, below(200), base.subarray(source, source + below(300)));
      }
      rows.push(["random" + i, old, Buffer.concat([Buffer.alloc(1), now])]);
    }
    await expectHunks(rows);
  });

  it("is a delta only where that is no longer than the literal deflated, whatever byte it ends at", async () => {
    // An insert that deflates well, then a copy: from the first row to the last the insert comes to have room
    const few = Buffer.from(base.subarray(0, 1000).map((byte) => byte & 1));
    const rows = Array.from({ length: 240 }, (_, i): [string, Buffer, Buffer] => {
      const old = base.subarray(1000, 1560 + i);
      return ["f" + i, old, Buffer.concat([few, old])];
    });
    const patch = await expectHunks(rows);
    const whole = await between([], {}, Object.fromEntries(rows.map(([name, , now]) => [name, now])));
    const kinds = rows.map(([name]) => {
      const [hunk] = sectionOf(patch, name).matchAll(HUNK);
      const [literal] = sectionOf(whole, name).matchAll(HUNK);
      if (hunk![1] === "delta") {
        expect(Number(hunk![2]), name).toBeLessThanOrEqual(decoded(literal![3]!).length);
      }
      return hunk![1];
    });
    expect([kinds[0], kinds.at(-1)]).toEqual(["literal", "delta"]);
  });

  // Past 32 MiB the blocks looked for are further apart, so that their table keeps its size: at 34 MiB each 18th byte
  // starts one. The 16 bytes at 272 of the noise are a block there at each 16th or 17th
  it.each([16, 34])("copies from past %s MiB", async (size) => {
    const far = noise(4000);
    const from = Buffer.concat([Buffer.alloc((size << 20) + 5), far]);
    const to = Buffer.concat([far, from.subarray((size << 20) + 272, (size << 20) + 288), Buffer.from("end")]);
    // 4 + 2, then 1 + 2 + 2, 1 + 3 + 1 and 1 + 3, or 1 + 3 + 2 and 1 + 16 + 3
    await expectHunks([["f", from, to, size === 16 ? "delta 20" : "delta 32"]]);
  });
});

describe("what a binary patch takes for binary", () => {
  const nul = Buffer.from("a\0\n");

  /** A repository whose HEAD holds `files`, all on disk. */
  function committed(files: Readonly<Record<string, string | Buffer>>): string {
    const dir = cases.init();
    for (const [name, data] of Object.entries(files)) {
      writeFileSync(`${dir}/${name}`, data);
    }
    cases.git(dir, "add", "-A");
    cases.git(dir, "commit", "-q", "-m", "1");
    return dir;
  }

  it("is told by the diff attribute, an empty file by none", async () => {
    const attributes = "*.bin -diff\n*.txt diff\n*.x diff=x\n";
    const dir = cases.kept(() => {
      const dir = committed({
        ".gitattributes": attributes,
        "a.bin": "1\n",
        "a.txt": nul,
        "a.x": "1\n",
        "deleted-empty.bin": "",
        "emptied.bin": "1\n",
      });
      cases.git(dir, "config", "diff.x.binary", "true");
      cases.puts(dir, { "a.bin": "2\n", "a.txt": "b\0\n", "a.x": "2\n", "added-empty.bin": "", "emptied.bin": "" });
      rmSync(`${dir}/deleted-empty.bin`);
      cases.git(dir, "add", "-A");
      return dir;
    });
    const patch = await patchOf(dir, { to: INDEX });
    expect(kindsOf(sectionOf(patch, "a.bin"))).toHaveLength(2);
    expect(kindsOf(sectionOf(patch, "a.x"))).toHaveLength(2);
    expect(kindsOf(sectionOf(patch, "emptied.bin"))).toHaveLength(2);
    expect(kindsOf(sectionOf(patch, "a.txt"))).toHaveLength(0);
    expect(kindsOf(sectionOf(patch, "added-empty.bin"))).toHaveLength(0);
    expect(kindsOf(sectionOf(patch, "deleted-empty.bin"))).toHaveLength(0);
  });

  it("is not the size: git reads a file past core.bigFileThreshold, to show a text's lines and a binary's data", async () => {
    const big = noise(3000);
    const patch = await between(
      [],
      { added: "", binary: big, mode: changed(200), text: changed(200), "to-text": big },
      {
        added: big,
        binary: spliced(big, 5, 5, "new"),
        mode: program(changed(200)),
        text: changed(200, 100),
        "to-text": changed(200),
      },
      {},
      [["core.bigFileThreshold", "1000"]],
    );
    expect(kindsOf(sectionOf(patch, "binary"))).toEqual(["delta", "delta"]);
    expect(sectionOf(patch, "text")).toContain("\n@@ -98,7 +98,7 @@\n");
    expect(sectionOf(patch, "mode")).toMatch(/new mode 100755\n$/);
  });

  // An older git reads the threshold with the rest of the config, and fails at once
  it.runIf(gitIs(50)).each(["-diff", "!diff"])(
    "answers under a refused core.bigFileThreshold where git does, of a file %s",
    async (attribute) => {
      const { dir, trees } = cases.kept(() => {
        const dir = committed({ ".gitattributes": "* " + attribute + "\n", a: nul, mode: nul });
        writeFileSync(`${dir}/a`, "b\0\n");
        const trees = [cases.git(dir, "rev-parse", "HEAD^{tree}")];
        cases.git(dir, "add", "a");
        trees.push(cases.git(dir, "write-tree"));
        cases.git(dir, "update-index", "--chmod=+x", "mode");
        trees.push(cases.git(dir, "write-tree"));
        appendFileSync(`${dir}/.git/config`, "[core]\n\tbigFileThreshold = x\n");
        return { dir, trees };
      });
      const answers: boolean[] = [];
      for (const sides of [{ from: trees[0]!, to: trees[1]! }, { from: trees[1]!, to: trees[2]! }, { to: INDEX }, {}]) {
        const asked = { ...sides, format: "patch", binary: true } as const;
        const git = await cases.diff(dir, asked);
        const ours = await cases.repository(dir).diff(asked);
        expect(ours === null, JSON.stringify(sides)).toBe(git === null);
        answers.push(ours !== null);
      }
      expect(answers[0]).toBe(true);
    },
  );

  // Git runs each half of such a change against no file, so that no size and no start decides either
  it.each([
    ["the diff attribute", "target", "-diff"],
    ["core.bigFileThreshold", "a".repeat(3000), "!diff"],
    ["its start", Buffer.alloc((16 << 20) + 1), "!diff"],
  ] as const)(
    "a file and a link of one content, each with its data where told binary by %s",
    async (_, same, attribute) => {
      const { dir, file, target } = cases.kept(() => {
        const dir = cases.init();
        cases.git(dir, "config", "core.bigFileThreshold", "1000");
        writeFileSync(`${dir}/.git/info/attributes`, `* ${attribute}\n`);
        const [file, target] = treesIn(cases, dir, { a: same }, { a: link(same) });
        return { dir, file: file!, target: target! };
      });
      for (const [from, to] of [
        [file, target],
        [target, file],
      ] as const) {
        expect(await patchOf(dir, { from, to })).toContain(
          same === "a".repeat(3000) ? "\n@@ " : "\nliteral " + same.length,
        );
      }
    },
  );

  it("changes no other format, and nothing where no file is binary", async () => {
    const dir = cases.kept(() => {
      const dir = committed({ a: nul, t: "1\n" });
      cases.git(dir, "config", "core.bigFileThreshold", "1"); // a text is binary to all but --binary
      cases.puts(dir, { a: "b\0\n", t: "22\n" });
      return dir;
    });
    const repository = cases.repository(dir);
    expect((await repository.diff({ format: "numstat", binary: true }))!.toString()).toBe("-\t-\ta\0-\t-\tt\0");
    for (const format of ["raw", "numstat", "hunks"] as const) {
      expect(await repository.diff({ format, binary: true })).toEqual(await repository.diff({ format }));
    }
    const text = cases.next(dir, (now) => {
      cases.git(now, "config", "--unset", "core.bigFileThreshold");
      cases.puts(now, { a: nul });
    });
    const [plain, binary] = [false, true].map((binary) =>
      cases.repository(text).diffSync({ format: "patch", binary })!.toString(),
    );
    expect(plain).toContain("\n-1\n+22\n");
    expect(binary).toBe(plain);
  });

  it("no answer where the blob of a binary file is replaced", async () => {
    const dir = cases.kept(() => {
      const dir = committed({ a: nul });
      const [old, other] = cases.blobs(dir, [nul, "b\0\n"]);
      writeFileSync(`${dir}/a`, "c\0\n");
      cases.git(dir, "add", "a");
      cases.git(dir, "replace", old!, other!);
      return dir;
    });
    const options = { to: INDEX, format: "patch", binary: true } as const;
    expect(await cases.repository(dir).diff(options)).toBeNull();
  });

  it("the work tree, as git stores it, the index, and what is not staged", async () => {
    const big = noise(3000);
    const dir = cases.kept(() => {
      const dir = committed({
        ".gitattributes": "*.crlf eol=crlf text -diff\n",
        "a.crlf": "1\n2\n",
        deleted: big,
        edited: big,
        mode: big,
        moved: noise(3000, 2),
        staged: big,
      });
      writeFileSync(`${dir}/staged`, spliced(big, 7, 1, "s"));
      cases.git(dir, "add", "staged");
      writeFileSync(`${dir}/a.crlf`, "1\r\n3\r\n");
      rmSync(`${dir}/deleted`);
      appendFileSync(`${dir}/edited`, "more");
      if (process.platform !== "win32") {
        chmodSync(`${dir}/mode`, 0o755);
      }
      appendFileSync(`${dir}/staged`, "unstaged");
      renameSync(`${dir}/moved`, `${dir}/moved-2`);
      appendFileSync(`${dir}/moved-2`, "more");
      return dir;
    });
    const work = await patchOf(dir);
    const index = await patchOf(dir, { to: INDEX });
    const unstaged = await patchOf(dir, { from: { index: true } });
    expect(kindsOf(index)).toEqual(["delta", "delta"]);
    expect(kindsOf(unstaged).length).toBeGreaterThan(kindsOf(index).length);
    const renamed = cases.repository(dir).diffSync({ untracked: true, renames: true, format: "patch", binary: true });
    expect(renamed!.toString("latin1")).toMatch(/rename to moved-2\nindex .*\nGIT binary patch\ndelta /);

    // On another clone of HEAD's files, whose store holds none of the new ones
    const head = {
      ".gitattributes": "*.crlf eol=crlf text -diff\n",
      "a.crlf": "1\n2\n",
      deleted: big,
      edited: big,
      mode: big,
      moved: noise(3000, 2),
      staged: big,
    };
    const now: Tree = {
      ".gitattributes": head[".gitattributes"],
      "a.crlf": "1\n3\n",
      edited: Buffer.concat([big, Buffer.from("more")]),
      mode: process.platform === "win32" ? big : program(big),
      staged: Buffer.concat([spliced(big, 7, 1, "s"), Buffer.from("unstaged")]),
    };
    expectApplied([], work, head, now);
    expectApplied([], index, head, { ...head, staged: spliced(big, 7, 1, "s") });
    const moved = Buffer.concat([noise(3000, 2), Buffer.from("more")]);
    expectApplied([], renamed!.toString("latin1"), head, { ...now, "moved-2": moved });
  });
});
