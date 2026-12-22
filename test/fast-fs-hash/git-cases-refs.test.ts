import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, FORMATS, GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";
import { MOUNTS, TestVolume } from "./_volume";

const cases = new GitCases("git-cases-refs", { logs: true });
const isWindows = process.platform === "win32";
const isMac = process.platform === "darwin";

afterAll(() => cases.clean());

const PREFIXES = ["refs/", "refs/heads", "refs/heads/", "refs/tags"];

/** A repository of two commits, and their ids. */
function twoCommits(...init: readonly string[]): { dir: string; one: string; two: string } {
  const dir = cases.init(...init);
  return { dir, one: cases.commit(dir), two: cases.commit(dir) };
}

/** {@link twoCommits}, in one pack, for the rows that only read it, or make their own of a copy. */
const made = (init: readonly string[]) =>
  cases.shared(`two commits ${init.join(" ")}`, () => {
    const repo = twoCommits(...init);
    cases.git(repo.dir, "repack", "-adq");
    return repo;
  });

const heads = (refs: readonly { name: string }[]) => refs.map((ref) => ref.name.replace("refs/heads/", ""));

describe.each(BOTH_FORMATS)("GitRepository's refs, %s", (_name, init) => {
  const isReftable = init.includes("--ref-format=reftable");

  it("follow a ref through its life: made, packed, moved, deleted, a folder's name taken, packed again", async () => {
    const { one, two } = made(init);
    const names = ["main", "a", "b", "b/c", "b/d", "e"];
    let dir = made(init).dir;
    const change = (by: (dir: string) => void) => {
      dir = cases.next(dir, by);
    };
    const update = (dir: string, lines: string) => cases.gitIn(dir, lines, "update-ref", "--stdin");
    const list = async () => heads(await cases.expectRefs(dir, names, [...PREFIXES, "refs/heads"]));

    change((dir) => {
      cases.git(dir, "commit", "-q", "--amend", "--allow-empty", "-m", "other");
      update(dir, ["a", "b/c", "b/d", "e"].map((name) => `create refs/heads/${name} ${one}\n`).join(""));
    });
    expect(await list()).toEqual(["a", "b/c", "b/d", "e", "main"]);
    change((dir) => void cases.git(dir, "pack-refs", "--all"));
    expect(await list()).toEqual(["a", "b/c", "b/d", "e", "main"]);
    change((dir) => void update(dir, `update refs/heads/a ${two}\ndelete refs/heads/b/c\n`));
    expect(await list()).toEqual(["a", "b/d", "e", "main"]);
    change((dir) => {
      update(dir, "delete refs/heads/b/d\n");
      update(dir, `create refs/heads/b ${two}\n`);
    });
    expect(await list()).toEqual(["a", "b", "e", "main"]);
    change((dir) => void cases.git(dir, "pack-refs", "--all", "--prune"));
    expect(await list()).toEqual(["a", "b", "e", "main"]);
    change((dir) => {
      update(dir, "delete refs/heads/b\n");
      update(dir, `create refs/heads/b/c ${one}\n`);
    });
    expect(await list()).toEqual(["a", "b/c", "e", "main"]);
  });

  it("follow symbolic ones: to another, to themselves, to nothing, out of refs/, one deleted beneath", async () => {
    const one = made(init).one;
    let dir = cases.next(made(init).dir, (dir) => {
      const link = (name: string, to: string) => cases.git(dir, "symbolic-ref", name, to);
      link("refs/heads/s1", "refs/heads/main");
      link("refs/heads/s2", "refs/heads/s1");
      link("refs/heads/self", "refs/heads/self");
      link("refs/heads/none", "refs/heads/nothing");
      link("refs/heads/tag", "refs/tags/t");
      link("refs/remotes/o/HEAD", "refs/remotes/o/main");
      link("TOP", "refs/heads/main");
      cases.git(dir, "tag", "-a", "-m", "t", "t", one);
    });
    const names = ["HEAD", "@", "s1", "s2", "self", "none", "tag", "TOP", "o", "o/HEAD", "t"];
    expect(heads(await cases.expectRefs(dir, names, [...PREFIXES, "refs/heads"]))).toEqual(["main", "s1", "s2", "tag"]);

    dir = cases.next(dir, (dir) => {
      cases.git(dir, "update-ref", "refs/remotes/o/main", one);
    });
    const remotes = await cases.expectRefs(dir, names, ["refs/remotes/o"]);
    expect(remotes).toEqual([
      { name: "refs/remotes/o/HEAD", oid: one, target: "refs/remotes/o/main" },
      { name: "refs/remotes/o/main", oid: one, target: null },
    ]);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "symbolic-ref", "-d", "refs/heads/s1");
    });
    expect(heads(await cases.expectRefs(dir, names, ["refs/heads"]))).toEqual(["main", "tag"]);
  });

  it("follow HEAD: detached, on a branch not born, on one deleted under it, on a ref that is no branch", async () => {
    const two = made(init).two;
    let dir = made(init).dir;
    const answers = [];
    for (const args of [
      ["checkout", "-q", "--detach"],
      ["symbolic-ref", "HEAD", "refs/heads/unborn"],
      ["symbolic-ref", "HEAD", "refs/heads/main"],
      ["update-ref", "--no-deref", "-d", "refs/heads/main"],
      ["update-ref", "refs/worktree/q", two],
      ["symbolic-ref", "HEAD", "refs/worktree/q"],
    ]) {
      dir = cases.next(dir, (dir) => {
        cases.git(dir, ...args);
      });
      await cases.expectRefs(dir, ["HEAD", "@", "main", "unborn"]);
      answers.push(cases.repository(dir).refsSync(["HEAD"])![0]);
    }
    expect(answers).toEqual([
      { name: "HEAD", oid: two, target: null },
      { name: "HEAD", oid: null, target: "refs/heads/unborn" },
      { name: "HEAD", oid: two, target: "refs/heads/main" },
      { name: "HEAD", oid: null, target: "refs/heads/main" },
      { name: "HEAD", oid: null, target: "refs/heads/main" },
      { name: "HEAD", oid: two, target: "refs/worktree/q" },
    ]);
  });

  it("find a name that is a ref of every kind in git's order, as each goes", async () => {
    const { one, two } = made(init);
    const kinds = ["refs/q", "refs/tags/q", "refs/heads/q", "refs/remotes/q", "refs/remotes/q2/HEAD"];
    let dir = cases.next(made(init).dir, (dir) => {
      const lines = kinds.map((name, i) => `create ${name} ${i % 2 ? one : two}\n`);
      cases.gitIn(dir, lines.join(""), "update-ref", "--stdin");
    });
    const found = [];
    for (const name of kinds) {
      await cases.expectRefs(dir, ["q", "q2", "tags/q", "heads/q", "remotes/q", "refs/q"]);
      found.push(cases.repository(dir).refsSync(["q"])![0]?.name ?? null);
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "update-ref", "-d", name);
      });
    }
    expect(found).toEqual([...kinds.slice(0, 4), null]);
  });

  it("read names that are long, or of every byte a ref may hold", async () => {
    const { one, two } = made(init);
    const long = `refs/heads/${`${"d".repeat(120)}/`.repeat(isWindows ? 1 : 3)}${"x".repeat(isWindows ? 20 : 120)}`;
    // What Windows keeps no file of is asked of the reftable alone
    const refused = isWindows && !isReftable ? `"<>|~^:?*[\\./@{` : "~^:?*[\\./@{";
    const bytes = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).filter((c) => !refused.includes(c));
    const every = `refs/heads/o${bytes.join("")}`;
    const names = [
      long,
      every,
      "refs/heads/a@b",
      "refs/heads/{x",
      "refs/heads/per%cent",
      "refs/heads/ünï",
      "refs/heads/@x",
    ];
    const loose = cases.next(made(init).dir, (dir) => {
      const lines = names.map((name, i) => `create ${name}\0${i % 2 ? one : two}\0`);
      cases.gitIn(dir, lines.join(""), "update-ref", "--stdin", "-z");
      cases.git(dir, "symbolic-ref", "refs/heads/link", long);
    });
    const asked = [...names, ...names.map((name) => name.slice("refs/heads/".length)), "link"];
    expect(await cases.expectRefs(loose, asked)).toHaveLength(9);
    const packed = cases.next(loose, (dir) => {
      cases.git(dir, "pack-refs", "--all");
    });
    expect(await cases.expectRefs(packed, asked)).toHaveLength(9);
  });

  it("find a full name below what each of git's rules puts before it, one missing beside it", async () => {
    const { one, two } = made(init);
    let dir = cases.next(made(init).dir, (dir) => {
      cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-full`, two);
    });
    const asked = ["refs/heads/none", "refs/heads/full", "refs/tags/none", "main"];
    for (const ref of ["refs/", "tags/refs/", "heads/refs/", "remotes/refs/"].map((at) => `refs/${at}heads/full`)) {
      for (const full of ref.startsWith("refs/remotes/") ? [ref, `${ref}/HEAD`] : [ref]) {
        const expectFull = async () => {
          for (const root of [dir, `${dir}-full`]) {
            await cases.expectRefs(root, asked);
            const found = cases.repository(root).refsSync(asked)!;
            expect(found.map((own) => own?.name ?? null)).toEqual([null, full, null, "refs/heads/main"]);
          }
        };
        dir = cases.next(dir, (dir) => {
          cases.git(dir, "update-ref", full, one);
        });
        await expectFull();
        dir = cases.next(dir, (dir) => {
          cases.git(dir, "pack-refs", "--all");
        });
        await expectFull();
        dir = cases.next(dir, (dir) => {
          cases.git(dir, "update-ref", "-d", full);
        });
        expect(cases.repository(dir).refsSync(["refs/heads/full"])).toEqual([null]);
      }
    }
  });

  it("keep those of each work tree apart, and find them from another by its name", async () => {
    const { trees, kinds, ids } = cases.nextOf(made(init), ({ dir, one, two }) => {
      const trees = [dir, `${dir}-l1`, `${dir}-l2`];
      for (const tree of trees.slice(1)) {
        cases.git(dir, "worktree", "add", "-q", "--detach", tree, one);
      }
      const owned = [
        ["refs/bisect/bad", "refs/worktree/w"],
        ["refs/bisect/bad", "refs/rewritten/r"], // the last one the main work tree lacks
        ["refs/worktree/w"],
      ];
      for (const [i, tree] of trees.entries()) {
        const oid = i === 1 ? one : two;
        const own = owned[i]!;
        cases.gitIn(tree, own.map((name) => `create ${name} ${oid}\n`).join(""), "update-ref", "--stdin");
      }
      const kinds = ["HEAD", "refs/bisect/bad", "refs/worktree/w", "refs/rewritten/r"];
      const ids = trees
        .slice(1)
        .map((tree) => cases.git(tree, "rev-parse", "--absolute-git-dir").replace(/.*[/\\]/, ""));
      return { trees, kinds, ids };
    });
    const from = ["", "main-worktree/", ...ids.map((id) => `worktrees/${id}/`), "worktrees/none/"];
    const names = from.flatMap((start) => kinds.map((kind) => start + kind));
    const lists = [];
    for (const tree of trees) {
      lists.push(
        (await cases.expectRefs(tree, names, [...kinds.slice(1), "refs/heads", "refs/"])).map((ref) => ref.name),
      );
      await cases.expectWorktrees(tree);
    }
    expect(lists).toEqual([
      ["refs/bisect/bad", "refs/heads/main", "refs/worktree/w"],
      ["refs/bisect/bad", "refs/heads/main", "refs/rewritten/r"],
      ["refs/heads/main", "refs/worktree/w"],
    ]);
  });
});

describe("GitRepository's refs where packed-refs is there but does not read", () => {
  const makers: [kind: string, make: (path: string) => void][] = [["a folder", (path) => mkdirSync(path)]];
  if (!isWindows) {
    makers.push(["a link to itself", (path) => symlinkSync("packed-refs", path)]);
  }
  if (!isWindows && process.getuid?.() !== 0) {
    makers.push(["unreadable (a pin: it failed so before)", (path) => writeFileSync(path, "", { mode: 0 })]);
  }
  it.each(makers)("fails as git wherever a lookup reaches it, %s, and answers where none does", async (_kind, make) => {
    const { dir, one } = cases.nextOf(made([]), ({ dir, one }) => {
      cases.git(dir, "pack-refs", "--all");
      cases.git(dir, "update-ref", "refs/heads/loose", one);
      rmSync(`${dir}/.git/packed-refs`);
      make(`${dir}/.git/packed-refs`);
      return { dir, one };
    });
    const repository = cases.repository(dir);
    // HEAD leads to main, packed: git dies reading the file, where ours is only git's to tell
    expect(await cases.ask(dir, ["rev-parse", "HEAD"])).toBeNull();
    expect(cases.failure).toMatch(/couldn't read .*packed-refs/);
    expect(repository.resolveSync(["HEAD", "main", "loose"])).toEqual([undefined, undefined, undefined]);
    expect(await cases.refList(dir, "")).toBeNull();
    expect(repository.refListSync()).toBeNull();
    await cases.expectChanges(dir);
    await cases.expectWorktrees(dir);
    // The difference GitRepository's class JSDoc leaves: a full name found loose answers, where git reads on and dies
    expect(await cases.ask(dir, ["rev-parse", "refs/heads/loose"])).toBeNull();
    expect(repository.resolveSync(["refs/heads/loose"])).toEqual([one]);
  });
});

describe.runIf(gitIs(45))("GitRepository's refs in a reftable", () => {
  it("read a table for each write, deletions over older ones, and files beside that are none", async () => {
    const { one, two } = made(["--ref-format=reftable"]);
    const writes = Array.from({ length: 24 }, (_, i) => {
      const oid = i % 2 ? one : two;
      const change = i % 3 === 2 ? `delete refs/heads/r${(i - 2) % 12}` : `update refs/heads/r${i % 12} ${oid}`;
      return `start\n${change}\ncommit\n`;
    });
    const env = { ...cases.env, GIT_TEST_REFTABLE_AUTOCOMPACTION: "false" };
    const { dir, code, tables } = cases.nextOf(made(["--ref-format=reftable"]).dir, (dir) => {
      const code = cases.askSync(dir, ["update-ref", "--stdin"], env, writes.join("")).code;
      const tables = readFileSync(`${dir}/.git/reftable/tables.list`, "utf8").split("\n");
      cases.puts(dir, { ".git/reftable/stray.ref": "junk", ".git/reftable/x.tmp": "junk" });
      return { dir, code, tables };
    });
    expect(code).toBe(0);
    expect(tables.length).toBeGreaterThan(20);

    const names = Array.from({ length: 13 }, (_, i) => `r${i}`);
    const before = await cases.expectRefs(dir, names, PREFIXES);
    const packed = cases.next(dir, (dir) => {
      cases.git(dir, "pack-refs", "--all");
    });
    expect(await cases.expectRefs(packed, names, PREFIXES)).toEqual(before);
    expect(heads(await cases.expectRefs(packed, names, ["refs/heads"]))).toEqual([
      "main",
      ...[1, 10, 4, 7].map((i) => `r${i}`),
    ]);
  });

  it.each([
    ["blocks of 256 bytes", ["blockSize=256", "restartInterval=2", "indexObjects=false"], 1500],
    ["blocks of 128 bytes, each name whole", ["blockSize=128", "restartInterval=1"], 200],
    ["the largest blocks", ["blockSize=16777215", "restartInterval=65535"], 200],
  ])("read %s", async (_name, options, count) => {
    const { one, two } = made(["--ref-format=reftable"]);
    const name = (i: number) => `refs/heads/d${i % 7}/b${i}`;
    const dir = cases.next(made(["--ref-format=reftable"]).dir, (dir) => {
      for (const option of options) {
        const [key, value] = option.split("=");
        cases.git(dir, "config", `reftable.${key}`, value!);
      }
      const lines = Array.from({ length: count }, (_, i) => `create ${name(i)} ${i % 2 ? one : two}\n`);
      cases.gitIn(dir, lines.join(""), "update-ref", "--stdin");
      cases.git(dir, "pack-refs", "--all");
    });

    const asked = [0, 1, count >> 1, count - 2, count - 1, count].map(name);
    expect(await cases.expectRefs(dir, asked, ["refs/heads/d3", "refs/"])).toHaveLength(count + 1);
  });

  it.runIf(gitIs(46))("read a repository whose refs moved from files to a reftable and back", async () => {
    let dir = cases.nextOf(made(["--ref-format=files"]), ({ dir, one }) => {
      cases.git(dir, "tag", "-a", "-m", "t", "t", one);
      cases.git(dir, "symbolic-ref", "refs/heads/link", "refs/heads/main");
      return dir;
    });
    const names = ["HEAD", "main", "t", "link"];
    const before = await cases.expectRefs(dir, names);
    expect(before).toHaveLength(3);
    for (const format of ["reftable", "files"]) {
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "refs", "migrate", `--ref-format=${format}`);
      });
      expect(existsSync(`${dir}/.git/reftable`)).toBe(format === "reftable");
      expect(await cases.expectRefs(dir, names)).toEqual(before);
    }
  });
});

describe("GitRepository's refs in files", () => {
  const FILES = FORMATS[0]![1];

  /** {@link made} with a tag `t` and a branch `b` of the first commit, all packed. */
  const tagged = (init: readonly string[]) =>
    cases.shared(`tagged ${init.join(" ")}`, () => {
      const { dir, one, two } = twoCommits(...init);
      cases.git(dir, "tag", "-a", "-m", "t", "t", one);
      cases.git(dir, "branch", "b", one);
      cases.git(dir, "pack-refs", "--all");
      return { dir, one, two, tag: cases.git(dir, "rev-parse", "t") };
    });

  it("read HEAD however it is written, where git takes it for one", async () => {
    const { dir, one } = cases.copied(made(FILES));
    const head = `${dir}/.git/HEAD`;
    const texts = [
      "ref: refs/heads/main",
      "ref: refs/heads/main  \n",
      "ref:refs/heads/main\n",
      one,
      `${one.toUpperCase()}\n`,
      `${one} x\n`,
      "ref: refs/heads/no.lock\n",
      "ref: refs/heads/a..b\n",
      "ref: refs/elsewhere\n",
      "ref: main\n",
      "",
      "x\n",
    ];
    const answers = [];
    for (const text of texts) {
      writeFileSync(head, text);
      await cases.keepAnswers(async () => {
        await cases.expectRefs(dir, ["HEAD", "main"], ["refs/heads/main"]);
        await cases.expectWorktrees(dir);
      });
      const answer = cases.repository(dir).refsSync(["HEAD"])?.[0];
      answers.push(answer ? (answer.target ?? answer.oid) : null);
    }
    expect(answers).toEqual([
      "refs/heads/main",
      "refs/heads/main",
      "refs/heads/main",
      one,
      one,
      one,
      null,
      null,
      "refs/elsewhere",
      null,
      null,
      null,
    ]);
  });

  it.skipIf(isWindows)("read a HEAD that is a link, to a branch and to none", async () => {
    const { dir, two } = cases.copied(made(FILES));
    for (const [to, oid] of [
      ["refs/heads/main", two],
      ["refs/heads/unborn", null],
    ] as const) {
      rmSync(`${dir}/.git/HEAD`);
      symlinkSync(to, `${dir}/.git/HEAD`);
      await cases.keepAnswers(async () => {
        await cases.expectRefs(dir, ["HEAD"]);
        await cases.expectWorktrees(dir);
      });
      expect(cases.repository(dir).refsSync(["HEAD"])).toEqual([{ name: "HEAD", oid, target: to }]);
    }
  });

  it("leave out what lies below refs/ and is none: locks, hidden files, bad names, empty folders, beside many", async () => {
    const { dir, many } = cases.nextOf(made(FILES), ({ dir, one }) => {
      cases.git(dir, "update-ref", "refs/heads/packed", one);
      cases.git(dir, "pack-refs", "--all", "--prune");
      const id = `${one}\n`;
      const many = Array.from({ length: 300 }, (_, i) => `refs/many/${"n".repeat(60)}${1000 + i}`);
      cases.puts(dir, Object.fromEntries(many.map((name) => [`.git/${name}`, id])));
      cases.puts(dir, {
        ".git/refs/heads/main.lock": id,
        ".git/refs/heads/.hidden": id,
        ".git/refs/heads/d.lock/y": id,
        ".git/refs/heads/a b": id,
        ".git/refs/heads/x~": "junk",
        ".git/refs/loose": id,
        ".git/refs/heads/in/kept": id,
      });
      mkdirSync(`${dir}/.git/refs/heads/e/f/g`, { recursive: true });
      mkdirSync(`${dir}/.git/refs/heads/packed/sub`, { recursive: true }); // over the packed one
      return { dir, many };
    });
    const names = ["main.lock", "d.lock/y", "loose", "refs/loose", "e", "a b", "in/kept", "packed", "packed/sub"];
    const listed = await cases.expectRefs(dir, names, ["refs/heads/", "refs/heads/e", "refs/loose", "refs/"]);
    expect(listed.map((ref) => ref.name)).toEqual([
      "refs/heads/in/kept",
      "refs/heads/main",
      "refs/heads/packed",
      "refs/loose",
      ...many,
    ]);
  });

  it.skipIf(!isMac || process.getuid?.() === 0)("list beside an empty folder the user may not read", async () => {
    const dir = cases.copied(made(FILES)).dir;
    const shut = `${dir}/.git/refs/heads/shut`;
    mkdirSync(shut, { mode: 0 });
    try {
      const listed = await cases.keepAnswers(() => cases.expectRefs(dir, ["main"]));
      expect(listed.map((ref) => ref.name)).toEqual(["refs/heads/main"]);
    } finally {
      chmodSync(shut, 0o755);
    }
  });

  it.skipIf(!MOUNTS)("are read of a volume mounted on an empty folder below refs/", async () => {
    const { dir, one } = cases.copied(made(FILES));
    const at = `${dir}/.git/refs/heads/volume`;
    mkdirSync(at);
    const volume = new TestVolume("git-cases-refs-volume");
    try {
      volume.create();
      const unmount = volume.mount(at);
      try {
        writeFileSync(`${at}/far`, `${one}\n`);
        const listed = await cases.keepAnswers(() => cases.expectRefs(dir, ["volume/far"]));
        expect(listed.map((ref) => ref.name)).toEqual(["refs/heads/main", "refs/heads/volume/far"]);
      } finally {
        unmount();
      }
    } finally {
      volume.clean();
    }
  });

  it("read a packed-refs cut at its last line end, with no header, or ids in capitals", async () => {
    const withTag = cases.nextOf(made(FILES), ({ dir, one }) => {
      cases.git(dir, "tag", "-a", "-m", "t", "t", one);
      cases.git(dir, "pack-refs", "--all");
      return dir;
    });
    const dir = cases.copied(withTag);
    const packed = readFileSync(`${dir}/.git/packed-refs`, "utf8");
    const sizes = [];
    for (const text of [
      packed.trimEnd(),
      packed.replace(/^#.*\n/, ""),
      packed.replace(/^[0-9a-f]+/gm, (id) => id.toUpperCase()),
    ]) {
      writeFileSync(`${dir}/.git/packed-refs`, text);
      const listed = await cases.keepAnswers(() => cases.expectRefs(dir, ["t", "main"]));
      sizes.push(listed.length);
    }
    expect(sizes).toEqual([0, 2, 2]);
  });

  it.each([["sha1"], ["sha256"]])(
    "read a packed-refs with a tab or a carriage return after the id, %s",
    async (format) => {
      const { dir, one, two, tag } = cases.copied(tagged([`--object-format=${format}`, ...FILES.slice(1)]));
      const packed = readFileSync(`${dir}/.git/packed-refs`, "utf8");
      for (const text of [packed, packed.replace(" sorted", "")]) {
        for (const blank of ["\t", "\r"]) {
          const asked = text.replace(/^([0-9a-f]+) /gm, `$1${blank}`);
          for (const written of [asked, text.replace(`${one} refs/heads/b`, `${one}${blank}refs/heads/b`)]) {
            writeFileSync(`${dir}/.git/packed-refs`, written);
            const listed = await cases.keepAnswers(() =>
              cases.expectRefs(dir, ["t", "main", "b", "none", "HEAD"], ["refs/tags/", "refs/"]),
            );
            expect(listed.map((ref) => [ref.name, ref.oid])).toEqual([
              ["refs/heads/b", one],
              ["refs/heads/main", two],
              ["refs/tags/t", tag],
            ]);
            expect(await cases.repository(dir).refList()).toEqual(listed);
          }
        }
      }
    },
  );

  it("read a packed-refs rewritten while loose ones stay, a tag's commit beside it", async () => {
    const { one, two } = made(FILES);
    const dir = cases.next(made(FILES).dir, (dir) => {
      cases.git(dir, "tag", "-a", "-m", "t", "t", one);
      cases.git(dir, "pack-refs", "--all");
      cases.git(dir, "update-ref", "refs/tags/light", one);
      cases.git(dir, "update-ref", "refs/heads/main", one);
    });
    expect(readFileSync(`${dir}/.git/packed-refs`, "utf8")).toContain(`\n^${one}\n`);
    expect(readdirSync(`${dir}/.git/refs/tags`)).toEqual(["light"]);
    const before = await cases.expectRefs(dir, ["t", "light", "main", "HEAD"]);
    expect(before.map((ref) => ref.oid)).not.toContain(two);
    const without = cases.next(dir, (dir) => unlinkSync(`${dir}/.git/refs/heads/main`));
    expect((await cases.expectRefs(without, ["t", "light", "main", "HEAD"])).map((ref) => ref.oid)).toContain(two);
  });

  it.each([
    ["refs/heads/z", "refs/tags/t", "refs/tags/refs/heads/x", "refs/heads/a", "refs/heads/refs/heads/x"],
    ["refs/remotes/o/m", "refs/tags/t", "refs/tags/refs/heads/x", "refs/heads/refs/heads/x", "refs/heads/b"],
    ["refs/heads/b", "refs/tags/t", "refs/tags/refs/heads/x", "refs/heads/a", "refs/heads/z", "refs/remotes/o/m"],
  ])(
    "find a full name's ref in a packed-refs out of order that says it is sorted, as git's search does: %s, …",
    async (...names) => {
      const { dir, one } = cases.nextOf(made(FILES), ({ dir, one }) => {
        const lines = names.map((name) => `${one} ${name}\n`).join("");
        writeFileSync(`${dir}/.git/packed-refs`, `# pack-refs with: peeled fully-peeled sorted \n${lines}`);
        return { dir, one };
      });
      await cases.expectRefs(dir, ["refs/heads/x", "refs/heads/a", "refs/heads/z", "refs/tags/t"], []);
      expect(cases.repository(dir).refsSync(["refs/heads/x"])?.[0]?.oid).toBe(one); // git finds a ref of it below
    },
  );

  it("answer as git across rewrites of packed-refs in place, a repository kept across", async () => {
    const { dir, one } = cases.copied(made(FILES));
    const kept = cases.repository(dir);
    const asked = ["refs/heads/x", "refs/heads/a", "refs/heads/z", "refs/tags/t"];
    const names = ["refs/heads/z", "refs/tags/t", "refs/tags/refs/heads/x", "refs/heads/a", "refs/heads/refs/heads/x"];
    const text = (order: readonly string[]) =>
      `# pack-refs with: peeled fully-peeled sorted \n${order.map((name) => `${one} ${name}\n`).join("")}`;
    for (const order of [[...names].sort(), names, [...names].sort(), names]) {
      writeFileSync(`${dir}/.git/packed-refs`, text(order)); // in place, the same size each time
      await cases.keepAnswers(() => cases.expectRefs(dir, asked, []));
      expect(kept.refsSync(asked), order.join(" ")).toEqual(cases.repository(dir).refsSync(asked));
    }
  });

  it("find the refs packed-refs holds outside refs/, first, last or out of order, but for FETCH_HEAD and MERGE_HEAD", async () => {
    const withB = cases.next(made(FILES), ({ dir, two }) => {
      cases.git(dir, "branch", "b");
      cases.git(dir, "config", "branch.b.remote", ".");
      cases.git(dir, "config", "branch.b.merge", "refs/heads/main");
      writeFileSync(`${dir}/.git/refs/x`, `${two}\n`); // refs/x found loose before packed-refs is read
    });
    const { dir, one } = cases.copied(withB);
    const outside = ["A-B", "FETCH_HEAD", "FOO", "FOO/BAR", "FOO_HEAD", "Foo", "HEAD2", "MERGE_HEAD", "ORIG_HEAD"];
    const names = [...outside, "foo", "foo/bar", "main", "refs", "x", "zzz"];
    const asked = [...names, "heads/main", "refs/heads/main", "t"];
    const sorted = "# pack-refs with: peeled fully-peeled sorted \n";
    const text = (header: string, order: readonly string[]) =>
      header + order.map((name) => `${one} ${name}\n`).join("");
    for (const packed of [
      text(sorted, [...names, "refs/tags/t"].sort()), // first and last outside
      text(sorted, ["FOO", "refs/tags/t"]), // first alone
      text(sorted, ["refs/tags/t", "x", "zzz"]), // last alone
      text("# pack-refs with: peeled \n", ["refs/tags/t", "FOO", "main", "refs/tags/u"]), // not sorted: git sorts it
      text("", ["refs/tags/t", "x", "refs/tags/u"]), // no header: not sorted either
    ]) {
      writeFileSync(`${dir}/.git/packed-refs`, packed);
      await cases.keepAnswers(async () => {
        await cases.expectRefs(dir, asked, []);
        await cases.expectRevisions(dir, [...asked, "b@{u}", "b@{u}@{0}"]);
      });
    }
    writeFileSync(`${dir}/.git/packed-refs`, text(sorted, ["main", "refs/tags/t"]));
    expect(cases.repository(dir).refsSync(["main"])?.[0]?.name).toBe("main"); // before refs/heads/main
    // A difference left (GitRepository's class JSDoc): a file wrongly called sorted, the name neither first nor last.
    writeFileSync(`${dir}/.git/packed-refs`, text(sorted, ["refs/heads/a", "FOO", "refs/tags/t"]));
    const found = await cases.keepAnswers(() => cases.ask(dir, ["rev-parse", "--verify", "FOO"]));
    expect(found?.toString().trimEnd()).toBe(one); // git's search meets it in the middle
    expect(cases.repository(dir).refsSync(["FOO"])).toEqual([null]); // not searched: nothing outside refs/ at the ends
  });

  it.each([
    [
      "a header git does not know and a last line with no end",
      (id: string) => `# pack-refs with: zzz\n${id} refs/heads/p\nbad`,
    ],
    [
      "a last line that is no ref",
      (id: string) => `# pack-refs with: peeled fully-peeled sorted \n${id} refs/heads/p\nxyz\n`,
    ],
  ])("fail with git on a damaged packed-refs read for the names asked, with %s", async (_name, packed) => {
    const { dir, two } = cases.nextOf(made(FILES), ({ dir, two }) => {
      writeFileSync(`${dir}/.git/packed-refs`, packed(two));
      return { dir, two };
    });
    for (const name of ["main", "heads/main", "p", "refs/heads/p", "FOO", "t"]) {
      await cases.expectRefs(dir, [name], []); // packed-refs is read before any answer: null, git dies
    }
    // The one difference left (GitRepository's class JSDoc): a name found loose before packed-refs is read answers,
    // where git goes on through its other rules to warn of an ambiguous one, reads packed-refs and dies.
    for (const name of ["HEAD", "refs/heads/main"]) {
      expect(await cases.ask(dir, ["rev-parse", "--verify", "-q", name]), name).toBeNull();
      expect(
        cases
          .repository(dir)
          .refsSync([name])
          ?.map((ref) => ref?.oid),
        name,
      ).toEqual([two]);
    }
  });

  // Our answer alone: git waits on a FIFO for an end, which a writer holding it never gives
  it.skipIf(isWindows).each([
    ["no writer", undefined],
    ["a writer that wrote nothing yet", ""],
    ["a writer that wrote an id", "main"],
    ["a writer that wrote a ref: and more than one window of whitespace", `ref: refs/heads/main${" ".repeat(6000)}`],
  ])("fails a ref whose own file is a FIFO with %s, and lists the others", (_name, text) => {
    const { dir, two: id } = cases.copied(made(FILES));
    const fifo = `${dir}/.git/refs/heads/f`;
    execFileSync("mkfifo", [fifo]);
    const writer = text === undefined ? undefined : openSync(fifo, "r+"); // held open: a read finds what was written
    try {
      if (writer !== undefined && text) {
        writeSync(writer, text === "main" ? `${id}\n` : text); // below macOS's 8 KiB of a FIFO
      }
      const repository = cases.repository(dir);
      expect(repository.refsSync(["refs/heads/f"])).toBeNull();
      expect(repository.resolveSync(["f", "main"])).toEqual([undefined, id]);
      expect(repository.refListSync()?.map((ref) => ref.name)).toEqual(["refs/heads/main"]);
    } finally {
      if (writer !== undefined) {
        closeSync(writer);
      }
      rmSync(fifo);
    }
  });
});

describe("ref names in other letters", () => {
  it("are listed and resolved by what the refs folder's file system finds, whatever core.ignoreCase says", async () => {
    const kept = cases.nextOf(made([]), (was) => {
      cases.git(was.dir, "branch", "sub/x");
      return was.dir;
    });
    const dir = cases.copied(kept);
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    const sources: Readonly<Record<string, () => GitCases["env"]>> = {
      unset: () => cases.env,
      "file true": () => (writeFileSync(`${dir}/.git/config`, `${own}[core]\nignoreCase = true\n`), cases.env),
      "file false": () => (writeFileSync(`${dir}/.git/config`, `${own}[core]\nignoreCase = false\n`), cases.env),
      "-c true": () => ({ ...cases.env, GIT_CONFIG_PARAMETERS: "'core.ignorecase'='true'" }),
      "-c false": () => ({ ...cases.env, GIT_CONFIG_PARAMETERS: "'core.ignorecase'='false'" }),
      "GIT_CONFIG_COUNT false": () => ({
        ...cases.env,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.ignoreCase",
        GIT_CONFIG_VALUE_0: "false",
      }),
    };
    for (const [name, set] of Object.entries(sources)) {
      writeFileSync(`${dir}/.git/config`, own);
      const env = set();
      const repository = cases.repository(dir, env);
      for (const prefix of ["refs/heads/Sub/", "refs/heads/MAIN", "refs/heads/sub/", "refs/heads/main"]) {
        const listed = await cases.keepAnswers(() => cases.refList(dir, prefix, env));
        expect(repository.refListSync({ prefix }), `${name}: ${prefix}`).toEqual(listed);
      }
      for (const asked of ["refs/heads/MAIN", "Sub/x", "sub/x"]) {
        const said = await cases.keepAnswers(() => cases.ask(dir, ["rev-parse", "-q", "--verify", asked], env));
        expect(repository.resolveSync([asked]), `${name}: ${asked}`).toEqual([said?.toString().trim() || null]);
      }
    }
    writeFileSync(`${dir}/.git/config`, own);
  });
});
