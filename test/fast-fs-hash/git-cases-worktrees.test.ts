import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

import { GitRepository, type GitWorktree } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, FORMATS, GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-cases-worktrees");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

/** A folder of its own holding a repository of one commit, `m`, and beside it the work trees linked to that. */
function parent(names: readonly string[] = [], ...init: readonly string[]): string {
  const made = cases.repo({ a: "1\n" }, ...init);
  const top = `${made}-all`;
  mkdirSync(top);
  renameSync(made, `${top}/m`);
  for (const name of names) {
    cases.git(`${top}/m`, "worktree", "add", "-q", "--detach", "--no-checkout", `../${name}`);
  }
  return top;
}

/** The marks of each work tree by its folder's name. */
function marks(trees: readonly GitWorktree[]): Record<string, string> {
  return Object.fromEntries(
    trees.map((tree) => {
      const branch = tree.branch?.replace("refs/heads/", "") ?? (tree.detached ? "detached" : "none");
      const lock = tree.locked === null ? "" : ` locked(${tree.locked})`;
      return [basename(tree.path), `${branch}${tree.bare ? " bare" : ""}${lock}${tree.prunable ? " prunable" : ""}`];
    }),
  );
}

describe.each(BOTH_FORMATS)("GitRepository.worktrees, %s", (_name, init) => {
  it("lists them on a branch, detached, on a branch not born, locked, with odd names", async () => {
    const top = parent([], ...init);
    const add = (...args: string[]) => cases.git(`${top}/m`, "worktree", "add", "-q", ...args);
    add("../b");
    add("--detach", "../d");
    add("--orphan", "-b", "born-not", "../o");
    add("--lock", "--reason", "two\nlines", "--detach", "../l");
    add("-b", "n1", "../.x  weird% $ name");
    add("-b", "n2", "../in/b"); // a second record named b
    add("-b", "n3", "../é ü");
    const trees = await cases.expectWorktrees(`${top}/m`);
    expect(trees.map((tree) => tree.path.slice(top.length + 1)).sort()).toEqual(
      ["m", "b", "d", "o", "l", ".x  weird% $ name", "in/b", "é ü"].sort(),
    );
    expect(marks(trees.filter((tree) => !tree.path.includes("in/")))).toEqual({
      m: "main",
      b: "b",
      d: "detached",
      o: "born-not",
      l: "detached locked(two\nlines)",
      ".x  weird% $ name": "n1",
      "é ü": "n3",
    });
    mkdirSync(`${top}/b/below`);
    await Promise.all(
      ["b", "b/below", "m/.git", "m/.git/worktrees/b", "m/.git/worktrees", "m/.git/objects"].map(async (root) => {
        expect(await cases.expectWorktrees(`${top}/${root}`)).toEqual(trees);
      }),
    );
  });

  it("names the branch of one in the middle of a rebase or a bisect as git does", async () => {
    const top = parent([], ...init);
    const tree = `${top}/r`;
    cases.git(`${top}/m`, "worktree", "add", "-q", "-b", "side", "../r");
    cases.puts(`${top}/m`, { a: "main\n" });
    cases.commit(`${top}/m`);
    cases.puts(tree, { a: "side\n" });
    cases.commit(tree);
    expect(() => cases.git(tree, "rebase", "-q", "main")).toThrow("exit 1:");
    expect(marks(await cases.expectWorktrees(tree))).toEqual({ m: "main", r: "detached" });
    cases.git(tree, "rebase", "--abort");
    cases.git(tree, "bisect", "start", "-q", "HEAD", "HEAD~1");
    await cases.expectWorktrees(tree);
    await cases.expectRefs(tree, ["HEAD", "refs/bisect/bad", "side"]);
  });

  it("answers as git where its records lie apart, the main one is bare by its own config, or all moved", async () => {
    const apart = `${cases.dir}/apart-${init.length}-${init[0]?.slice(-3)}`;
    mkdirSync(apart);
    cases.git(apart, "init", "-q", "-b", "main", ...init, "--separate-git-dir", `${apart}/git`, "m");
    cases.commit(`${apart}/m`);
    cases.git(`${apart}/m`, "worktree", "add", "-q", "--detach", "../l");
    await Promise.all(
      ["m", "l", "git"].map(async (root) => {
        expect(await cases.expectWorktrees(`${apart}/${root}`)).toHaveLength(2);
      }),
    );

    const top = parent(["l"], ...init);
    cases.git(`${top}/m`, "config", "extensions.worktreeConfig", "true");
    cases.git(`${top}/m`, "config", "--worktree", "core.bare", "true");
    await Promise.all(
      ["m", "l"].map(async (root) => {
        expect((await cases.expectWorktrees(`${top}/${root}`))[0]?.bare).toBe(true);
      }),
    );
    cases.git(`${top}/m`, "config", "--worktree", "core.bare", "false");
    mkdirSync(`${top}/z`);
    for (const name of ["m", "l"]) {
      renameSync(`${top}/${name}`, `${top}/z/${name}`);
    }
    expect(marks(await cases.expectWorktrees(`${top}/z/m`))).toEqual({ m: "main", l: "detached prunable" });
  });
});

describe("GitRepository.worktrees over records written by hand", () => {
  it.each([
    ["a lock's reason", "locked", ""],
    ["a branch", "HEAD", "ref: refs/heads/"],
    ["a path", "gitdir", "/gone/"],
  ])("has no answer where %s is not UTF-8, which a string cannot hold", async (_what, file, before) => {
    const top = parent(["w"]);
    const repository = cases.repository(`${top}/m`);
    expect(repository.worktreesSync()).toHaveLength(2);
    writeFileSync(`${top}/m/.git/worktrees/w/${file}`, Buffer.concat([Buffer.from(before), Buffer.from([0xe9, 0x0a])]));
    expect(cases.git(`${top}/m`, "worktree", "list", "--porcelain", "-z")).toContain("\u{fffd}");
    expect([repository.worktreesSync(), await repository.worktrees()]).toEqual([null, null]);
  });

  it("reads a lock's text, what a gitdir or HEAD file holds, and what is missing, as git does", async () => {
    const names = ["why", "cr", "ends", "blank", "g0", "g1", "gcr", "gsp", "gdir", "h0", "hjunk", "c0", "rel"];
    const top = cases.kept(() => {
      const top = parent(names);
      const record = (name: string, file: string) => `${top}/m/.git/worktrees/${name}/${file}`;
      writeFileSync(record("why", "locked"), "why");
      writeFileSync(record("cr", "locked"), "why\r\n");
      writeFileSync(record("ends", "locked"), "why\n\n\n");
      writeFileSync(record("blank", "locked"), "\n");
      unlinkSync(record("g0", "gitdir"));
      writeFileSync(record("g1", "gitdir"), "");
      writeFileSync(record("gcr", "gitdir"), `${top}/gcr/.git\r\n`);
      writeFileSync(record("gsp", "gitdir"), `${top}/gsp/.git  \n`);
      writeFileSync(record("gdir", "gitdir"), `${top}/gdir\n`);
      unlinkSync(record("h0", "HEAD"));
      writeFileSync(record("hjunk", "HEAD"), "junk\n");
      unlinkSync(record("c0", "commondir"));
      cases.puts(top, { "m/.git/worktrees/stray": "x" });
      mkdirSync(`${top}/m/.git/worktrees/empty`);
      return top;
    });

    const listed = marks(await cases.expectWorktrees(`${top}/m`));
    expect([listed.why, listed.cr, listed.ends, listed.blank]).toEqual([
      "detached locked(why)",
      "detached locked(why)",
      "detached locked(why)",
      "detached locked()",
    ]);
  });

  it.skipIf(isWindows)("follows as many links in a record's relative gitdir as git, none past them", async () => {
    const top = parent(["in"]);
    mkdirSync(`${top}/links`);
    for (let i = 1; i <= 34; ++i) {
      symlinkSync(i === 1 ? "../in" : String(i - 1), `${top}/links/${i}`);
    }
    const paths: string[] = [];
    for (const count of [33, 34]) {
      writeFileSync(`${top}/m/.git/worktrees/in/gitdir`, `../../../../links/${count}/.git\n`);
      paths.push((await cases.expectWorktrees(`${top}/m`)).at(-1)?.path ?? "none");
    }
    expect(paths.map((path) => basename(path))).toEqual(["in", ""]);
  });

  it("fails where git dies on the common directory a record names: empty, or below a missing folder", async () => {
    for (const text of ["", "/none-385/deep", " ../.."]) {
      const dir = cases.repo({ a: "1\n" });
      cases.git(dir, "worktree", "add", "-q", "-b", "in", "in");
      writeFileSync(`${dir}/.git/info/exclude`, "");
      writeFileSync(`${dir}/.git/worktrees/in/commondir`, text);
      expect(await cases.ask(dir, ["ls-files", "-z", "--others"]), text).toBeNull();
      // --directory lists a folder of no entries whole, unopened: "in/" (a gap, as git dies looking for a repository)
      const repository = cases.repository(dir);
      expect([{}, { ignored: true }, { excludeStandard: false }].map((form) => repository.untrackedSync(form))).toEqual(
        [null, null, null],
      );
      await cases.expectChanges(dir);
      expect(await cases.ask(`${dir}/in`, ["rev-parse", "HEAD"]), text).toBeNull();
      const kept = cases.repository(`${dir}/in`);
      expect(kept.infoSync(), text).toBeNull();
      writeFileSync(`${dir}/.git/worktrees/in/commondir`, "../..\n");
      const common = await cases.ask(`${dir}/in`, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      expect(kept.infoSync()?.commonDir, `${text}, the record fixed`).toBe(common?.toString().trim());
    }
  });

  it("reads each one's HEAD by the common directory its own record names, as git: no commit where that holds no refs", async () => {
    const other = cases.repo({ a: "2\n" });
    cases.git(other, "branch", "in");
    const theirs = cases.git(other, "rev-parse", "HEAD").trim();
    const states: [string, string | null, "none" | "ours" | "theirs" | "dies"][] = [
      ["written by git", "../..\n", "ours"],
      ["no line end", "../..", "ours"],
      ["a trailing slash", "../../", "ours"],
      ["CRLF", "../..\r\n", "ours"],
      ["a blank after it", "../.. \n", "none"],
      ["absent", null, "none"],
      ["the record itself", ".", "none"],
      ["a missing folder", "/none-385", "none"],
      ["a missing folder, relative", "../../none", "none"],
      ["a file", "../../HEAD", "none"],
      ["a folder of no refs", "../../refs", "none"],
      ["another repository's", `${other}/.git`, "theirs"],
      ["empty", "", "dies"],
      ["below a missing folder", "/none-385/deep", "dies"],
      ["a blank before it", " ../..", "dies"],
    ];
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "worktree", "add", "-q", "-b", "in", "in");
    const ours = cases.git(dir, "rev-parse", "HEAD").trim();
    const record = `${dir}/.git/worktrees/in/commondir`;
    for (const [what, text, head] of states) {
      if (text === null) {
        unlinkSync(record);
      } else {
        writeFileSync(record, text);
      }
      const trees = await cases.expectWorktrees(dir);
      const expected = head === "ours" ? ours : head === "theirs" ? theirs : null;
      expect(head === "dies" ? trees : trees.map((tree) => [tree.head, tree.branch]), what).toEqual(
        head === "dies"
          ? []
          : [
              [ours, "refs/heads/main"],
              [expected, "refs/heads/in"],
            ],
      );
      await cases.expectWorktrees(`${dir}/in`);
    }
  });

  it("answers again as git once a record's commondir is changed, removed or written back", async () => {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "worktree", "add", "-q", "-b", "in", "in");
    const record = `${dir}/.git/worktrees/in/commondir`;
    const repository = cases.repository(dir);
    const heads = () => {
      const trees = repository.worktreesSync();
      return trees && trees.map((tree) => tree.head);
    };
    const ours = cases.git(dir, "rev-parse", "HEAD").trim();
    expect(heads()).toEqual([ours, ours]);
    writeFileSync(record, "../.x\n"); // as long as git's, so only the text tells
    expect(heads()).toEqual([ours, null]);
    unlinkSync(record);
    expect(heads()).toEqual([ours, null]);
    writeFileSync(record, "");
    expect(heads()).toBeNull();
    writeFileSync(record, "../..\n");
    expect(heads()).toEqual([ours, ours]);
    expect(await repository.worktrees()).toEqual(await cases.expectWorktrees(dir));
  });

  it("keeps a record's commondir as first read until clear(), a repository not revalidated", () => {
    const dir = cases.repo({ a: "1\n" });
    cases.git(dir, "worktree", "add", "-q", "-b", "in", "in");
    const repository = new GitRepository({ root: dir, env: cases.env, revalidate: false });
    const heads = () => repository.worktreesSync()?.map((tree) => tree.head);
    const head = cases.git(dir, "rev-parse", "HEAD").trim();
    expect(heads()).toEqual([head, head]);
    writeFileSync(`${dir}/.git/worktrees/in/commondir`, "../.x\n");
    expect(heads()).toEqual([head, head]);
    repository.clear();
    expect(heads()).toEqual([head, null]);
    // One made since is by the disk as it is then, though the one before holds what it shares
    writeFileSync(`${dir}/.git/worktrees/in/commondir`, "../..\n");
    const next = new GitRepository({ root: dir, env: cases.env, revalidate: false });
    expect(next.worktreesSync()?.map((tree) => tree.head)).toEqual([head, head]);
    repository.dispose();
  });

  it.skipIf(isWindows || process.getuid?.() === 0)(
    "reads a record's commondir again once it can be read, a repository not revalidated too",
    async () => {
      const dir = cases.repo({ a: "1\n" });
      cases.git(dir, "worktree", "add", "-q", "-b", "in", "in");
      const record = `${dir}/.git/worktrees/in/commondir`;
      const repository = new GitRepository({ root: dir, env: cases.env, revalidate: false });
      chmodSync(record, 0o000);
      try {
        expect(await cases.ask(dir, ["worktree", "list", "--porcelain", "-z"])).toBeNull();
        expect(repository.worktreesSync()).toBeNull();
      } finally {
        chmodSync(record, 0o644);
      }
      expect(repository.worktreesSync()).toEqual(await cases.expectWorktrees(dir));
    },
  );

  it.skipIf(isWindows).each([
    ["the record's folder", "worktrees/in"],
    ["the folder of the records", "worktrees"],
  ])("reads the HEAD of a record reached by a link (%s) by where the link leads, as git", async (_what, linked) => {
    const top = cases.kept(() => {
      const top = parent();
      cases.git(`${top}/m`, "worktree", "add", "-q", "-b", "in", "../in");
      mkdirSync(`${top}/moved/deep`, { recursive: true });
      renameSync(`${top}/m/.git/${linked}`, `${top}/moved/deep/${basename(linked)}`);
      symlinkSync(`${top}/moved/deep/${basename(linked)}`, `${top}/m/.git/${linked}`);
      return top;
    });
    const trees = await cases.expectWorktrees(`${top}/m`);
    expect(trees.map((tree) => [basename(tree.path), tree.head === null, tree.branch])).toEqual([
      ["m", false, "refs/heads/main"],
      ["in", true, "refs/heads/in"],
    ]);
  });

  it("reads the linked ones from one of them where the main one's commondir is '.' and the refs are named elsewhere", async () => {
    const { other, dir } = cases.kept(() => {
      const other = cases.repo({ a: "2\n" });
      const dir = cases.repo({ a: "1\n" });
      cases.git(dir, "worktree", "add", "-q", "-b", "in", "in");
      writeFileSync(`${dir}/.git/commondir`, ".");
      return { other, dir };
    });
    // asked from the main tree, git 2.56.1 crashes here (BUG in refs.c): asked from the linked one only
    const env = { ...cases.env, GIT_REFERENCE_BACKEND: `files://${other}/.git` };
    const trees = await cases.expectWorktrees(`${dir}/in`, env);
    expect(trees.map((tree) => [tree.head, tree.branch, tree.detached])).toEqual([
      [null, null, true],
      [null, null, true],
    ]);
  });

  it("fails where git dies on the common directory of a tracked file's place or of a nested .git folder", async () => {
    for (const text of ["", "/none-385/deep"]) {
      const dir = cases.repo({ a: "1\n", f: "1\n" });
      rmSync(`${dir}/f`);
      cases.git(dir, "worktree", "add", "-q", "-b", "in", "f");
      writeFileSync(`${dir}/.git/info/exclude`, "f/\n");
      writeFileSync(`${dir}/.git/worktrees/f/commondir`, text);
      expect(await cases.ask(dir, ["status", "--porcelain", "-z", "--untracked-files=no"]), text).toBeNull();
      expect(await cases.ask(dir, ["diff", "--name-only", "-z"]), text).toBeNull();
      const repository = cases.repository(dir);
      expect(repository.changesSync({ untracked: "no" }), text).toBeNull();
      expect(repository.statusSync([`${dir}/f`]), text).toEqual(["unknown"]);

      const nest = cases.repo({ a: "1\n" });
      cases.git(cases.dir, "init", "-q", `${nest}/in`);
      writeFileSync(`${nest}/.git/info/exclude`, "");
      writeFileSync(`${nest}/in/.git/commondir`, text);
      expect(await cases.ask(nest, ["ls-files", "-z", "--others"]), text).toBeNull();
      expect(cases.repository(nest).untrackedSync(), text).toBeNull();
    }
  });

  it("calls prunable one whose folder or .git is gone, unless it is locked", async () => {
    const top = cases.kept(() => {
      const top = parent(["gone", "kept", "no-git", "elsewhere", "a-folder"]);
      cases.git(`${top}/m`, "worktree", "lock", "../kept");
      for (const name of ["gone", "kept"]) {
        rmSync(`${top}/${name}`, { recursive: true });
      }
      unlinkSync(`${top}/no-git/.git`);
      writeFileSync(`${top}/elsewhere/.git`, "gitdir: /nowhere\n");
      unlinkSync(`${top}/a-folder/.git`);
      mkdirSync(`${top}/a-folder/.git`);
      return top;
    });
    expect(marks(await cases.expectWorktrees(`${top}/m`))).toEqual({
      m: "main",
      gone: "detached prunable",
      kept: "detached locked()",
      "no-git": "detached prunable",
      elsewhere: "detached",
      "a-folder": "detached",
    });
  });

  it.runIf(gitIs(48))("reads records written relative, which go on where all moved", async () => {
    const top = parent();
    cases.git(`${top}/m`, "worktree", "add", "-q", "--relative-paths", "--detach", "../l");
    expect(marks(await cases.expectWorktrees(`${top}/l`))).toEqual({ m: "main", l: "detached" });
    mkdirSync(`${top}/z`);
    for (const name of ["m", "l"]) {
      renameSync(`${top}/${name}`, `${top}/z/${name}`);
      if (name === "l") {
        for (const root of ["z/m", "z/l"]) {
          expect(marks(await cases.expectWorktrees(`${top}/${root}`))).toEqual({ m: "main", l: "detached" });
        }
      }
    }
  });
});

describe("GitRepository where the work tree is not the folder of its .git", () => {
  const top = `${cases.dir}/elsewhere`;

  beforeAll(() => {
    cases.puts(top, { "m/.gitattributes": "* k=beside\n", "m/.gitignore": "*.log\n", "m/a": "1\n" });
    cases.git(top, "init", "-q", "-b", "main", ...FORMATS[0]![1], "m");
    cases.commit(`${top}/m`);
    cases.puts(top, { "m/a": "changed\n", "m/new": "", "w/a": "2\n", "w/.gitattributes": "* k=there\n" });
  });

  it.each([
    ["core.worktree", "../../w"],
    ["core.worktree", `${top}/w`],
    ["core.bare", "true"],
  ])("answers as git, to which the files beside the .git are outside it: %s %s", async (key, value) => {
    const root = `${top}/m`;
    cases.git(root, "config", key, value);
    try {
      expect(await cases.ask(root, ["ls-files", "--", `${root}/a`])).toBe(null);
      const paths = [`${root}/a`, `${root}/new`];
      const none = [null, null, "unknown"];
      expect(await cases.expectPlaced(root, paths)).toEqual({ [paths[0]!]: none, [paths[1]!]: none });
      expect(await cases.expectTracked(root)).toEqual([".gitattributes", ".gitignore", "a"]);
      await cases.expectUntracked(root);
      await cases.expectRefs(root, ["HEAD", "main"]);
      await cases.expectWorktrees(root);
      expect(cases.repository(root).configSync()).toEqual(await cases.configEntries(root));
    } finally {
      cases.puts(root, { ".git/config": "[core]\n\trepositoryformatversion = 0\n\tbare = false\n" });
    }
  });

  it("goes on where core.worktree names the folder of its .git itself", async () => {
    const root = `${top}/m`;
    for (const value of ["..", root, "../../m"]) {
      cases.puts(root, {
        ".git/config": `[core]\n\trepositoryformatversion = 0\n\tworktree = ${value}\n`,
      });
      await cases.expectStates(root, { a: "modified", new: "untracked", ".gitignore": "clean" });
      expect(await cases.expectAttributes(root, ["a"])).toEqual({ a: "beside" });
      expect(await cases.expectTracked(root)).toEqual([".gitattributes", ".gitignore", "a"]);
    }
  });

  it.skipIf(isWindows)("answers for the repository a root leads to by a link", async () => {
    symlinkSync("m", `${top}/link`);
    cases.puts(top, { "m/.git/config": "[core]\n\trepositoryformatversion = 0\n\tbare = false\n" });
    expect(await cases.expectTracked(`${top}/link`)).toEqual([".gitattributes", ".gitignore", "a"]);
    expect(await cases.expectWorktrees(`${top}/link`)).toHaveLength(1);
    await cases.expectRefs(`${top}/link`, ["HEAD"]);
  });
});
