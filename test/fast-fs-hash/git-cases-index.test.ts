import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { deflateSync } from "node:zlib";

import type { GitFileStatus } from "fast-fs-hash";
import { GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, GitCases, INDEX } from "./_git-cases";
import { setFirstIndexedSize, setIndexedStage } from "./_git-index";
import { gitIs } from "./_git-version";
import { IN_ONE_TICK } from "./_in-one-tick";

const cases = new GitCases("git-cases-index");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

const PACKAGE = join(import.meta.dirname, "../../packages/fast-fs-hash/dist/index.cjs");
const PAST = new Date(1e12);

/** Everything the index alone tells: its names, its entries git compares with nothing, its changes since HEAD. */
async function expectIndex(dir: string): Promise<void> {
  await Promise.all([
    cases.expectTracked(dir),
    cases.expectUnchecked(dir),
    cases.expectUntracked(dir),
    cases.expectChanges(dir),
    cases.expectDiff(dir, { from: cases.git(dir, "rev-parse", "HEAD"), to: INDEX }),
    cases.expectDiff(dir, {}),
  ]);
}

/** What `start` makes, changed by the first `count` of `steps`: a kept fixture for each count, all of it made anew,
 *  where a copy will not do. git's shared index and its untracked cache hold stats no copy makes its own. */
function stepped<T>(start: () => T, steps: readonly ((made: T) => void)[]): (count: number) => T {
  return (count) =>
    cases.kept(() => {
      const made = start();
      steps.slice(0, count).forEach((step) => step(made));
      return made;
    });
}

describe.each([
  ["a full index", "--no-sparse-index"],
  ["a sparse index", "--sparse-index"],
])("GitRepository in a sparse checkout, %s", (_name, kind) => {
  const isSparse = kind === "--sparse-index";

  /** The cone holds `in` and what lies at the top; `out` and `far` are each one entry of a sparse index. */
  function sparse(): string {
    const text = "1\n";
    const dir = cases.repo({
      top: text,
      "in/a": text,
      "in/s/b": text,
      "out/a": text,
      "out/s/b": text,
      "out/s/t/c": text,
      "far/z": text,
    });
    cases.git(dir, "sparse-checkout", "set", "--cone", kind, "in");
    expect(cases.git(dir, "ls-files", "--sparse", "far", "out").split("\n")).toEqual(
      isSparse ? ["far/", "out/"] : ["far/z", "out/a", "out/s/b", "out/s/t/c"],
    );
    return dir;
  }

  it("never calls a file written by hand outside the cone clean: changed, new, put back, or gone", async () => {
    let dir = cases.kept(sparse);
    const inside = { top: "clean", "in/a": "clean", "in/s/b": "clean" } as const;
    await cases.expectStates(dir, {
      ...inside,
      "out/a": "clean",
      "out/s/b": "clean",
      "out/s/t/c": "clean",
      "far/z": "clean",
      "out/gone": "absent",
      "out/s/gone": "absent",
      "out/s": "tracked",
      out: "tracked",
    });
    await expectIndex(dir);
    await Promise.all(
      [["out"], ["out/s"], ["far/", "in/a"], ["out/s/t/c", "top"], ["o"]].map(async (folders) => {
        await cases.expectTracked(dir, { folders });
        await cases.expectChanges(dir, folders);
      }),
    );

    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { "in/a": "2\n", "out/a": "2\n", "out/s/new": "x\n", "out/n.log": "x\n" });
      cases.puts(dir, { ".git/info/exclude": "*.log\n" });
    });
    const after = {
      ...inside,
      "in/a": "modified",
      "out/a": "modified",
      "out/s/b": "clean",
      "out/s/new": "untracked",
      "out/n.log": "ignored",
      "far/z": "clean",
      "out/a/below": "absent", // through a file
    } as const;
    await cases.expectStates(dir, after, { ignored: true });
    await expectIndex(dir);
    expect(await cases.expectUnchecked(dir)).toEqual(["far/z", "out/s/b", "out/s/t/c"]);
    await Promise.all(
      [["out"], ["out/s"], ["far/", "in/a"], ["out/s/t/c", "top"]].map(async (folders) => {
        await cases.expectTracked(dir, { folders });
        await cases.expectChanges(dir, folders);
        await cases.expectUntracked(dir, folders);
      }),
    );

    // git expands the whole index as it reads it while a folder outside the cone is on disk;
    // the file keeps far/ as one entry.
    expect(cases.git(dir, "-c", "sparse.expectFilesOutsideOfPatterns=true", "ls-files", "--sparse", "far")).toBe(
      isSparse ? "far/" : "far/z",
    );

    dir = cases.next(dir, (dir) => cases.puts(dir, { "far/z": "1\n" }));
    await cases.expectStates(dir, after, { ignored: true });
    dir = cases.next(dir, (dir) => {
      // Put back as it was: git diff saves the index without the marks of the files on disk.
      cases.git(dir, "diff");
      cases.git(dir, "config", "sparse.expectFilesOutsideOfPatterns", "true");
      cases.git(dir, "update-index", "--skip-worktree", "out/a", "far/z");
    });
    await cases.expectStates(dir, { ...after, "out/a": "clean" }, { ignored: true });
    await expectIndex(dir);
  });

  it("lists folders outside the cone that hold one same tree, each under its own name", async () => {
    const text = "1\n";
    const files = { "in/a": text, "out/s/b": text, "out/t/b": text, "far/s/b": text, "far/t/b": text };
    const dir = cases.keptRepo(files, (dir) => {
      cases.git(dir, "sparse-checkout", "set", "--cone", kind, "in");
    });
    expect(cases.git(dir, "rev-parse", "HEAD:out")).toBe(cases.git(dir, "rev-parse", "HEAD:far"));
    await expectIndex(dir);
    await Promise.all(
      [["out"], ["far/t"], ["out/s", "far/s/b"]].map((folders) => cases.expectTracked(dir, { folders })),
    );
  });

  it("tells what is staged outside the cone: a new file, one meant to be added, a conflict, one removed", async () => {
    let dir = cases.kept(() => {
      const dir = sparse();
      cases.puts(dir, { "out/new": "9\n" });
      cases.git(dir, "add", "--sparse", "out/new");
      return dir;
    });
    const from = cases.git(dir, "rev-parse", "HEAD");
    await cases.expectStates(dir, { "out/new": "clean", "out/a": "clean", "in/a": "clean" });
    expect(await cases.expectDiff(dir, { from, to: INDEX, format: "name-status" })).toBe("A\0out/new\0");

    dir = cases.next(dir, (dir) => {
      cases.git(dir, "reset", "-q");
      cases.git(dir, "add", "--sparse", "-N", "out/new");
    });
    await cases.expectStates(dir, { "out/new": "added", "out/a": "clean" });
    await expectIndex(dir);
    dir = cases.next(dir, (dir) => unlinkSync(`${dir}/out/new`));
    await cases.expectStates(dir, { "out/new": "deleted" });
    expect(await cases.expectDiff(dir, { from, to: INDEX })).toBe("");

    dir = cases.next(dir, (dir) => {
      cases.git(dir, "reset", "-q");
      const other = cases.blob(dir, "o\n");
      const stages = [1, 2].map((stage) => `100644 ${other} ${stage}\tfar/z\n`).join("");
      cases.gitIn(dir, `0 ${"0".repeat(40)}\tfar/z\n${stages}`, "update-index", "--index-info");
    });
    await cases.expectStates(dir, { "far/z": "unmerged" });
    await expectIndex(dir);
    expect(await cases.expectDiff(dir, { from, to: INDEX, format: "name-status" })).toBe("U\0far/z\0");

    dir = cases.next(dir, (dir) => {
      cases.git(dir, "read-tree", "HEAD");
      cases.git(dir, "rm", "-q", "--sparse", "--cached", "out/s/b");
    });
    await expectIndex(dir);
    expect(await cases.expectDiff(dir, { from, to: INDEX, format: "name-status" })).toBe("D\0out/s/b\0");
  });

  it("compares the index with trees that changed on both sides of the cone, in folders too", async () => {
    const { dir, old } = cases.kept(() => {
      const dir = sparse();
      const old = cases.git(dir, "rev-parse", "HEAD");
      cases.git(dir, "checkout", "-q", "-b", "other");
      cases.puts(dir, { "out/a": "2\n" });
      cases.git(dir, "add", "--sparse", "out/a");
      cases.git(dir, "mv", "--sparse", "in/a", "in/moved");
      cases.git(dir, "commit", "-q", "-m", "2");
      return { dir, old };
    });
    const folders = [undefined, ["out"], ["out/s/"], ["in"], ["far", "out/a"], ["out/s/t/c"]];
    const lists = await Promise.all(
      folders.map((asked) => cases.expectDiff(dir, { from: old, to: INDEX, folders: asked, format: "name-status" })),
    );
    await Promise.all(
      folders.map((asked) => cases.expectDiff(dir, { from: old, to: INDEX, folders: asked, renames: true })),
    );
    expect(lists).toEqual([
      "D\0in/a\0A\0in/moved\0M\0out/a\0",
      "M\0out/a\0",
      "",
      "D\0in/a\0A\0in/moved\0",
      "M\0out/a\0",
      "",
    ]);
  });
});

describe.each(BOTH_FORMATS)("GitRepository and a sparse index, %s", (_name, init) => {
  /** The cone holds `p/in`: `p/a` and `p/z`, at its sides, and `far` are one entry each. */
  function sparse(kind: "repo" | "looseRepo" = "repo"): string {
    const names = ["top", "far/z", "p/f", "p/a/1", "p/a/b/2", "p/in/x", "p/z/3"];
    const dir = cases[kind](Object.fromEntries(names.map((name) => [name, `${name}\n`])), ...init);
    cases.git(dir, "sparse-checkout", "set", "--cone", "--sparse-index", "p/in");
    expect(cases.git(dir, "ls-files", "--sparse").split("\n")).toEqual([
      "far/",
      "p/a/",
      "p/f",
      "p/in/x",
      "p/z/",
      "top",
    ]);
    return dir;
  }

  it("expands a folder that comes first or last in another one, and one in one that is on disk", async () => {
    let dir = cases.kept(sparse);
    expect(await cases.expectTracked(dir)).toEqual(["far/z", "p/a/1", "p/a/b/2", "p/f", "p/in/x", "p/z/3", "top"]);
    dir = cases.next(dir, (dir) => cases.puts(dir, { "p/in/new": "", "p/new": "", "q/new": "" }));
    await expectIndex(dir);

    dir = cases.next(dir, (dir) => cases.puts(dir, { "p/a/1": "1\n", "p/a/new": "", "p/a/c/new": "" }));
    await cases.expectStates(dir, {
      "p/a/1": "modified",
      "p/a/b/2": "clean",
      "p/a/b": "tracked",
      "p/a/new": "untracked",
    });
    await expectIndex(dir);
    dir = cases.next(dir, (dir) => {
      rmSync(`${dir}/p/a`, { recursive: true });
      mkdirSync(`${dir}/p/a`);
    });
    await expectIndex(dir);
  });

  it.skipIf(isWindows)("takes a file, or a link to a folder of the same names, in place of a folder", async () => {
    let dir = cases.kept(() => {
      const dir = sparse();
      cases.puts(dir, { far: "x\n", "p/z": "x\n" });
      return dir;
    });
    await cases.expectStates(dir, { far: "untracked", "far/z": "clean", "p/z": "untracked", "p/z/3": "clean" });
    await expectIndex(dir);
    dir = cases.next(dir, (dir) => {
      unlinkSync(`${dir}/far`);
      cases.puts(dir, { "p/in/z": "far/z\n" });
      symlinkSync("p/in", `${dir}/far`);
    });
    await cases.expectStates(dir, { "far/z": "deleted", "p/z/3": "clean" });
    await expectIndex(dir);
  });

  it("answers where the trees can be read alone, replaced or not", async () => {
    let dir = cases.kept(() => {
      const dir = sparse("looseRepo");
      const other = cases.gitIn(dir, `100644 blob ${cases.blob(dir, "o\n")}\tother\n`, "mktree");
      cases.git(dir, "replace", cases.git(dir, "rev-parse", "HEAD:far"), other);
      return dir;
    });
    const out = cases.git(dir, "rev-parse", "HEAD:far");
    const all = (env = cases.env) => {
      const repository = cases.repository(dir, env);
      return [repository.trackedSync()?.toString() ?? null, ...repository.statusSync([`${dir}/far/z`, `${dir}/top`])];
    };
    const names = "far/z\0p/a/1\0p/a/b/2\0p/f\0p/in/x\0p/z/3\0top\0";
    const replaced = await cases.expectTracked(dir);
    expect(replaced).toEqual(["far/other", ...names.split("\0").slice(1, -1)]);
    expect(all()).toEqual([`${replaced.join("\0")}\0`, "absent", "clean"]); // far/z: no entry in the tree replaced
    expect(all({ ...cases.env, GIT_NO_REPLACE_OBJECTS: "1" })).toEqual([names, "clean", "clean"]);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "replace", "-d", out);
    });
    expect(await cases.ask(dir, ["ls-files"], { ...cases.env, GIT_REPLACE_REF_BASE: "refs/other/" })).not.toBeNull();
    expect(all({ ...cases.env, GIT_REPLACE_REF_BASE: "refs/other/" })).toEqual([names, "clean", "clean"]);
    expect(all({ ...cases.env, GIT_REPLACE_REF_BASE: "refs/other" })).toEqual([null, "unknown", "clean"]);
    expect(all()).toEqual([names, "clean", "clean"]);
    // replaced by a blob: ensure_full_index's read_tree_at fails unheeded, ending the folder (git not asked: a sparse
    // index git reads so is near its crash)
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "replace", "-f", out, cases.blob(dir, "b\n"));
    });
    expect(cases.repository(dir).trackedSync()?.toString()).toBe(names.slice("far/z\0".length));
    // the same in a folder of one: the walk of that entry ends there, what it read before staying
    const inner = cases.git(dir, "rev-parse", "HEAD:p/a/b");
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "replace", "-d", out);
      cases.git(dir, "replace", "-f", inner, cases.blob(dir, "b\n"));
    });
    expect(cases.repository(dir).trackedSync()?.toString()).toBe(names.replace("p/a/b/2\0", ""));

    dir = cases.next(dir, (dir) => {
      cases.git(dir, "replace", "-d", inner);
      rmSync(`${dir}/.git/objects/${out.slice(0, 2)}/${out.slice(2)}`, { force: true });
    });
    // a tree the index names that is gone is damage, where git lists the rest, its error on stderr alone
    const damaged = expect.objectContaining({ code: "EDAMAGED", object: out });
    expect(() => cases.repository(dir).trackedSync()).toThrow(damaged);
    expect(() => cases.repository(dir).statusSync([`${dir}/far/z`])).toThrow(damaged);
    expect(await cases.expectTracked(dir, { folders: ["p"] })).toEqual(["p/a/1", "p/a/b/2", "p/f", "p/in/x", "p/z/3"]);
    const paths = ["p/a/1", "p/a/b/2"].map((name) => `${dir}/${name}`);
    expect(cases.repository(dir).statusSync(paths)).toEqual(["clean", "clean"]);
  });

  it("ends at a folder whose tree is replaced by one that holds it twice", async () => {
    const dir = cases.kept(() => {
      const dir = sparse();
      const far = cases.git(dir, "rev-parse", "HEAD:far");
      const twice = cases.gitIn(dir, `040000 tree ${far}\tx\n040000 tree ${far}\ty\n`, "mktree");
      cases.git(dir, "update-ref", `refs/replace/${far}`, twice);
      return dir;
    });
    // git lists the rest and says so on stderr alone. A process of its own: a walk without an end takes all memory too
    const code = `const { GitRepository } = require(${JSON.stringify(PACKAGE)});
      console.log(JSON.stringify(new GitRepository({ root: process.argv[1] }).trackedSync()?.toString()));`;
    const child = { env: cases.env, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" } as const;
    const rest = "p/a/1\0p/a/b/2\0p/f\0p/in/x\0p/z/3\0top\0";
    expect(spawnSync(process.execPath, ["-e", code, dir], child).stdout).toBe(`${JSON.stringify(rest)}\n`);
    expect(await cases.expectTracked(dir)).toEqual(rest.split("\0").slice(0, -1));
  });

  it("answers under replaced objects, opening a folder held as one entry or not", async () => {
    let dir = cases.kept(() => {
      const dir = sparse();
      cases.git(dir, "replace", "HEAD", cases.git(dir, "commit-tree", "-m", "other", "HEAD^{tree}"));
      cases.puts(dir, { "p/in/new": "", new: "" });
      return dir;
    });
    await cases.expectUntracked(dir);
    expect(await cases.expectTracked(dir, { folders: ["p/in", "top"] })).toEqual(["p/in/x", "top"]);
    await cases.expectStates(dir, { "p/in/x": "clean", "p/in/new": "untracked", top: "clean" });

    dir = cases.next(dir, (dir) => cases.puts(dir, { "p/a/new": "" }));
    expect((await cases.expectUntracked(dir))[0]).toContain("p/a/new");
    expect(await cases.expectTracked(dir, { folders: ["p/a"] })).toEqual(["p/a/1", "p/a/b/2"]);
  });

  describe("of the same trees", () => {
    const pair = () =>
      cases.shared(`of the same trees ${init.join(" ")}`, () => {
        const names = ["top", "in/x", "a/1", "a/b/2", "a/b/c/3", "z/1"];
        const files = Object.fromEntries(names.map((name) => [name, `${name}\n`]));
        const dir = cases.repo(files, ...init);
        const plain = cases.repo(files, ...init);
        cases.git(dir, "sparse-checkout", "set", "--cone", "--sparse-index", "in");
        cases.puts(plain, { "a/b/c/3": "changed\n" });
        cases.git(plain, "add", "a/b/c/3");
        return { dir, plain };
      });

    it.each([
      [-1, ["in/x", "top"]],
      [0, ["a/1", "in/x", "top", "z/1"]],
      [2, ["a/1", "a/b/2", "a/b/c/3", "in/x", "top", "z/1"]],
      [3, ["a/1", "a/b/2", "a/b/c/3", "in/x", "top", "z/1"]],
    ])("reads trees as deep as core.maxTreeDepth %i has git read them", async (depth, listed) => {
      const { dir, plain } = cases.next(pair(), ({ dir, plain }) => {
        for (const root of [dir, plain]) {
          cases.git(root, "config", "core.maxTreeDepth", String(depth));
        }
      });
      // ls-files ends a folder held as one entry at a tree too deep; diff and ls-tree fail, a/b/c being 3 below the top
      expect(await cases.expectTracked(dir)).toEqual(listed);
      expect(await cases.expectDiff(plain, { from: "HEAD", to: { index: true } })).toEqual(
        depth < 3 ? null : expect.any(String),
      );
      const said = await cases.ask(plain, ["ls-tree", "-r", "-z", "HEAD"]);
      // ls-tree says so by an exit code of 1
      expect(cases.repository(plain).treeSync("HEAD", { recursive: true })?.toString()).toBe(
        depth < 3 ? undefined : said?.toString(),
      );
    });
  });

  it.each(["gone", "damaged", "damaged at its start"])(
    "throws GitRepositoryDamagedError for a folder whose tree is %s, and answers of those beside it alone",
    async (kind) => {
      const names = ["far/a/1", "far/b/2", "far/z", "in/x"];
      const { dir, tree } = cases.kept(() => {
        const dir = cases.looseRepo(Object.fromEntries(names.map((name) => [name, `${name}\n`])), ...init);
        cases.git(dir, "sparse-checkout", "set", "--cone", "--sparse-index", "in");
        const tree = cases.git(dir, "rev-parse", "HEAD:far/b");
        const loose = `${dir}/.git/objects/${tree.slice(0, 2)}/${tree.slice(2)}`;
        rmSync(loose);
        if (kind !== "gone") {
          const file = Buffer.concat([Buffer.from("100644 1\0"), Buffer.alloc(tree.length / 2, 1)]);
          const bytes = Buffer.concat([...(kind === "damaged" ? [file] : []), Buffer.from("100644 2")]);
          writeFileSync(loose, deflateSync(Buffer.concat([Buffer.from(`tree ${bytes.length}\0`), bytes])));
        }
        return { dir, tree };
      });
      const repository = cases.repository(dir);
      const damaged = expect.objectContaining({ code: "EDAMAGED", object: tree });
      const paths = [...names, "far/b/1", "far/b"].map((name) => `${dir}/${name}`);
      expect(() => repository.statusSync(paths)).toThrow(damaged);
      // git ends the folder held as one entry at a tree that is not there, and fails at one damaged
      expect(() => repository.trackedSync()).toThrow(damaged);
      expect((await cases.ask(dir, ["ls-files"])) === null).toBe(kind !== "gone");
      // Unlike git (named on tracked), which reads all of far and ends it at far/b or fails, we read only the
      // trees on the way to a name asked
      expect(repository.trackedSync({ pathspecs: ["far/z"] })?.toString()).toBe("far/z\0");
      expect(repository.trackedSync({ folders: ["far/z"] })?.toString()).toBe("far/z\0");
      const before = (await cases.ask(dir, ["ls-files", "-z", "--", "far/a", "in"]))?.toString() ?? null;
      expect(before).toBe(kind === "gone" ? "far/a/1\0in/x\0" : null);
      expect(repository.trackedSync({ pathspecs: ["far/a", "in"] })?.toString()).toBe("far/a/1\0in/x\0");
    },
  );

  it.each([true, false])(
    "takes a folder's tree whose own file does not inflate from a pack holding it, and throws GitRepositoryDamagedError without one, packed: %s",
    async (packed) => {
      const names = ["far/a/1", "far/b/2", "far/z", "in/x"];
      const { dir, tree, loose } = cases.kept(() => {
        const dir = cases.looseRepo(Object.fromEntries(names.map((name) => [name, `${name}\n`])), ...init);
        cases.git(dir, "sparse-checkout", "set", "--cone", "--sparse-index", "in");
        if (packed) {
          cases.git(dir, "repack", "-a", "-q"); // its loose files kept
        }
        const tree = cases.git(dir, "rev-parse", "HEAD:far");
        const loose = `${dir}/.git/objects/${tree.slice(0, 2)}/${tree.slice(2)}`;
        rmSync(loose);
        writeFileSync(loose, "no zlib stream");
        return { dir, tree, loose };
      });
      const repository = cases.repository(dir);
      if (packed) {
        expect(await cases.expectTracked(dir)).toEqual(names);
        expect(await cases.expectTracked(dir, { pathspecs: ["far/b"] })).toEqual(["far/b/2"]);
      } else {
        // git 2.56.1 ls-files ends by SIGSEGV here (memory tests-never-crash-git): not asked; ours tells it damaged
        const damaged = expect.objectContaining({ code: "EDAMAGED", path: loose, object: tree });
        expect(() => repository.trackedSync()).toThrow(damaged);
        expect(() => repository.trackedSync({ pathspecs: ["far/b"] })).toThrow(damaged);
        expect(repository.trackedSync({ pathspecs: ["in"] })?.toString()).toBe("in/x\0");
      }
    },
  );
});

describe.each(BOTH_FORMATS)("GitRepository and rules the index alone holds, %s", (_name, init) => {
  it("reads a .gitattributes from the index while none opens", async () => {
    const files = {
      ".gitattributes": "[attr]m k=macro\n*.m m\nt k=top\n",
      "a/.gitattributes": "x k=index\n",
      "a/x": "1\n",
      "a/b/.gitattributes": "y k=disk\n",
      "e/.gitattributes": "",
      "e/x": "1\n",
    };
    let dir = cases.kept(() => cases.looseRepo(files, ...init));
    const names = ["t", "z.m", "a/x", "a/b/x", "a/b/y", "a/b/z.m", "a/t", "e/x", "e/t"];
    const says = {
      t: "top",
      "z.m": "macro",
      "a/x": "index",
      "a/b/x": "index",
      "a/b/y": "disk",
      "a/b/z.m": "macro",
      "a/t": "top",
      "e/x": "unspecified",
      "e/t": "top",
    };
    const near = { ...says, "a/x": "unspecified", "a/b/x": "unspecified" };
    expect(await cases.expectAttributes(dir, names)).toEqual(says);

    dir = cases.next(dir, (dir) => {
      for (const name of [".gitattributes", "a/.gitattributes", "e/.gitattributes"]) {
        unlinkSync(`${dir}/${name}`);
      }
      cases.puts(dir, { "a/x": "22\n", "a/new": "" });
    });
    expect(await cases.expectAttributes(dir, names)).toEqual(says);
    await cases.expectStates(dir, { "a/x": "modified", "e/x": "clean", "a/.gitattributes": "deleted" });
    await expectIndex(dir);

    dir = cases.next(dir, (dir) => {
      cases.git(dir, "update-index", "--skip-worktree", "a/.gitattributes");
    });
    expect(await cases.expectAttributes(dir, names)).toEqual(says);
    dir = cases.next(dir, (dir) => mkdirSync(`${dir}/a/.gitattributes`));
    expect(await cases.expectAttributes(dir, names)).toEqual(near);

    // In a conflict our side's, and none without one.
    const stages = (dir: string, ...sides: [string, number][]) => {
      const lines = sides.map(([blob, stage]) => `100644 ${blob} ${stage}\ta/.gitattributes\n`);
      const none = "0".repeat(sides[0]![0].length);
      cases.gitIn(dir, `0 ${none}\ta/.gitattributes\n${lines.join("")}`, "update-index", "--index-info");
    };
    const conflict = cases.nextOf(dir, (dir) => {
      rmSync(`${dir}/a/.gitattributes`, { recursive: true });
      cases.git(dir, "update-index", "--no-skip-worktree", "a/.gitattributes");
      const [base, ours, theirs] = ["base", "ours", "theirs"].map((side) => cases.blob(dir, `x k=${side}\n`));
      stages(dir, [base!, 1], [ours!, 2], [theirs!, 3]);
      return { dir, base: base!, ours: ours!, theirs: theirs! };
    });
    const { base, ours, theirs } = conflict;
    dir = conflict.dir;
    expect(await cases.expectAttributes(dir, names)).toEqual({ ...says, "a/x": "ours", "a/b/x": "ours" });
    dir = cases.next(dir, (dir) => stages(dir, [base, 1], [theirs, 3]));
    expect(await cases.expectAttributes(dir, names)).toEqual(near);

    // A blob the index names that is gone is damage, where git takes no line
    dir = cases.next(dir, (dir) => {
      stages(dir, [ours, 0]);
      rmSync(`${dir}/.git/objects/${ours.slice(0, 2)}/${ours.slice(2)}`, { force: true });
    });
    const asked = ["a/x", "a/b/y", "t"].map((name) => `${dir}/${name}`);
    const damaged = expect.objectContaining({ code: "EDAMAGED", object: ours });
    expect(() => cases.repository(dir).attributeSync(asked, "k")).toThrow(damaged);
  });

  it("reads a .gitignore marked skip-worktree from the index while none opens, and no other one", async () => {
    let dir = cases.kept(() => {
      const files = {
        ".gitignore": "*.top\n",
        "a/.gitignore": "*.gen\n!keep.gen\n",
        "a/x": "1\n",
        "a/b/x": "1\n",
        "c/.gitignore": "n\n",
      };
      const dir = cases.looseRepo(files, ...init);
      cases.puts(dir, { "1.top": "", "1.gen": "", "a/1.gen": "", "a/keep.gen": "", "a/n": "", "c/n": "" });
      cases.puts(dir, { "a/b/1.gen": "", "a/b/1.top": "", "a/new/1.gen": "", "a/new/n": "", "a/gen/1.gen": "" });
      return dir;
    });
    const expectRules = async (top: boolean, a: boolean, c: boolean) => {
      const state = (ignored: boolean) => (ignored ? "ignored" : "untracked");
      await cases.expectStates(
        dir,
        {
          "1.top": state(top),
          "1.gen": "untracked",
          "a/1.gen": state(a),
          "a/keep.gen": "untracked",
          "a/n": "untracked",
          "a/b/1.gen": state(a),
          "a/b/1.top": state(top),
          "a/new/1.gen": state(a),
          "a/new/n": "untracked",
          "c/n": state(c),
        },
        { ignored: true },
      );
      await Promise.all(
        [undefined, ["a"], ["a/b", "c"]].map(async (folders) => {
          await cases.expectUntracked(dir, folders);
          await cases.expectChanges(dir, folders);
        }),
      );
    };
    await expectRules(true, true, true);
    dir = cases.next(dir, (dir) => {
      for (const name of [".gitignore", "a/.gitignore", "c/.gitignore"]) {
        unlinkSync(`${dir}/${name}`);
      }
    });
    await expectRules(false, false, false);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "update-index", "--assume-unchanged", "c/.gitignore");
      cases.git(dir, "update-index", "--skip-worktree", "a/.gitignore");
    });
    await expectRules(false, true, false);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "update-index", "--skip-worktree", ".gitignore");
    });
    await expectRules(true, true, false);

    dir = cases.next(dir, (dir) => cases.puts(dir, { "a/.gitignore": "" }));
    await expectRules(true, false, false);
    dir = cases.next(dir, (dir) => {
      unlinkSync(`${dir}/a/.gitignore`);
      mkdirSync(`${dir}/a/.gitignore`);
    });
    await expectRules(true, false, false);
    if (!isWindows) {
      dir = cases.next(dir, (dir) => {
        rmSync(`${dir}/a/.gitignore`, { recursive: true });
        symlinkSync("x", `${dir}/a/.gitignore`);
      });
      await expectRules(true, true, false);
    }

    // a blob the index names that is gone is damage
    const blob = cases.git(dir, "rev-parse", ":a/.gitignore");
    dir = cases.next(dir, (dir) => {
      rmSync(`${dir}/a/.gitignore`, { recursive: true });
      rmSync(`${dir}/.git/objects/${blob.slice(0, 2)}/${blob.slice(2)}`);
    });
    const repository = cases.repository(dir);
    const damaged = expect.objectContaining({ code: "EDAMAGED", object: blob });
    expect(() => repository.untrackedSync()).toThrow(damaged);
    expect(() => repository.changesSync()).toThrow(damaged);
    expect(() => repository.statusSync([`${dir}/a/n`], { ignored: true })).toThrow(damaged);
    expect(repository.statusSync([`${dir}/1.top`], { ignored: true })).toEqual(["ignored"]);
  });

  it("takes no rules from a .gitignore marked skip-worktree in a conflict", async () => {
    const files = { "a/.gitignore": "*.gen\n", "a/x": "1\n" };
    const mark = (dir: string) => {
      cases.puts(dir, { "a/1.gen": "" });
      cases.git(dir, "update-index", "--skip-worktree", "a/.gitignore");
      unlinkSync(`${dir}/a/.gitignore`);
    };
    let dir = cases.keptRepo(files, mark, ...init);
    await cases.expectStates(dir, { "a/1.gen": "ignored" }, { ignored: true });
    await cases.expectUntracked(dir);

    dir = cases.next(dir, (dir) => setIndexedStage(`${dir}/.git/index`, "a/.gitignore", 2));
    await cases.expectStates(dir, { "a/1.gen": "untracked", "a/.gitignore": "unmerged" }, { ignored: true });
    await cases.expectUntracked(dir);
    expect(cases.repository(dir).untrackedSync()?.toString()).toBe("a/1.gen\0");
  });

  it.each(["--no-sparse-index", "--sparse-index"])(
    "reads the rules of a folder outside a sparse checkout, %s",
    async (kind) => {
      const files = { "in/x": "1\n", "out/.gitignore": "*.gen\n", "out/s/.gitignore": "n\n", "out/s/x": "1\n" };
      const cone = (dir: string) => {
        cases.git(dir, "sparse-checkout", "set", "--cone", kind, "in");
      };
      let dir = cases.keptRepo({ ...files, "out/.gitattributes": "x k=out\n" }, cone, ...init);
      if (gitIs(43)) {
        // Before, git told no attribute from a folder held as one entry.
        expect(await cases.expectAttributes(dir, ["in/x", "out/x", "out/s/x"])).toEqual({
          "in/x": "unspecified",
          "out/x": "out",
          "out/s/x": "out",
        });
      }
      dir = cases.next(dir, (dir) =>
        cases.puts(dir, { "out/1.gen": "", "out/n": "", "out/s/1.gen": "", "out/s/n": "" }),
      );
      const states = {
        "out/1.gen": "ignored",
        "out/n": "untracked",
        "out/s/1.gen": "ignored",
        "out/s/n": "ignored",
      } as const;
      await cases.expectStates(dir, states, { ignored: true });
      await expectIndex(dir);
      await cases.expectChanges(dir, ["out/s"]);
      if (!isWindows) {
        dir = cases.next(dir, (dir) => symlinkSync("n", `${dir}/out/s/.gitignore`)); // there, so git drops the mark
        await cases.expectStates(dir, { ...states, "out/s/n": "untracked" }, { ignored: true });
        await expectIndex(dir);
      }
    },
  );
});

it("GitRepository tells files of one folder in and out of a sparse checkout by patterns", async () => {
  const text = "1\n";
  const dir = cases.keptRepo({ "a.c": text, "a.h": text, "d/a.c": text, "d/a.h": text, "d/e/b.c": text }, (dir) => {
    cases.git(dir, "sparse-checkout", "set", "--no-cone", "*.c", "!/d/e/*");
    cases.puts(dir, { "d/a.h": "2\n", "d/new.h": text });
  });

  expect(await cases.expectUnchecked(dir)).toEqual(["a.h", "d/e/b.c"]);
  await cases.expectStates(dir, {
    "a.c": "clean",
    "a.h": "clean",
    "d/a.h": "modified",
    "d/e/b.c": "clean",
    "d/new.h": "untracked",
  });
  await expectIndex(dir);
});

describe.each(BOTH_FORMATS)("GitRepository and how an index is written, %s", (_name, init) => {
  it("names of 4094 to 4096 bytes and longer, whose length the entry cannot hold, in each version", async () => {
    const names = [1, 4094, 4095, 4096, 4097, 9000].map((length) => `${"n".repeat(length - 1)}a`);
    // Version 4 writes how much of the name before to drop: the last ones drop more than a byte counts
    const all = [...names.flatMap((name) => [name, `${name.slice(0, -1)}b`]), `${"n".repeat(200)}z`, "nz"];
    let made = cases.kept(() => {
      const dir = cases.init(...init);
      const id = cases.blob(dir, "x\n");
      const lines = all.map((name) => `100644 ${id}\t${name}\n`);
      cases.gitIn(dir, lines.join(""), "update-index", "--index-info");
      return { dir, from: cases.gitIn(dir, "", "mktree") };
    });
    for (const [version, mark] of [
      ["2", "--no-skip-worktree"],
      ["4", "--no-skip-worktree"],
      ["2", "--skip-worktree"], // an index of version 2 with a mark is one of version 3
    ] as const) {
      made = cases.next(made, (now) => {
        cases.git(now.dir, "update-index", "--index-version", version);
        cases.git(now.dir, "update-index", mark, names[1]!, names[3]!);
      });
      const { dir, from } = made;
      const [tracked] = await Promise.all([cases.expectTracked(dir), cases.expectDiff(dir, { from, to: INDEX })]);
      expect(tracked).toHaveLength(14);
      expect(readFileSync(`${dir}/.git/index`)[7]).toBe(mark === "--skip-worktree" ? 3 : Number(version));
    }
  });

  it("a checksum of zeros (index.skipHash), and where the entries start in blocks", async () => {
    const dir = cases.kept(() => {
      const dir = cases.init(...init);
      cases.git(dir, "config", "index.skipHash", "true");
      cases.git(dir, "config", "index.version", "4");
      cases.git(dir, "config", "index.threads", "4");
      cases.git(dir, "config", "index.recordEndOfIndexEntries", "true");
      cases.git(dir, "config", "index.recordOffsetTable", "true");
      const names = Array.from({ length: 40 }, (_, i) => `folder${i >> 3}/file${i}`);
      cases.puts(dir, Object.fromEntries(names.map((name) => [name, "1\n"])));
      cases.commit(dir);
      cases.puts(dir, { "folder0/file1": "2\n", "folder3/file25": "two\n", "folder4/new": "" });
      return dir;
    });
    const index = readFileSync(`${dir}/.git/index`);

    expect([index.includes("IEOT"), index.includes("EOIE")]).toEqual([true, true]);
    const checksum = init[0]?.endsWith("sha256") ? 32 : 20;
    expect(index.subarray(-checksum)).toEqual(Buffer.alloc(checksum));
    await cases.expectStates(dir, {
      "folder0/file0": "clean",
      "folder0/file1": "modified",
      "folder3/file25": "modified",
      "folder4/file39": "clean",
      "folder4/new": "untracked",
    });
    await expectIndex(dir);
  });

  it("an untracked cache, whatever it holds: fresh, behind new files and other rules, over a folder gone", async () => {
    const after = stepped(() => {
      const dir = cases.repo({ ".gitignore": "*.o\n", "d/a": "1\n" }, ...init);
      cases.git(dir, "update-index", "--force-untracked-cache");
      cases.puts(dir, { "d/u": "x\n", "e/x.o": "x\n" });
      cases.git(dir, "status");
      return dir;
    }, [
      (dir) => cases.puts(dir, { "e/y": "x\n", ".gitignore": "d/u\n", ".git/info/exclude": "y\n" }),
      (dir) => {
        cases.git(dir, "status");
        rmSync(`${dir}/e`, { recursive: true });
        cases.git(dir, "rm", "-q", "--cached", "d/a");
      },
    ]);
    let dir = after(0);
    expect(readFileSync(`${dir}/.git/index`).includes("UNTR")).toBe(true);
    await cases.expectStates(dir, { "d/a": "clean", "d/u": "untracked", "e/x.o": "ignored" }, { ignored: true });
    await expectIndex(dir);

    dir = after(1);
    const behind = { "d/u": "ignored", "e/x.o": "untracked", "e/y": "ignored", ".gitignore": "modified" } as const;
    await cases.expectStates(dir, behind, { ignored: true });
    await expectIndex(dir);

    dir = after(2);
    const last = { "d/a": "untracked", "d/u": "ignored", "e/y": "absent" } as const;
    await cases.expectStates(dir, last, { ignored: true });
    await expectIndex(dir);
  });

  it("a split index whose shared entries were changed, removed, put back and added beside", async () => {
    const after = stepped(() => {
      const dir = cases.repo({ a: "1\n", b: "1\n", "d/c": "1\n", e: "1\n" }, ...init);
      cases.git(dir, "config", "splitIndex.maxPercentChange", "100"); // else git writes so few entries whole again
      cases.git(dir, "update-index", "--split-index");
      const shared = cases.git(dir, "rev-parse", "--shared-index-path");
      cases.puts(dir, { b: "2\n", n: "3\n" });
      cases.git(dir, "add", "b", "n");
      cases.git(dir, "rm", "-q", "--cached", "a");
      cases.puts(dir, { e: "four\n", u: "" });
      return { dir, shared };
    }, [
      ({ dir }) => {
        cases.git(dir, "add", "a");
        cases.git(dir, "update-index", "--assume-unchanged", "e");
      },
      ({ dir }) => {
        const ids = ["a\n", "b\n", "c\n"].map((text) => cases.blob(dir, text));
        const stages = ids.map((id, i) => `100644 ${id} ${i + 1}\td/c\n`).join("");
        cases.gitIn(dir, `0 ${"0".repeat(ids[0]!.length)}\td/c\n${stages}`, "update-index", "--index-info");
      },
      ({ dir }) => {
        cases.git(dir, "add", "d/c");
        // Each name after the one before it, in both files
        cases.git(dir, "update-index", "--index-version", "4"); // git writes the index whole again
        cases.git(dir, "update-index", "--split-index");
        cases.puts(dir, { "d/b": "x\n", "d/cc": "x\n" });
        cases.git(dir, "add", "d/b", "d/cc");
      },
      ({ dir }) => {
        cases.git(dir, "update-index", "--no-split-index");
      },
    ]);
    let { dir, shared } = after(0);
    const from = cases.git(dir, "rev-parse", "HEAD");
    expect(shared).toMatch(/sharedindex\.[0-9a-f]+$/);
    expect(cases.git(dir, "rev-parse", "--shared-index-path")).toBe(shared);
    const states = { a: "untracked", b: "clean", "d/c": "clean", e: "modified", n: "clean", u: "untracked" } as const;
    await cases.expectStates(dir, states);
    expect(await cases.expectDiff(dir, { from, to: INDEX, format: "name-status" })).toBe("D\0a\0M\0b\0A\0n\0");
    await expectIndex(dir);
    expect(await cases.expectTracked(dir, { folders: ["d/", "n"] })).toEqual(["d/c", "n"]);
    expect(await cases.expectChanges(dir, ["b", "e"])).toEqual(["M  b", " M e"]);

    dir = after(1).dir;
    await cases.expectStates(dir, { ...states, a: "clean", e: "clean" });
    expect(await cases.expectDiff(dir, { from, to: INDEX, format: "name-status" })).toBe("M\0b\0A\0n\0");
    await expectIndex(dir);

    ({ dir, shared } = after(2));
    expect(cases.git(dir, "rev-parse", "--shared-index-path")).toBe(shared);
    expect(await cases.expectTracked(dir)).toEqual(["a", "b", "d/c", "d/c", "d/c", "e", "n"]);
    await expectIndex(dir);

    dir = after(3).dir;
    expect(cases.git(dir, "rev-parse", "--shared-index-path")).toMatch(/sharedindex\.[0-9a-f]+$/);
    expect(readFileSync(`${dir}/.git/index`)[7]).toBe(4);
    expect(await cases.expectTracked(dir)).toEqual(["a", "b", "d/b", "d/c", "d/cc", "e", "n"]);
    await expectIndex(dir);

    dir = after(4).dir;
    await cases.expectStates(dir, { ...states, a: "clean", e: "clean" });
    await expectIndex(dir);
  });

  it("a split index in a linked work tree, and one whose shared file is gone", async () => {
    const after = stepped(() => {
      const dir = cases.repo({ a: "1\n", b: "1\n" }, ...init);
      const linked = `${dir}-linked`;
      cases.git(dir, "worktree", "add", "-q", "--detach", linked);
      cases.git(linked, "update-index", "--split-index");
      cases.puts(linked, { b: "two\n", c: "3\n" });
      cases.git(linked, "add", "c");
      const shared = cases.git(linked, "rev-parse", "--shared-index-path").split("/").pop()!; // the one this index names
      return { linked, shared };
    }, [
      ({ linked }) => {
        const gitDir = cases.git(linked, "rev-parse", "--absolute-git-dir");
        for (const name of readdirSync(gitDir).filter((each) => each.startsWith("sharedindex."))) {
          unlinkSync(`${gitDir}/${name}`);
        }
      },
    ]);
    let { linked, shared } = after(0);
    const from = cases.git(linked, "rev-parse", "HEAD");
    await cases.expectStates(linked, { a: "clean", b: "modified", c: "clean" });
    expect(await cases.expectDiff(linked, { from, to: INDEX, format: "name-status" })).toBe("A\0c\0");
    await expectIndex(linked);

    ({ linked, shared } = after(1));
    const gitDir = cases.git(linked, "rev-parse", "--absolute-git-dir");
    expect(shared).toMatch(/^sharedindex\.[0-9a-f]+$/);
    // git fails where the shared file is gone; the repository is damaged, and we throw, never answer in part
    expect(await cases.states(linked, ["a"])).toBe(null);
    expect(await cases.diff(linked, { from, to: INDEX })).toBe(null);
    const gone = cases.repository(linked);
    const damaged = expect.objectContaining({
      code: "EDAMAGED",
      path: `${gitDir}/${shared}`,
      object: null,
    });
    expect(() => gone.statusSync([`${linked}/a`])).toThrow(damaged);
    expect(() => gone.diffSync({ from, to: INDEX })).toThrow(GitRepositoryDamagedError);
    expect(() => gone.trackedSync()).toThrow(GitRepositoryDamagedError);
    expect(() => gone.untrackedSync()).toThrow(GitRepositoryDamagedError);
    expect(() => gone.changesSync()).toThrow(GitRepositoryDamagedError);
    await expect(gone.status([`${linked}/a`])).rejects.toBeInstanceOf(GitRepositoryDamagedError);
  });
});

describe("GitRepository.status where git has to look twice", () => {
  it("tells files changed in the instant the index was written, their size the same", async () => {
    // Made at each run, as the instant is: another each time
    const dir = cases.copied(cases.kept(() => cases.init()));
    const names = Array.from({ length: 12 }, (_, i) => `f${i}`);
    const all = (text: string) => Object.fromEntries(names.map((name) => [name, text]));
    for (let round = 0; round < 3; round++) {
      cases.puts(dir, all(`ab${round}\n`));
      cases.git(dir, "add", ".");
      cases.puts(dir, all(`xy${round}\n`));
      await cases.keepAnswers(() =>
        cases.expectStates(dir, Object.fromEntries(names.map((name) => [name, "modified"]))),
      );
    }
  });

  it("trusts a file's time only where the index was written in a later second", async () => {
    let dir = cases.kept(() => {
      const dir = cases.init();
      cases.git(dir, "config", "core.checkStat", "minimal");
      cases.git(dir, "config", "core.trustctime", "false");
      cases.puts(dir, { f: "one\n" });
      utimesSync(`${dir}/f`, PAST, PAST);
      cases.git(dir, "add", ".");
      cases.puts(dir, { f: "two\n" });
      utimesSync(`${dir}/f`, PAST, PAST);
      return dir;
    });
    for (const [later, f] of [
      [-1, "modified"],
      [0, "modified"],
      [1, "clean"],
    ] as const) {
      const written = new Date(PAST.getTime() + later * 1000);
      dir = cases.next(dir, (dir) => utimesSync(`${dir}/.git/index`, written, written));
      await cases.expectStates(dir, { f });
    }
  });

  it("takes a size the index cannot hold as git does: 4 and 8 GiB, 2 GiB, and 5 bytes over", async () => {
    const kept = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, { big: "one\n" });
      utimesSync(`${dir}/big`, PAST, PAST);
      cases.git(dir, "add", ".");
      cases.git(dir, "config", "core.checkStat", "minimal"); // the size and the time alone, as the index is patched
      return dir;
    });
    const dir = cases.copied(kept); // as no file of these sizes is kept
    const answers = [];
    for (const [size, indexed] of [
      [2 ** 32, 0x80000000],
      [2 ** 33, 0x80000000],
      [2 ** 31, 0x80000000],
      [2 ** 32 + 5, 5],
      [2 ** 32 + 5, 0x80000000],
      [2 ** 32, 5],
    ] as const) {
      truncateSync(`${dir}/big`, size);
      utimesSync(`${dir}/big`, PAST, PAST);
      setFirstIndexedSize(`${dir}/.git/index`, indexed);
      const isClean = await cases.keepAnswers(
        async () => cases.git(dir, "--no-optional-locks", "diff-files", "--name-only") === "",
      );
      answers.push(isClean);
      expect([size, cases.repository(dir).statusSync([`${dir}/big`])[0]]).toEqual([
        size,
        isClean ? "clean" : "modified",
      ]);
    }
    expect(answers).toEqual([true, true, true, true, false, false]);
  });

  it("follows core.checkStat and core.trustctime in any letters, where a file was changed and dated back", async () => {
    let dir = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, { back: "one\n", same: "one\n" });
      utimesSync(`${dir}/back`, PAST, PAST);
      cases.git(dir, "add", ".");
      cases.puts(dir, { back: "two\n" });
      utimesSync(`${dir}/back`, PAST, PAST);
      // The change falls in the second git recorded: the entry is put ten earlier
      const index = readFileSync(`${dir}/.git/index`);
      index.writeUInt32BE(index.readUInt32BE(12) - 10, 12);
      writeFileSync(`${dir}/.git/index`, index);
      return dir;
    });
    const rows: [key: string, value: string, back: GitFileStatus][] = [
      ["core.checkStat", "Minimal", "clean"],
      ["core.checkStat", "MINIMAL", "clean"],
      ["core.checkStat", "Default", "modified"],
      ["core.trustctime", "False", "clean"],
      ["core.trustctime", "oFF", "clean"],
      ["core.trustctime", "Yes", "modified"],
    ];
    for (const [key, value, back] of rows) {
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "config", key, value);
      });
      await cases.expectStates(dir, { same: "clean", back });
    }
  });

  it.skipIf(isWindows)("reads files whose links, or whose modes but the owner's executable bit, changed", async () => {
    const dir = cases.keptRepo({ a: "1\n", b: "1\n", c: "1\n", d: "1\n", e: "" }, (dir) => {
      chmodSync(`${dir}/a`, 0o600);
      chmodSync(`${dir}/b`, 0o711);
      chmodSync(`${dir}/c`, 0o655);
      linkSync(`${dir}/d`, `${dir}/d2`);
      chmodSync(`${dir}/e`, 0o444);
    });
    await cases.expectStates(dir, {
      a: "clean",
      b: "modified",
      c: "clean",
      d: "clean",
      d2: "untracked",
      e: "clean",
    });
  });
});

it.skipIf(isWindows)("GitRepository tells files, folders and links put in each other's place", async () => {
  let dir = cases.kept(() => {
    const dir = cases.init();
    cases.puts(dir, { f: "1\n", "d/x": "1\n", "d/y": "1\n", t: "target", e: "1\n", "k/m": "1\n" });
    symlinkSync("target", `${dir}/l`);
    cases.commit(dir);
    for (const name of ["f", "t", "l"]) {
      unlinkSync(`${dir}/${name}`);
    }
    rmSync(`${dir}/d`, { recursive: true });
    cases.puts(dir, { "f/in": "x\n", d: "1\n", l: "target" });
    symlinkSync("target", `${dir}/t`);
    chmodSync(`${dir}/e`, 0o755);
    renameSync(`${dir}/k`, `${dir}/k2`);
    symlinkSync("k2", `${dir}/k`);
    return dir;
  });

  const states = {
    f: "deleted",
    "f/in": "untracked",
    d: "untracked",
    "d/x": "deleted",
    t: "modified",
    l: "modified",
    e: "modified",
    "k/m": "deleted",
    "k2/m": "untracked",
  } as const;
  await cases.expectStates(dir, states);
  await expectIndex(dir);
  await Promise.all(
    [["f"], ["d"], ["k2"]].map(async (folders) => {
      await cases.expectUntracked(dir, folders);
    }),
  );
  dir = cases.next(dir, (dir) => {
    cases.git(dir, "config", "core.fileMode", "false");
    cases.git(dir, "config", "core.symlinks", "false");
  });
  await cases.expectStates(dir, { ...states, e: "clean", l: "clean" });
});

it("GitRepository tells what a repository with no commit has staged, changed, unstaged and meant to add", async () => {
  const { from, ...made } = cases.kept(() => {
    const dir = cases.init();
    cases.puts(dir, { a: "1\n", b: "1\n", r: "1\n", n: "1\n", empty: "" });
    cases.git(dir, "add", "a", "b", "r");
    cases.git(dir, "add", "-N", "n", "empty");
    cases.puts(dir, { a: "two\n" });
    cases.git(dir, "rm", "-q", "--cached", "b");
    unlinkSync(`${dir}/r`);
    return { dir, from: cases.gitIn(dir, "", "mktree") };
  });
  let dir = made.dir;
  const states = { a: "modified", b: "untracked", r: "deleted", n: "added", empty: "added" } as const;
  await cases.expectStates(dir, states);
  expect(await cases.expectDiff(dir, { from, to: INDEX, format: "name-status" })).toBe("A\0a\0A\0r\0");
  expect(await cases.expectTracked(dir)).toEqual(["a", "empty", "n", "r"]);

  dir = cases.next(dir, (dir) => unlinkSync(`${dir}/n`));
  await cases.expectStates(dir, { ...states, n: "deleted" });
  await cases.expectUntracked(dir);
});

it.each(BOTH_FORMATS)("GitRepository tells every kind of conflict one merge leaves: %s", async (_name, init) => {
  const { theirs, from, ...made } = cases.kept(() => {
    const dir = cases.repo({ both: "1\n", del: "1\n", mod: "1\n", swap: "1\n", kept: "1\n" }, ...init);
    cases.git(dir, "checkout", "-q", "-b", "other");
    cases.git(dir, "rm", "-q", "del", "swap");
    cases.puts(dir, { both: "o\n", mod: "o\n", add: "o\n", "swap/in": "o\n" });
    const theirs = cases.commit(dir);
    cases.git(dir, "checkout", "-q", "main");
    cases.git(dir, "rm", "-q", "mod");
    cases.puts(dir, { both: "m\n", del: "m\n", add: "m\n", swap: "m\n" });
    const from = cases.commit(dir);
    expect(() => cases.git(dir, "merge", "-q", "other")).toThrow("exit 1:");
    return { dir, theirs, from };
  });
  let dir = made.dir;
  const unmerged = new Set(
    cases
      .git(dir, "ls-files", "-u")
      .split("\n")
      .map((line) => line.split("\t")[1]!),
  );
  expect(unmerged.size).toBe(5); // git puts the side of `swap` that is a file under another name

  const conflicts = Object.fromEntries(Array.from(unmerged, (name) => [name, "unmerged" as const]));
  await cases.expectStates(dir, { ...conflicts, kept: "clean", "swap/in": "clean" });
  await expectIndex(dir);
  await Promise.all(
    [{ from: theirs }, { from, filter: "U" }, { from, filter: "u" }, { from, renames: true }].map(async (options) => {
      await cases.expectDiff(dir, options);
      expect(await cases.expectDiff(dir, { ...options, to: INDEX })).not.toBe(options.filter === "u" ? null : "");
    }),
  );

  // Settled, the index keeps the sides it had beside its entries
  dir = cases.next(dir, (dir) => {
    cases.git(dir, "add", "-A");
    writeFileSync(`${dir}/both`, "settled\n");
  });
  expect(readFileSync(`${dir}/.git/index`).includes("REUC")).toBe(true);
  await cases.expectStates(dir, { both: "modified", add: "clean" });
  await expectIndex(dir);
});

it("GitRepository lists nothing asked for below a submodule, as git", async () => {
  const dir = cases.kept(() => {
    const inner = cases.repo({ "x/a": "1\n", b: "1\n" });
    const dir = cases.repo({ top: "1\n" });
    cases.git(dir, "submodule", "add", "-q", inner, "sub");
    cases.git(dir, "commit", "-qm", "s");
    cases.puts(dir, { "sub/x/new": "n\n", "sub/new": "n\n", "sub/x/a": "2\n", new: "n\n" });
    return dir;
  });
  await Promise.all(
    [["sub/x"], ["sub/x/a"], ["sub/new"], ["sub/x", "new"], ["sub"]].map(async (folders) => {
      await cases.expectTracked(dir, { folders });
      await cases.expectUntracked(dir, folders);
      await cases.expectChanges(dir, folders);
    }),
  );
  expect(await cases.expectChanges(dir, ["sub/x", "new"])).toEqual(["?? new"]);
});

it("GitRepository lists what lies in a submodule not checked out as git does", async () => {
  let dir = cases.keptRepo({ top: "1\n" }, (dir) => {
    cases.git(dir, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},in/S`);
    cases.puts(dir, { "in/S/a/f": "f\n", "in/S/g": "g\n", "in/h": "h\n" });
  });
  for (const fold of ["true", "false"]) {
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "core.ignoreCase", fold);
    });
    // git ls-files then reads the index of what lies in S/a alone
    expect((await cases.expectUntracked(dir, ["in/S/a/f"]))[0]).toEqual(["in/S/a/f"]);
    await Promise.all(
      [["in/S/a"], ["in/S/a/"], ["in/S/g"], ["in/S"], ["in/S/"], ["in"], ["in/S/a/f", "in/h"]].map(async (folders) => {
        expect((await cases.expectUntracked(dir, folders))[0]).not.toContain("in/S/g");
      }),
    );
    await Promise.all(
      [undefined, ["in/S/a/f"], ["in/S/a/"], ["in/S"]].map(async (folders) => {
        expect(await cases.expectChanges(dir, folders)).not.toContain("?? in/S/a/f");
      }),
    );
  }
});

it("GitRepository lists the ignored folders whose names start as one asked for does, as git", async () => {
  const { dir, matched } = cases.kept(() => {
    const dir = cases.repo({ ".gitignore": "foobar/\nf/\nig/\n", "foot/t": "1\n", "fort/t": "1\n" });
    cases.git(dir, "init", "-q", "foobar/nest");
    const matched = ["foo", "foobar/n", "foo,other/ig", "fo"]; // git 2.98 lists foobar/nest for none of these
    cases.puts(dir, {
      "foobar/in/x": "",
      "f/y": "",
      "foot/ig/z": "",
      "fort/ig/z": "",
      "other/ig/z": "",
      "foo.txt": "",
    });
    return { dir, matched };
  });
  await Promise.all(
    [
      ["foo"],
      ["foo/"],
      ["foot"],
      ["foo", "other/ig"],
      ["foobar/in/x"],
      ["foobar/n"],
      ["foobar/nest"],
      ["foobar/"],
      ["o/x"],
      ["fo"],
    ]
      .filter((folders) => gitIs(98) || !matched.includes(folders.join()))
      .map(async (folders) => {
        await cases.expectUntracked(dir, folders);
      }),
  );
  const ignored = cases.repository(dir).untrackedSync({ folders: ["foo"], ignored: true, directory: true });
  expect(ignored?.toString()).toBe("f/\0foobar/\0foot/ig/\0");
});

it("GitRepository asked for the top beside names in it goes into the folders on their way, as git", async () => {
  const dir = cases.keptRepo({ top: "1\n" }, (dir) => {
    cases.puts(dir, { "a/b/x": "", "a/y": "", "c/d": "" });
    cases.git(dir, "init", "-q", "g/h");
  });
  const repository = cases.repository(dir);
  const list = ["--literal-pathspecs", "ls-files", "-z", "--others", "--exclude-standard"];
  for (const folders of [
    [".", "a/b"],
    ["a/b", "./"],
    ["a/b/", "a/..", "c"],
    [".", "a"],
    ["."],
    ["g/", "g/h/x"],
    [".", "../a"],
    [".", ""],
  ]) {
    expect(repository.untrackedSync({ folders })).toEqual(await cases.ask(dir, [...list, "--", ...folders]));
    const directory = await cases.ask(dir, [...list, "--directory", "--", ...folders]);
    expect(repository.untrackedSync({ folders, directory: true })).toEqual(directory);
    await cases.expectChanges(dir, folders);
  }
  expect(repository.untrackedSync({ folders: [".", "a/b"], directory: true })?.toString()).toBe("a/b/\0a/y\0c/\0g/\0");
});

it("GitRepository lists names asked for in other letters than the disk's, and by a symlink, as git does", async () => {
  let dir = cases.keptRepo({ top: "1\n", "Dir/t": "1\n" }, (dir) => {
    cases.puts(dir, { "Dir/In/f": "", "Dir/g": "", ".gitignore": "ig/\n", "ig/out/z": "" });
    if (!isWindows) {
      symlinkSync("Dir", `${dir}/link`);
      symlinkSync("In", `${dir}/Dir/ln`);
      symlinkSync("out", `${dir}/ig/ln`);
      cases.git(dir, "init", "-q", "ig/nest");
      symlinkSync("../out", `${dir}/ig/nest/ln`);
    }
  });
  const folds = existsSync(`${dir}/dIR`);
  const links = isWindows ? [] : [["link"], ["link/"], ["link/In"], ["link/In/f"], ["Dir/ln"], ["Dir/ln/f"], ["LINK"]];
  if (links.length > 0) {
    links.push(["ig/ln"], ["ig/ln/"], ["ig/ln/z"], ["ig/ln/z", "ig/ln/y"], ["ig/nest/ln/z"], ["ig/ln/z", "ig/out/z"]);
  }
  const names = [["dir"], ["dir/"], ["dir/in"], ["dir/in/"], ["dir/In"], ["dir/In", "Dir/g"], ["dir/In/f", "dir/g"]];
  for (const fold of ["true", "false"]) {
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "core.ignoreCase", fold);
    });
    await Promise.all(
      [...names, ...links].map(async (folders) => {
        await cases.expectUntracked(dir, folders);
      }),
    );
    expect((await cases.expectUntracked(dir, ["dir/In/f"]))[0]).toEqual(folds ? ["dir/In/f"] : []);
  }
});

it("GitRepository takes names asked for with their accents apart as git does", async () => {
  const apart = "e\u{301}";
  const whole = "\u{e9}";
  let dir = cases.keptRepo({ [`${whole}/t`]: "1\n", [`${whole}/d`]: "1\n", top: "1\n" }, (dir) => {
    cases.puts(dir, { [`${whole}/t`]: "2\n", [`${whole}/new`]: "" });
    cases.git(dir, "rm", "-q", "--cached", `${whole}/d`);
  });
  for (const precompose of ["true", "false"]) {
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "core.precomposeUnicode", precompose);
    });
    await Promise.all(
      [[apart], [`${apart}/`], [`${apart}/t`], [whole], ["top", `${apart}/d`]].map(async (folders) => {
        await cases.expectChanges(dir, folders);
        await cases.expectUntracked(dir, folders);
        await cases.expectTracked(dir, { folders });
        await cases.expectDiff(dir, { folders });
        await cases.expectDiff(dir, { folders, to: INDEX });
      }),
    );
    expect((await cases.expectUntracked(dir, [whole]))[0]).toEqual([`${whole}/d`, `${whole}/new`]);
  }
});

describe("GitRepository, names that differ in case alone under core.ignoreCase", () => {
  /** What the index holds, by name a text or a commit's id for a submodule, and what is on disk. */
  type Twins = readonly [title: string, index: Readonly<Record<string, string>>, disk: readonly string[]];
  const LINK = "1".repeat(40);

  /** The entries `index` in the index, `disk` on disk, each with its own name for its text. */
  function twins(index: Readonly<Record<string, string>>, disk: readonly string[]): string {
    const dir = cases.repo({ z: "z" });
    cases.git(dir, "config", "core.ignoreCase", "true");
    const entries = Object.entries(index).map(([name, text]) =>
      text === LINK ? `160000 ${LINK}\t${name}\n` : `100644 ${cases.blob(dir, text)}\t${name}\n`,
    );
    cases.gitIn(dir, entries.join(""), "update-index", "--add", "--index-info");
    cases.puts(dir, Object.fromEntries(disk.map((name) => [name, name])));
    return dir;
  }

  it.each<Twins>([
    ["files, one on disk", { A: "A", a: "a" }, ["a"]],
    ["files, the other on disk, others beside", { A: "A", a: "a", b: "b" }, ["A", "b", "c"]],
    ["files gone", { A: "A", a: "a" }, []],
    ["one file, of another name on disk", { "d/IN": "d/in" }, ["d/in", "d/new"]],
    ["folders", { "Foo/x": "Foo/x", "foo/y": "foo/y" }, ["foo/x", "foo/y", "foo/z", "foo/in/w"]],
    ["folders with files of one name", { "Foo/x": "foo/x", "foo/x": "2" }, ["foo/x"]],
    ["folders in folders", { "a/B/x": "1", "A/b/y": "1", "a/b/v": "1" }, ["a/b/x", "a/b/y", "a/b/v", "a/b/w", "a/n"]],
    ["a file and a folder", { a: "1", "A/x": "A/x" }, ["A/x", "A/y"]],
    ["a file and a folder, a file on disk", { A: "a", "a/x": "2" }, ["a"]],
    ["a file and a submodule", { S: "1", s: LINK }, ["s/y"]],
    ["a submodule and a file", { S: LINK, s: "1" }, ["s/y"]],
    ["submodules", { S: LINK, s: LINK }, ["s/y"]],
    ["a folder and a submodule", { "S/x": "1", s: LINK }, ["S/x", "S/y", "S/in/z"]],
    ["a submodule and a folder", { S: LINK, "s/x": "1" }, ["S/x", "S/y"]],
    ["a folder in one of another name", { "b/c": "1" }, ["B/b/A"]],
  ])("answers as git: %s", async (_title, index, disk) => {
    const dir = cases.kept(() => twins(index, disk));
    const folders = new Set(
      disk.flatMap((name) => name.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"))),
    );
    // Beside them one gone and a file, each asked for as a folder: git counts both in what the names share
    const alone = [...folders].flatMap((folder) => [[folder], [`${folder}/`], [folder, "none/"], [`${folder}/`, "z/"]]);
    await Promise.all(
      [undefined, ...alone, ...(folders.size > 1 ? [[...folders]] : [])].map(async (asked) => {
        await cases.expectUntracked(dir, asked);
        await cases.expectChanges(dir, asked);
      }),
    );
    await cases.expectTracked(dir);
    await cases.expectDiff(dir, {});
    await cases.expectDiff(dir, { format: "name-status" });
    const held = Object.keys(index);
    const folded = new Set(held.map((name) => name.toLowerCase()));
    const names = [
      ...held.filter((name) => index[name] !== LINK),
      ...disk.filter((name) => !folded.has(name.toLowerCase())),
    ];
    const says = await cases.states(dir, names);
    const repository = cases.repository(dir);
    const paths = names.map((name) => `${dir}/${name}`);
    const states = repository.statusSync(paths);
    expect(names.map((name, i) => [name, states[i]])).toEqual(names.map((name, i) => [name, says![i]]));
    expect(await repository.status(paths)).toEqual(states);
    expect(await repository.untracked()).toEqual(repository.untrackedSync());
  });

  it.each(["Foo", "foo"])("reads the .gitignore of the index that %s on disk names", async (folder) => {
    const other = folder === "Foo" ? "foo" : "Foo";
    let dir = cases.kept(() => {
      const dir = twins({ "Foo/.gitignore": "x*\n", "foo/.gitignore": "y*\n" }, [`${folder}/x1`, `${folder}/y1`]);
      cases.git(dir, "update-index", "--skip-worktree", "Foo/.gitignore", "foo/.gitignore");
      return dir;
    });
    const left = folder === "Foo" ? "Foo/y1" : "foo/x1";
    for (const marked of ["both", "one"]) {
      if (marked === "one") {
        dir = cases.next(dir, (dir) => {
          cases.git(dir, "update-index", "--no-skip-worktree", `${other}/.gitignore`);
        });
      }
      await Promise.all(
        [undefined, [folder], [`${folder}/`, "none/"]].map(async (asked) => {
          expect((await cases.expectUntracked(dir, asked))[0], marked).toEqual([left]);
          expect(await cases.expectChanges(dir, asked), marked).toContain(`?? ${left}`);
        }),
      );
    }
  });
});

it.each(["2", "4"])(
  "GitRepository lists a name of 4,095 bytes or more, whose flags hold 0xFFF, in an index of version %s",
  (version) => {
    const dir = cases.keptRepo({ a: "1\n" }, (dir) => {
      const blob = cases.git(dir, "rev-parse", "HEAD:a");
      for (const length of [4094, 4095, 4200]) {
        const name = `l/${"n".repeat(200)}/`.repeat(25).slice(0, length - 1) + "z";
        cases.git(dir, "update-index", "--add", "--cacheinfo", `100644,${blob},${name}`); // no file of it
      }
      cases.git(dir, "update-index", "--index-version", version);
    });
    const tracked = cases.repository(dir).trackedSync()?.toString();
    // z sorts after what it replaces in the longer names
    expect(tracked?.split("\0").map((name) => name.length)).toEqual([1, 4200, 4095, 4094, 0]);
    expect(tracked).toBe(cases.git(dir, "ls-files", "-z"));
  },
);

it.each([
  ["2", ["update-index", "--index-version", "2"]],
  ["4", ["update-index", "--index-version", "4"]],
  ["2, shared", ["update-index", "--index-version", "2", "--split-index"]],
])(
  "GitRepository throws GitRepositoryDamagedError where a name in an index of version %s holds a NUL",
  async (_name, write) => {
    const { dir, path } = cases.kept(() => {
      const dir = cases.repo({ ab_cd: "1\n", z: "1\n" });
      cases.git(dir, ...write);
      const shared = readdirSync(`${dir}/.git`).find((name) => name.startsWith("sharedindex."));
      const path = `${dir}/.git/${shared ?? "index"}`;
      const bytes = readFileSync(path);
      bytes[bytes.indexOf("ab_cd") + 2] = 0;
      const body = bytes.subarray(0, -20);
      writeFileSync(path, Buffer.concat([body, createHash("sha1").update(body).digest()]));
      return { dir, path };
    });
    const repository = cases.repository(dir);
    const damaged = expect.objectContaining({
      code: "EDAMAGED",
      path,
      object: null,
    });
    expect(() => repository.trackedSync()).toThrow(damaged);
    expect(() => repository.changesSync()).toThrow(GitRepositoryDamagedError);
    expect(() => repository.diffSync()).toThrow(GitRepositoryDamagedError);
    await expect(repository.status([`${dir}/z`])).rejects.toBeInstanceOf(GitRepositoryDamagedError);
  },
);

describe.each(BOTH_FORMATS)("GitRepository kept between calls, %s", (_name, init) => {
  it("reads the index as it is at each call: added, removed, reset, written in place", async () => {
    const dir = cases.copied(cases.keptRepo({ a: "1\n", b: "2\n" }, undefined, ...init));
    const kept = cases.repository(dir); // asked after each change, beside a new one that keeps nothing
    const names = ["a", "b"];
    const step = async (states: Record<string, GitFileStatus>) => {
      await cases.keepAnswers(() => cases.expectStates(dir, states));
      expect(kept.statusSync(names.map((name) => `${dir}/${name}`))).toEqual(names.map((name) => states[name]));
      expect(kept.trackedSync({ stage: true })).toEqual(cases.repository(dir).trackedSync({ stage: true }));
    };
    await step({ a: "clean", b: "clean" });
    cases.puts(dir, { a: "3\n" });
    await step({ a: "modified", b: "clean" });
    cases.git(dir, "add", "a");
    await step({ a: "clean", b: "clean" });
    cases.git(dir, "rm", "-q", "--cached", "b");
    await step({ a: "clean", b: "untracked" });
    cases.git(dir, "reset", "-q");
    await step({ a: "modified", b: "clean" });
    cases.git(dir, "checkout", "-q", "--", "a");
    utimesSync(`${dir}/a`, PAST, PAST);
    cases.git(dir, "update-index", "-q", "--refresh");
    await step({ a: "clean", b: "clean" });
    setFirstIndexedSize(`${dir}/.git/index`, 99); // in place: the same file, the size of "a" as no file has it
    await cases.keepAnswers(async () =>
      expect(cases.git(dir, "--no-optional-locks", "diff-files", "--name-only")).toBe("a"),
    );
    expect(kept.statusSync([`${dir}/a`])).toEqual(["modified"]);
  });

  it("reads again an index written in place at the same size as soon as it was read", () => {
    const marks = ["-x", "+x"];
    const made = cases.keptRepo(
      { a: "1\n" },
      (dir) => {
        for (const mark of marks) {
          cases.git(dir, "update-index", `--chmod=${mark}`, "a");
          writeFileSync(`${dir}/index${mark}`, readFileSync(`${dir}/.git/index`));
        }
      },
      ...init,
    );
    const dir = cases.copied(made);
    const index = `${dir}/.git/index`;
    const kept = cases.repository(dir);
    const mode = () => kept.trackedSync({ stage: true })?.toString("latin1", 0, 6);
    const modes = marks.map((mark) => readFileSync(`${dir}/index${mark}`));
    expect(modes[0]!.length).toBe(modes[1]!.length);
    const answers = Array.from({ length: IN_ONE_TICK }, () =>
      modes.map((bytes) => {
        writeFileSync(index, bytes);
        return [mode(), mode(), mode()]; // kept from the second on
      }),
    );
    expect(answers).toEqual(answers.map(() => ["100644", "100755"].map((told) => [told, told, told])));
  });

  it("answers from one parse of an index it reads unchanged: versions 2 to 4, split, sparse", async () => {
    // Each made of the one before it
    const variants: [string, version: number, ...string[][]][] = [
      ["version 2", 2, ["update-index", "--index-version", "2"]],
      ["version 3", 3, ["update-index", "--skip-worktree", "a"]],
      ["version 4", 4, ["update-index", "--no-skip-worktree", "a"], ["update-index", "--index-version", "4"]],
      ["split", 2, ["update-index", "--index-version", "2"], ["update-index", "--split-index"]],
      ["sparse", 3, ["update-index", "--no-split-index"], ["sparse-checkout", "set", "--cone", "--sparse-index", "d"]],
    ];
    const after = stepped(
      () => {
        const dir = cases.repo({ a: "1\n", "d/b": "2\n", "d/e/c": "3\n", "x/y": "4\n" }, ...init);
        cases.puts(dir, { "d/b": "changed\n", new: "5\n" });
        return dir;
      },
      variants.map(
        ([, , ...steps]) =>
          (dir) =>
            steps.forEach((step) => cases.git(dir, ...step)),
      ),
    );
    const states: Record<string, GitFileStatus> = { a: "clean", "d/b": "modified", "d/e/c": "clean", new: "untracked" };
    for (const [i, [variant, version]] of variants.entries()) {
      const dir = after(i + 1);
      const index = readFileSync(`${dir}/.git/index`);
      expect([index[7], index.includes("link"), index.includes("sdir")], variant).toEqual([
        version,
        variant === "split",
        variant === "sparse",
      ]);
      await cases.expectStates(dir, states);
      const kept = cases.repository(dir);
      for (let call = 0; call < 3; ++call) {
        // kept from the second call: the calls after read its one parse
        const paths = Object.keys(states).map((name) => `${dir}/${name}`);
        expect(kept.statusSync(paths), variant).toEqual(Object.values(states));
        expect(kept.statusSync([dir]), variant).toEqual(["tracked"]); // the top, as the index holds entries
        expect(kept.trackedSync({ stage: true }), variant).toEqual(cases.repository(dir).trackedSync({ stage: true }));
      }
    }
  });
});

it("answers names below folders that share their start with folders nothing is asked of", async () => {
  const dir = cases.keptRepo(
    { "a/x": "1\n", "a.b/y": "2\n", "ab/c": "3\n", "ab/d/e": "4\n", abc: "5\n", "b/ab/c": "6\n" },
    (dir) => cases.puts(dir, { "ab/d/e": "changed\n", "ab/new": "7\n", "b/ab/c": "changed\n" }),
  );
  await cases.expectStates(dir, {
    "ab/c": "clean",
    "ab/d/e": "modified",
    "ab/new": "untracked",
    abc: "clean",
    "b/ab/c": "modified",
    "a.b/y": "clean",
  });
});

// Windows: renaming over an index a read holds open is refused there.
it.skipIf(isWindows)("judges each index read by its own time while it is replaced between two versions", async () => {
  const old = new Date(1e12);
  const made = cases.keptRepo({ f: "bbbb\n", g: "g\n" }, (dir) => {
    cases.git(dir, "config", "core.trustctime", "false");
    utimesSync(`${dir}/f`, old, old);
    cases.git(dir, "update-index", "-q", "--refresh");
    writeFileSync(`${dir}/f`, "cccc\n"); // its stat as indexed, its content not
    utimesSync(`${dir}/f`, old, old);
  });
  const dir = cases.copied(made);
  // A: as old as f, so f is racy and read: modified. B: newer, g out of it: f judged by its stat alone
  writeFileSync(`${dir}/A`, readFileSync(`${dir}/.git/index`));
  cases.git(dir, "rm", "-q", "--cached", "g");
  writeFileSync(`${dir}/B`, readFileSync(`${dir}/.git/index`));
  const newer = new Date(1e12 + 1e6);
  const put = (from: string, when: Date) => {
    writeFileSync(`${dir}/.git/index`, readFileSync(`${dir}/${from}`));
    utimesSync(`${dir}/.git/index`, when, when);
  };
  const a = { f: "modified", g: "clean" } as const;
  put("A", old);
  await cases.keepAnswers(() => cases.expectStates(dir, a));
  const b = { f: "clean", g: "untracked" } as const;
  put("B", newer);
  await cases.keepAnswers(() => cases.expectStates(dir, b));
  const stop = new Int32Array(new SharedArrayBuffer(4));
  const swapper = new Worker(
    `const { copyFileSync, renameSync, utimesSync } = require("node:fs");
    const { dir, a, b, stop } = require("node:worker_threads").workerData;
    const put = (from, when) => {
      copyFileSync(from, dir + "/.git/index.new");
      utimesSync(dir + "/.git/index.new", when, when);
      renameSync(dir + "/.git/index.new", dir + "/.git/index");
    };
    while (Atomics.load(stop, 0) === 0) { put(dir + "/A", a); put(dir + "/B", b); }`,
    { eval: true, workerData: { dir, a: old.getTime() / 1000, b: newer.getTime() / 1000, stop } },
  );
  const kept = cases.repository(dir);
  const seen = new Set<string>();
  // A busy machine starts the other thread late: on until both were read
  for (let i = 0, end = Date.now() + 10_000; i < 5000 || (seen.size < 2 && Date.now() < end); ++i) {
    const repository = i % 2 === 0 ? kept : cases.repository(dir);
    seen.add(repository.statusSync([`${dir}/f`, `${dir}/g`]).join());
  }
  Atomics.store(stop, 0, 1);
  await new Promise((resolve) => swapper.once("exit", resolve));
  const either = new Set([Object.values(a).join(), Object.values(b).join()]);
  expect([...seen].sort()).toEqual([...either].sort()); // each index's answer, and no other
});
