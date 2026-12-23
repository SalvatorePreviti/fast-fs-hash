import {
  lutimesSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename } from "node:path";

import type { GitDiffFormat, GitDiffOptions, GitFileStatus } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, GitCases, INDEX } from "./_git-cases";
import { IN_ONE_TICK } from "./_in-one-tick";

const cases = new GitCases("git-cases-replaced");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

type Env = GitCases["env"];

/** Four commits on main, `ids`, and `other`, whose one parent is the first. */
interface Repo {
  readonly dir: string;
  readonly ids: readonly string[];
  readonly other: string;
}

/** Those of two formats are asked of git at once, as raw-numstat. */
const DIFFS: readonly (readonly [options: GitDiffOptions, formats: readonly GitDiffFormat[]])[] = [
  [{}, ["raw", "numstat"]],
  [{ renames: true }, ["raw", "numstat"]],
  [{ untracked: true, renames: true }, ["raw-numstat"]],
  [{ to: INDEX }, ["raw", "raw-numstat"]],
  [{ from: "HEAD~1", to: "HEAD" }, ["raw-numstat"]],
  [{ from: "other", to: "HEAD", renames: true }, ["numstat"]],
  [{ from: "other", to: "HEAD", mergeBase: true }, ["name-status"]],
];

/** The raw lines a raw-numstat list starts with: two names after a rename's or a copy's letter. */
const RAW = /^(?::[^\0]+ [RC]\d+\0[^\0]+\0[^\0]+\0|:[^\0]+ [A-Z]\d*\0[^\0]+\0)*/;

/** The one repository made by `init`, which every row only reads. */
const made = (init: readonly string[]): Repo => cases.shared(`commits ${init.join(" ")}`, () => commits(init));

function commits(init: readonly string[]): Repo {
  const dir = cases.init(...init);
  const ids: string[] = [];
  const time = (n: number) => `${1_700_000_000 + n} +0000`;
  for (let i = 0; i < 4; ++i) {
    cases.puts(dir, { a: `a${i}\n`, b: "b\n", "s/x": `x${i >> 1}\n`, "s/t/y": "y\n" });
    cases.git(dir, "add", "-A");
    cases.git(dir, "commit", "-q", "-m", `m${i}`, "--date", time(i));
    ids.push(cases.git(dir, "rev-parse", "HEAD"));
  }
  const other = cases.git(dir, "commit-tree", `${ids[1]}^{tree}`, "-p", ids[0]!, "-m", "other");
  cases.git(dir, "update-ref", "refs/heads/other", other);
  cases.git(dir, "tag", "-a", "-m", "t", "v1", ids[2]!);
  cases.git(dir, "repack", "-adq"); // each copy has one pack in place of a file for each object
  return { dir, ids, other };
}

const replace = (repo: Repo, of: string, by: string, base = "refs/replace/") =>
  cases.git(repo.dir, "update-ref", `${base}${of}`, by);

/** The type and the text git has of each of `names`, asked at once: null for one it finds no object of, all where it
 *  ends at one. */
function textsAtOnce(root: string, names: readonly string[], env: Env): (string | null)[] {
  const input = names.map((name) => `${name}\n`).join("");
  const { code, out } = cases.askSync(root, ["cat-file", "--batch"], { ...env, PWD: root }, input);
  if (code !== 0) {
    return names.map(() => null);
  }
  const said = out.toString("latin1");
  const texts: (string | null)[] = [];
  for (let at = 0; at < said.length;) {
    const start = said.indexOf("\n", at) + 1;
    const [, type, size] = /^[0-9a-f]+ ([a-z]+) (\d+)$/.exec(said.slice(at, start - 1)) ?? [];
    texts.push(type === undefined ? null : `${type} ${said.slice(start, start + Number(size))}`);
    at = type === undefined ? start : start + Number(size) + 1;
  }
  return texts;
}

/** Expects what git says of the objects and the history, and gives how many commits git log lists from HEAD, null where
 *  it fails, with the type and text git has of each of `names`. One git answers for all of them but those it names no
 *  object for, unless `apart`: for one it keeps what an object was first taken for. */
async function expectHistory(
  { dir, ids, other }: Repo,
  names: readonly string[] = [],
  env: Env = cases.env,
  root = dir,
  apart = false,
): Promise<{ log: number | null; read: (string | null)[] }> {
  const ask = async (...args: string[]) => (await cases.ask(root, args, env))?.toString("latin1") ?? null;
  const lines = async (...args: string[]) => (await ask(...args))?.split("\n").filter(Boolean) ?? null;
  const repository = cases.repository(root, env);
  const parsed = async (options: readonly string[], asked: readonly string[]) => {
    // Ends at one that names nothing, and takes but one with an option
    const all = apart || options.length > 0 ? null : await lines("rev-parse", ...options, ...asked);
    return all?.length === asked.length
      ? all
      : Promise.all(
          asked.map(async (name) => (await lines("rev-parse", ...options, "--verify", "-q", name))?.[0] ?? null),
        );
  };
  const textOf = async (name: string) => {
    const type = (await ask("cat-file", "-t", name))?.trim();
    return type === undefined ? null : `${type} ${await ask("cat-file", type, name)}`;
  };
  // HEAD~3 alone: the one a shorter history lacks
  const most = ["HEAD", "HEAD~1", "HEAD^{tree}", "v1^{commit}", "HEAD:a", "HEAD:s/x", ...ids, ...names];
  const revisions = ["HEAD~3", ...most];
  const treed = ["HEAD", "HEAD~1", "v1", ids[0]!];
  const first = apart ? revisions.map(() => null) : textsAtOnce(root, revisions, env);
  const [texts, trees, deep, rest, shorts, log, firstParents, bases, counts, above, merged] = await Promise.all([
    Promise.all(first.map((text, i) => text ?? textOf(revisions[i]!))),
    Promise.all(treed.map((name) => ask("ls-tree", "-z", "-r", "--full-tree", name))),
    parsed([], ["HEAD~3"]),
    parsed([], most),
    parsed(["--short"], treed),
    lines("log", "--format=%H", "HEAD"),
    lines("log", "--format=%H", "--first-parent", "HEAD", "^other"),
    lines("merge-base", "--all", "HEAD", other),
    ask("rev-list", "--left-right", "--count", "HEAD...other"),
    lines("rev-list", "HEAD"),
    lines("for-each-ref", "--format=%(refname)", "--merged=HEAD", "refs/heads/"),
  ]);

  const resolved = [...deep, ...rest];
  expect(repository.resolveSync(revisions)!.map((id) => id ?? null)).toEqual(resolved);
  expect(await repository.resolve(revisions)).toEqual(repository.resolveSync(revisions));
  expect(repository.shortIdsSync(revisions, { length: 64 })!.map((id) => id ?? null)).toEqual(resolved); // whole ids
  const objects = repository.readSync(revisions)!;
  expect(objects.map((one) => (one ? `${one.type} ${one.data.toString("latin1")}` : null))).toEqual(texts);
  expect(objects.map((one) => one?.id ?? null)).toEqual(resolved.map((id, i) => (texts[i] === null ? null : id)));
  expect(await repository.read(revisions)).toEqual(objects);
  for (const [i, name] of treed.entries()) {
    const [tree, short] = [trees[i], shorts[i]];
    expect(repository.treeSync(name, { recursive: true })?.toString("latin1") ?? null, `tree ${name}`).toBe(tree);
    expect((await repository.tree(name, { recursive: true }))?.toString("latin1") ?? null).toBe(tree);
    expect([repository.shortIdSync(name), await repository.shortId(name)], name).toEqual([short, short]);
  }
  expect(repository.logSync()).toEqual(log);
  expect(await repository.log()).toEqual(log);
  expect(repository.logSync({ from: "HEAD", not: "other", firstParent: true })).toEqual(firstParents);
  const based = [repository.mergeBasesSync("HEAD", other), await repository.mergeBases("HEAD", other)];
  expect(based).toEqual([bases, bases]);
  const [ahead, behind] = counts?.trim().split("\t").map(Number) ?? [];
  const apartBy = counts && { ahead, behind };
  const ours = [repository.aheadBehindSync("HEAD", "other"), await repository.aheadBehind("HEAD", "other")];
  expect(ours).toEqual([apartBy, apartBy]);
  const isAbove = above?.includes(ids[0]!) ?? null;
  const told = [repository.isAncestorSync(ids[0]!, "HEAD"), await repository.isAncestor(ids[0]!, "HEAD")];
  expect(told).toEqual([isAbove, isAbove]);
  expect(repository.mergedIntoSync("HEAD", { prefix: "refs/heads/" })?.map((ref) => ref.name) ?? null).toEqual(merged);
  return { log: log?.length ?? null, read: texts.slice(revisions.length - names.length) };
}

/** {@link expectHistory}, and what git says of the work tree and of the diffs. */
async function expectAnswers(
  repo: Repo,
  names: readonly string[] = [],
  env: Env = cases.env,
  root = repo.dir,
): ReturnType<typeof expectHistory> {
  const repository = cases.repository(root, env);
  const expectDiffs = async (options: GitDiffOptions, formats: readonly GitDiffFormat[]) => {
    const asks = (format: GitDiffFormat) => cases.diff(repo.dir, { ...options, format }, { root, env });
    const both = formats.length > 1 ? await asks("raw-numstat") : null;
    const raw = RAW.exec(both ?? "")![0];
    for (const format of formats) {
      const part = format === "raw" ? raw : format === "numstat" ? both?.slice(raw.length) : both;
      const said = both === null ? await asks(format) : part;
      const ours = [repository.diffSync({ ...options, format }), await repository.diff({ ...options, format })];
      const texts = ours.map((list) => list?.toString("latin1") ?? null);
      expect(texts, JSON.stringify({ ...options, format })).toEqual([said, said]);
    }
  };
  const [answers] = await Promise.all([
    expectHistory(repo, names, env, root),
    cases.expectChanges(repo.dir, undefined, { root, env, renames: true }),
    ...DIFFS.map(([options, formats]) => expectDiffs(options, formats)),
  ]);
  expect(await repository.changes({ untracked: "all" })).toEqual(repository.changesSync({ untracked: "all" }));
  return answers;
}

describe.each(BOTH_FORMATS)("GitRepository where git reads other objects than the ids name, %s", (_name, init) => {
  /** A commit of the first one's tree and no parent, and one of no object's id. */
  const alone = (repo: Repo) => cases.git(repo.dir, "commit-tree", `${repo.ids[0]}^{tree}`, "-m", "alone");
  const none = (repo: Repo) => "1".repeat(repo.ids[0]!.length);

  it("gives a commit's, a tree's and a blob's replacement under their own ids", async () => {
    let repo = made(init);
    const { ids } = repo;
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[1]!, alone(repo));
    });
    expect(await expectAnswers(repo, [ids[1]!])).toMatchObject({
      log: 3,
      read: [expect.stringMatching(/\n\nalone\n$/)],
    });
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "pack-refs", "--all");
      cases.git(repo.dir, "repack", "-q", "-a", "-d");
      cases.git(repo.dir, "commit-graph", "write", "--reachable");
    });
    expect((await expectAnswers(repo)).log).toBe(3);

    const tree = cases.git(repo.dir, "rev-parse", "HEAD^{tree}");
    const below = cases.git(repo.dir, "rev-parse", "HEAD:s");
    repo = cases.next(repo, (repo) => {
      replace(repo, tree, cases.git(repo.dir, "rev-parse", `${ids[0]}^{tree}`));
    });
    expect((await expectAnswers(repo, [tree])).read[0]).toMatch(/^tree /);
    const { now, x } = cases.nextOf(repo, (repo) => {
      replace(repo, below, cases.git(repo.dir, "rev-parse", "HEAD:s/t"), "refs/replace/deeper/");
      const x = cases.git(repo.dir, "rev-parse", "HEAD:a");
      replace(repo, x, cases.blob(repo.dir, "other\ntext\n"));
      return { now: repo, x };
    });
    repo = now;
    expect((await expectAnswers(repo, [below, x])).read[1]).toBe("blob other\ntext\n");
    await cases.expectDiff(repo.dir, { from: "HEAD~1", to: "HEAD", format: "hunks" });
  });

  it("gives the content git compares a replaced blob by, its file checked out, touched or of the replacement's", async () => {
    let repo = made(init);

    repo = cases.next(repo, (repo) => {
      const by = cases.blob(repo.dir, "by\n");
      replace(repo, cases.git(repo.dir, "rev-parse", "HEAD:a"), by);
      replace(repo, cases.git(repo.dir, "rev-parse", "HEAD:b"), cases.blob(repo.dir, "b\nb\n"));
      cases.git(repo.dir, "rm", "-q", "--cached", "s/x");
    });
    const renamed = { to: INDEX, from: "HEAD~1", renames: true, format: "raw-numstat" } as const;
    await cases.expectDiff(repo.dir, renamed);
    await expectAnswers(repo);
    repo = cases.next(repo, (repo) => {
      cases.puts(repo.dir, { a: "by\n" });
    });
    expect(await cases.expectDiff(repo.dir, { format: "name-only" })).not.toContain("a\0");
    expect(await cases.expectChanges(repo.dir)).toContain(" M a");
    await expectAnswers(repo);
    repo = cases.next(repo, (repo) => {
      cases.puts(repo.dir, { b: "b\n" });
    });
    await expectAnswers(repo);
    repo = cases.next(repo, (repo) => {
      cases.puts(repo.dir, { ".gitattributes": "a text\n", "s/t/y": "by\n" });
      cases.git(repo.dir, "add", "a", "s/t/y", ".gitattributes");
    });
    await cases.expectDiff(repo.dir, renamed);
    await expectAnswers(repo);
  });

  it("gives the content of a file staged and then touched, its new blob replaced", async () => {
    let repo = made(init);

    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
    repo = cases.next(repo, (repo) => {
      cases.puts(repo.dir, { old: lines });
      cases.git(repo.dir, "add", "old");
      cases.git(repo.dir, "commit", "-q", "-m", "old");
      cases.git(repo.dir, "mv", "old", "new");
      cases.puts(repo.dir, { a: "1\n2\n3\n", new: `${lines}more\n` });
      cases.git(repo.dir, "add", "a", "new");
      for (const name of ["a", "new"]) {
        replace(repo, cases.git(repo.dir, "rev-parse", `:${name}`), cases.blob(repo.dir, "by\n"));
        utimesSync(`${repo.dir}/${name}`, 1, 1);
      }
    });
    expect(await cases.expectDiff(repo.dir, { format: "numstat" })).toContain("3\t1\ta\0");
    await cases.expectDiff(repo.dir, { format: "hunks" });
    expect(await cases.expectDiff(repo.dir, { format: "name-status", renames: true })).toMatch(/R09\d\0old\0new\0/);
    await expectAnswers(repo);
  });

  it.skipIf(isWindows)("compares a link with what its blob is replaced by, whatever then decides", async () => {
    let repo = made(init);

    const linkOf = (repo: Repo) => `${repo.dir}/l`;
    const point = (repo: Repo, to: string, time: number) => {
      const link = linkOf(repo);
      rmSync(link, { force: true });
      symlinkSync(to, link);
      lutimesSync(link, time, time);
    };
    const told = async (state: GitFileStatus, changes: readonly string[]) => {
      await cases.expectStates(repo.dir, { l: state });
      expect(await cases.expectChanges(repo.dir)).toEqual(changes);
      await cases.expectDiff(repo.dir, { format: "raw" });
      await cases.expectDiff(repo.dir, { format: "numstat" });
    };
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "config", "core.trustctime", "false");
      point(repo, "b", 1);
      cases.git(repo.dir, "add", "l");
      cases.git(repo.dir, "commit", "-q", "-m", "link");
      replace(repo, cases.git(repo.dir, "rev-parse", "HEAD:l"), cases.blob(repo.dir, "c"));
    });
    await told("clean", []); // by its stat alone
    repo = cases.next(repo, (repo) => {
      lutimesSync(linkOf(repo), 1.5, 1.5);
    });
    await told("clean", []); // which git takes in whole seconds
    repo = cases.next(repo, (repo) => {
      utimesSync(`${repo.dir}/.git/index`, 1, 1);
    });
    await told("modified", [" M l"]); // as new as the index
    repo = cases.next(repo, (repo) => {
      utimesSync(`${repo.dir}/.git/index`, 9, 9);
      lutimesSync(linkOf(repo), 5, 5);
    });
    await told("modified", [" M l"]);
    repo = cases.next(repo, (repo) => {
      point(repo, "c", 5);
    });
    await told("clean", []);
    repo = cases.next(repo, (repo) => {
      point(repo, "a", 2); // another time than the one staged: Linux may give the new link the inode of the old
      cases.git(repo.dir, "add", "l");
      replace(repo, cases.git(repo.dir, "rev-parse", ":l"), cases.blob(repo.dir, "d"));
    });
    await told("clean", ["M  l"]);
    repo = cases.next(repo, (repo) => {
      lutimesSync(linkOf(repo), 5, 5);
    });
    await told("modified", ["MM l"]);
  });

  it("compares a file with what its blob is replaced by for status(), by its id for changes()", async () => {
    let repo = made(init);

    const told = async (state: GitFileStatus, changes: readonly string[]) => {
      await cases.expectStates(repo.dir, { c: state });
      expect(await cases.expectChanges(repo.dir)).toEqual(changes);
      await cases.expectDiff(repo.dir, { format: "raw" });
    };
    const write = (repo: Repo, text: string, time: number) => {
      writeFileSync(`${repo.dir}/c`, text);
      utimesSync(`${repo.dir}/c`, time, time);
    };
    const { now, id } = cases.nextOf(repo, (repo) => {
      cases.git(repo.dir, "config", "core.trustctime", "false");
      write(repo, "1\n2\n", 1);
      writeFileSync(`${repo.dir}/.gitattributes`, "c text=auto\n");
      cases.git(repo.dir, "add", "c", ".gitattributes");
      cases.git(repo.dir, "commit", "-q", "-m", "c");
      const id = cases.git(repo.dir, "rev-parse", "HEAD:c");
      replace(repo, id, cases.blob(repo.dir, "3\n4\n"));
      utimesSync(`${repo.dir}/.git/index`, 1, 1);
      return { now: repo, id };
    });
    repo = now;
    await told("clean", []); // as new as the index, git diff asks first by the id too
    repo = cases.next(repo, (repo) => {
      utimesSync(`${repo.dir}/.git/index`, 9, 9);
      utimesSync(`${repo.dir}/c`, 1.5, 1.5);
    });
    await told("clean", []); // git takes its stat in whole seconds
    repo = cases.next(repo, (repo) => {
      write(repo, "1\n2\n", 5);
    });
    await told("modified", []);
    repo = cases.next(repo, (repo) => {
      write(repo, "3\n4\n", 5);
    });
    await told("clean", [" M c"]);
    repo = cases.next(repo, (repo) => {
      write(repo, "1\r\n2\r\n", 1);
      cases.git(repo.dir, "add", "c");
      write(repo, "1\r\n2\r\n", 5);
    });
    await told("modified", []);
    repo = cases.next(repo, (repo) => {
      replace(repo, id, cases.blob(repo.dir, "1\r\n2\r\n"));
    }); // git converts no file whose copy in the index has a CRLF
    await told("clean", [" M c"]);
    repo = cases.next(repo, (repo) => {
      replace(repo, id, cases.git(repo.dir, "rev-parse", "HEAD^{tree}"));
    }); // which git takes for no copy there
    expect(await cases.expectChanges(repo.dir)).toEqual([]);
  });

  it("counts the lines of a replaced file renamed on disk, none where the index holds the new name", async () => {
    let repo = made(init);

    repo = cases.next(repo, (repo) => {
      cases.puts(repo.dir, { o: "x\ny\nz\nw\n" });
      utimesSync(`${repo.dir}/o`, 1, 1);
      cases.git(repo.dir, "add", "o");
      cases.git(repo.dir, "commit", "-q", "-m", "o");
      replace(repo, cases.git(repo.dir, "rev-parse", "HEAD:o"), cases.blob(repo.dir, "x\ny\nq\n"));
    });
    const counted = (options: GitDiffOptions = {}) =>
      cases.expectDiff(repo.dir, { format: "numstat", renames: true, ...options });
    const read = "2\t1\t\0o\0p\0";
    repo = cases.next(repo, (repo) => {
      renameSync(`${repo.dir}/o`, `${repo.dir}/p`);
    });
    expect(await counted({ untracked: true })).toBe(read);
    expect(await counted({ untracked: true, format: "raw-numstat" })).toContain(read);
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "add", "--intent-to-add", "p");
    });
    expect(await counted()).toBe(read);
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "add", "-A");
    });
    expect(await counted()).toBe("0\t0\t\0o\0p\0");
    repo = cases.next(repo, (repo) => {
      utimesSync(`${repo.dir}/p`, 5, 5);
    });
    expect(await counted()).toBe(read);
  });

  it("reads no .gitmodules of HEAD where the index's is replaced by what is no file", async () => {
    let dir = cases.kept(() => cases.init(...init));
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "init", "-q", ...init, "sub");
      cases.git(`${dir}/sub`, "commit", "-q", "--allow-empty", "-m", "1");
      cases.puts(dir, { ".gitmodules": '[submodule "sub"]\n\tpath = sub\n\tignore = all\n' });
      cases.git(dir, "add", ".gitmodules", "sub");
      cases.git(dir, "commit", "-q", "-m", "c");
      cases.git(`${dir}/sub`, "commit", "-q", "--allow-empty", "-m", "2");
    });
    expect(await cases.expectChanges(dir)).toEqual([]);
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { ".gitmodules": "# none\n" });
      cases.git(dir, "add", ".gitmodules");
      rmSync(`${dir}/.gitmodules`);
      const tree = cases.git(dir, "rev-parse", "HEAD^{tree}");
      cases.git(dir, "update-ref", `refs/replace/${cases.git(dir, "rev-parse", ":.gitmodules")}`, tree);
    });
    expect(await cases.expectChanges(dir)).toEqual(["MD .gitmodules", " M sub"]);
  });

  it("counts the file on disk for a replaced blob where git reads it: not one left unchecked, in a sparse checkout too", async () => {
    let repo = made(init);

    repo = cases.next(repo, (repo) => {
      replace(repo, cases.git(repo.dir, "rev-parse", "HEAD:a"), cases.blob(repo.dir, "1\n2\n3\n"));
    });
    const staged: GitDiffOptions = { from: "HEAD~1", to: INDEX, format: "numstat" };
    expect(await cases.expectDiff(repo.dir, staged)).toBe("1\t1\ta\0");
    for (const mark of ["assume-unchanged", "skip-worktree"]) {
      repo = cases.next(repo, (repo) => {
        cases.git(repo.dir, "update-index", `--${mark}`, "a");
      });
      expect(await cases.expectDiff(repo.dir, staged), mark).toBe("3\t1\ta\0");
      repo = cases.next(repo, (repo) => {
        cases.git(repo.dir, "update-index", `--no-${mark}`, "a");
      });
    }
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "config", "core.sparseCheckout", "true");
    });
    // with no patterns git takes every path, and reads the replaced blob of a file whose stat differs
    expect(await cases.expectDiff(repo.dir, staged)).toBe("1\t1\ta\0");
    expect(await cases.expectDiff(repo.dir, { ...staged, format: "raw", renames: true })).not.toBe(""); // nothing to pair
    expect(await cases.expectDiff(repo.dir, { from: "HEAD~1", to: "HEAD", format: "numstat" })).toBe("3\t1\ta\0");
  });

  it("gives as many commits as the limit asks for before one replaced by, or grafted to, a gone one", async () => {
    let repo = made(init);
    const { ids } = repo;
    const { now, gone } = cases.nextOf(repo, (repo) => {
      const gone = alone(repo);
      return { now: repo, gone };
    });
    repo = now;
    const limits = () =>
      Promise.all(
        [1, 2, 3].map(async (limit) => [
          cases.repository(repo.dir).logSync({ limit })?.length ?? null,
          (await cases.ask(repo.dir, ["log", "--format=%H", `-${limit}`]))?.toString().split("\n").filter(Boolean)
            .length ?? null,
        ]),
      );
    const cut = [
      [1, 1],
      [2, null], // as where nothing is replaced: the commits asked for, where git fails at the parent of the last
      [null, null],
    ];
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[1]!, gone);
      rmSync(`${repo.dir}/.git/objects/${gone.slice(0, 2)}/${gone.slice(2)}`);
    });
    expect(await limits()).toEqual(cut);
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "update-ref", "-d", `refs/replace/${ids[1]}`);
    });
    expect(await limits()).toEqual([1, 2, 3].map((limit) => [limit, limit]));
    repo = cases.next(repo, (repo) => {
      cases.puts(repo.dir, { ".git/info/grafts": `${ids[2]} ${gone}\n` });
    });
    expect(await limits()).toEqual(cut);
  });

  it("follows four replacements of replacements, and fails as git does at five, a loop or an object not there", async () => {
    let repo = made(init);
    const { ids } = repo;
    const { now, chain } = cases.nextOf(repo, (repo) => {
      const chain = [
        ids[1]!,
        ...["1", "2", "3", "4"].map((m) => cases.git(repo.dir, "commit-tree", `${ids[0]}^{tree}`, "-m", m)),
      ];
      chain.slice(1).forEach((by, i) => replace(repo, chain[i]!, by));
      return { now: repo, chain };
    });
    repo = now;
    expect(await expectAnswers(repo, [ids[1]!])).toMatchObject({ log: 3, read: [expect.stringMatching(/\n\n4\n$/)] });
    repo = cases.next(repo, (repo) => {
      replace(repo, chain[4]!, ids[0]!);
    });
    expect((await expectAnswers(repo, [chain[1]!])).log).toBeNull();
    repo = cases.next(repo, (repo) => {
      replace(repo, chain[1]!, chain[1]!);
    });
    expect((await expectAnswers(repo)).log).toBeNull();
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "update-ref", "-d", `refs/replace/${ids[1]}`);
    });
    expect((await expectAnswers(repo, [chain[1]!])).log).toBe(4);
  });

  it("reads a tag, a path and a revision through objects replaced by ones of another type", async () => {
    let repo = made(init);
    const { ids } = repo;
    const blob = cases.git(repo.dir, "rev-parse", "HEAD:b");
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[2]!, cases.git(repo.dir, "rev-parse", `${ids[0]}^{tree}`));
    });
    expect(await expectHistory(repo, ["v1:a", "v1^{}"])).toMatchObject({ log: null, read: ["blob a0\n", null] });
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "update-ref", "-d", `refs/replace/${ids[2]}`);
      replace(repo, blob, ids[0]!);
    });
    expect((await expectAnswers(repo, [blob, `${blob}^{commit}`])).read[0]).toMatch(/^commit /);
  });

  it("takes an id for what the commit, the parent or the graft that names it says, each revision asked apart", async () => {
    let repo = made(init);
    const { ids } = repo;
    const tree = (name: string) => cases.git(repo.dir, "rev-parse", `${name}^{tree}`);
    const log = async (from: string, not?: string) => {
      const said = await cases.ask(repo.dir, ["log", "--format=%H", from, ...(not === undefined ? [] : [`^${not}`])]);
      expect(cases.repository(repo.dir).logSync({ from, not })).toEqual(
        said?.toString().split("\n").filter(Boolean) ?? null,
      );
      return said?.toString() ?? null;
    };
    const top = tree("HEAD");
    const below = cases.git(repo.dir, "rev-parse", "HEAD:s");
    repo = cases.next(repo, (repo) => {
      replace(repo, top, ids[0]!);
    });
    expect(await cases.expectDiff(repo.dir, { from: ids[1], to: "HEAD", format: "name-only" })).toBe("a\0");
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "replace", "-d", top);
      replace(repo, below, ids[0]!);
    });
    expect(await cases.expectDiff(repo.dir, { from: ids[1], to: "HEAD", format: "name-only" })).toContain("s/b\0");
    expect(cases.repository(repo.dir).treeSync("HEAD", { recursive: true })).toBeNull(); // git ls-tree -r fails there
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "replace", "-d", below);

      replace(repo, ids[0]!, tree(ids[0]!));
    });
    expect(await log("HEAD", ids[1])).toBe(`${ids[3]}\n${ids[2]}\n`); // ids[1]'s parent is no commit, and left out
    expect(await log("HEAD")).toBeNull();
    expect((await expectHistory(repo, [`${ids[0]}^{tree}`], cases.env, repo.dir, true)).read[0]).toMatch(/^tree /); // but HEAD~3 is none
    repo = cases.next(repo, (repo) => {
      cases.puts(repo.dir, { ".git/info/grafts": `${ids[0]} ${ids[2]}\n` });
    });
    expect(await log(ids[0]!)).toBe(""); // a tree, and no commit has been read that names it
    const { now, empty, bare } = cases.nextOf(repo, (repo) => {
      rmSync(`${repo.dir}/.git/info/grafts`);
      cases.git(repo.dir, "replace", "-d", ids[0]!);

      const empty = cases.gitIn(repo.dir, "", "mktree");
      const bare = cases.git(repo.dir, "commit-tree", empty, "-m", "empty");
      replace(repo, empty, top);
      return { now: repo, empty, bare };
    });
    repo = now;
    expect(await cases.expectDiff(repo.dir, { from: bare, to: "HEAD", format: "name-only" })).toBe(
      "a\0b\0s/t/y\0s/x\0",
    );
    await expectHistory(repo, [empty, bare, `${bare}^{tree}`], cases.env, repo.dir, true);
  });

  it("takes the refs git does: by the end of their names, in any case, and fails where two replace one object", async () => {
    let repo = made(init);
    const { ids } = repo;
    repo = cases.next(repo, (repo) => {
      replace(repo, `deeper/${ids[1]!.toUpperCase()}.old`, alone(repo));
      replace(repo, "name", ids[0]!);
      replace(repo, ids[2]!.slice(1), ids[0]!);
    });
    expect((await expectAnswers(repo)).log).toBe(3);
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[1]!, ids[0]!);
    });
    expect(await expectAnswers(repo, ["HEAD", ids[3]!])).toEqual({ log: null, read: [null, null] });
    expect(cases.repository(repo.dir).resolveSync(["HEAD"])).toEqual([ids[3]]);
  });

  it("sees, kept between questions, what is replaced since, packed or not, and what no longer is", () => {
    const repo = cases.copied(made(init));
    const { dir, ids } = repo;
    const kept = cases.repository(dir);
    const count = () => kept.logSync()?.length;
    cases.git(dir, "pack-refs", "--all");
    expect([count(), count()]).toEqual([4, 4]);
    replace(repo, ids[1]!, alone(repo));
    expect(count()).toBe(3);
    cases.git(dir, "pack-refs", "--all");
    expect([count(), count()]).toEqual([3, 3]);
    cases.git(dir, "update-ref", "-d", `refs/replace/${ids[1]}`);
    expect([count(), count()]).toEqual([4, 4]);
  });

  // Windows tells no time of a change but the one that can be set back, and reftable has no such file
  it.skipIf(isWindows || init.includes("--ref-format=reftable"))(
    "sees, kept between questions, a packed-refs written in place at its old time",
    () => {
      const repo = cases.copied(made(init));
      const { dir, ids } = repo;
      const packed = `${dir}/.git/packed-refs`;
      const kept = cases.repository(dir);
      const count = () => kept.logSync()?.length;
      replace(repo, ids[1]!, alone(repo), "refs/replacf/");
      cases.git(dir, "pack-refs", "--all");
      const none = readFileSync(packed, "latin1");
      const answers = Array.from({ length: IN_ONE_TICK }, () => {
        writeFileSync(packed, none, "latin1");
        utimesSync(packed, 1, 1);
        const before = [count(), count()];
        writeFileSync(packed, none.replace("refs/replacf/", "refs/replace/"), "latin1");
        utimesSync(packed, 1, 1);
        return [...before, count(), cases.repository(dir).logSync()?.length];
      });
      expect(answers).toEqual(answers.map(() => [4, 4, 3, 3]));
    },
  );

  it("replaces by the refs GIT_REPLACE_REF_BASE names, and by none where the environment or the config turns it off", async () => {
    let repo = made(init);
    const { ids } = repo;
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[1]!, alone(repo), "refs/other/");
      replace(repo, ids[2]!, alone(repo));
    });
    const logs = async (env: Env) => (await expectAnswers(repo, [], { ...cases.env, ...env })).log;
    expect(await logs({})).toBe(2);
    expect(await logs({ GIT_REPLACE_REF_BASE: "refs/other/" })).toBe(3);
    expect(await logs({ GIT_REPLACE_REF_BASE: "" })).toBe(2);
    expect(await logs({ GIT_REPLACE_REF_BASE: "refs/nosuch/" })).toBe(4);
    expect(await logs({ GIT_NO_REPLACE_OBJECTS: "" })).toBe(4);
    expect(await logs({ GIT_NO_REPLACE_OBJECTS: "1", GIT_REPLACE_REF_BASE: "refs/other/" })).toBe(4);
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "config", "core.useReplaceRefs", "false");
    });
    expect(await logs({ GIT_REPLACE_REF_BASE: "refs/other/" })).toBe(4);
    // git ends by an assertion of its own on a base that does not end in `/`, once it reads an object
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "config", "core.useReplaceRefs", "true");
    });
    const cut = cases.repository(repo.dir, { ...cases.env, GIT_REPLACE_REF_BASE: "refs/other" });
    expect([cut.logSync(), cut.changesSync(), cut.resolveSync(["HEAD"])]).toEqual([null, null, [ids[3]]]);
  });

  it("asks the whole config whether to replace, its last value of all, and fails at one git refuses", async () => {
    let repo = made(init);
    const { ids } = repo;
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[1]!, alone(repo));
      replace(repo, cases.git(repo.dir, "rev-parse", "HEAD:b"), cases.blob(repo.dir, "by\nby\n"));
      writeFileSync(`${repo.dir}-config`, "[core]\n\tuseReplaceRefs = false\n");
    });
    const set = (value: string): Env => ({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.useReplaceRefs",
      GIT_CONFIG_VALUE_0: value,
    });
    const logs = async (env: Env) => (await expectAnswers(repo, [], { ...cases.env, ...env })).log;
    expect(await logs({ GIT_CONFIG_GLOBAL: `${repo.dir}-config` })).toBe(4);
    expect(await logs({ GIT_CONFIG_PARAMETERS: "'core.useReplaceRefs'='false'" })).toBe(4);
    expect(await logs(set("false"))).toBe(4);
    expect(await logs({ GIT_CONFIG_GLOBAL: `${repo.dir}-config`, ...set("true") })).toBe(3);
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "config", "include.path", `${repo.dir}-config`);
    });
    expect(await logs({})).toBe(4);
    expect(await logs(set("true"))).toBe(3);
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "config", "--unset", "include.path");
      cases.git(repo.dir, "config", "extensions.worktreeConfig", "true");
      cases.git(repo.dir, "config", "--worktree", "core.useReplaceRefs", "false");
    });
    expect(await logs({})).toBe(4);

    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "config", "--worktree", "--unset", "core.useReplaceRefs");
      writeFileSync(`${repo.dir}-config`, "[include]\n\tpath = %(prefix)/no/such/file\n");
    });
    const later = () => ({ ...cases.env, GIT_CONFIG_GLOBAL: `${repo.dir}-config` });
    const says = await cases.ask(repo.dir, ["log", "--format=%H"], later());
    expect(says?.toString()).toBe(`${ids[3]}\n${ids[2]}\n${ids[1]}\n`);
    const prefixless = { ...later(), PATH: `${repo.dir}/none` }; // only git can tell where it is installed
    const moment = cases.repository(repo.dir, prefixless);
    expect([moment.logSync(), moment.resolveSync(["HEAD~1"])]).toEqual([null, [undefined]]);
    const none = cases.repository(repo.dir, { ...prefixless, GIT_REPLACE_REF_BASE: "refs/nosuch/" });
    expect(none.logSync()).toHaveLength(4);

    for (const refused of ["abbrev = 2", "fileMode = maybe"]) {
      repo = cases.next(repo, (repo) => {
        writeFileSync(`${repo.dir}-config`, `[core]\n\t${refused}\n`);
      });
      expect(await cases.ask(repo.dir, ["log"], later()), refused).toBeNull();
      const under = cases.repository(repo.dir, later());
      expect([under.logSync(), under.treeSync("HEAD"), under.resolveSync(["HEAD~1"])]).toEqual([
        null,
        null,
        [undefined],
      ]);
    }

    const env = { ...cases.env, ...set("bogus") };
    const refused = [["log"], ["ls-tree", "HEAD"], ["diff", "HEAD~1", "HEAD"], ["status"], ["ls-files"]];
    for (const asked of [env, { ...env, GIT_REPLACE_REF_BASE: "refs/nosuch/" }]) {
      const said = await Promise.all(refused.map((args) => cases.ask(repo.dir, args, asked)));
      expect(said).toEqual([null, null, null, null, null]);
      const repository = cases.repository(repo.dir, asked);
      const diff = repository.diffSync({ from: "HEAD~1", to: "HEAD" });
      const ours = [repository.logSync(), repository.treeSync("HEAD"), diff, repository.changesSync()];
      expect([...ours, repository.trackedSync()]).toEqual([null, null, null, null, null]);
    }
  });

  it("fails as git on diff --cached of no commit where the empty tree it starts from is replaced", async () => {
    const isReftable = init.includes("--ref-format=reftable");
    for (const head of isReftable ? ["unborn"] : ["unborn", "missing"]) {
      let dir = cases.kept(() => cases.init(...init));
      const { now, other } = cases.nextOf(dir, (dir) => {
        cases.puts(dir, { o: "o\n" });
        cases.git(dir, "add", "o");
        const other = cases.git(dir, "write-tree");
        cases.git(dir, "rm", "-q", "--cached", "o");
        cases.puts(dir, { f: "1\n" });
        cases.git(dir, "add", "f");
        return { now: dir, other };
      });
      dir = now;
      const empty = cases.gitIn(dir, "", "hash-object", "-t", "tree", "--stdin");
      const raw = ["diff", "--cached", "--raw", "--no-abbrev", "-z"];
      if (head === "unborn") {
        // the empty tree of this object format, which git knows without storing it
        const plain = (await cases.ask(dir, raw))?.toString();
        expect(plain, head).toMatch(/ A\0f\0$/);
        expect(cases.repository(dir).diffSync({ to: INDEX })?.toString(), head).toBe(plain);
      }
      dir = cases.next(dir, (dir) => {
        cases.git(dir, "replace", empty, other);
        if (head === "missing") {
          writeFileSync(`${dir}/.git/refs/heads/main`, `${"1".repeat(empty.length)}\n`);
        }
      });
      // git diff --cached with no revision: git reads the empty tree through its replacement, and fails on it
      expect(await cases.ask(dir, raw), head).toBeNull();
      expect(cases.repository(dir).diffSync({ to: INDEX }), head).toBeNull();
    }
  });

  it("fails where a replacement is no object, and reads an object missing that another replaces", async () => {
    let repo = made(init);
    const { ids } = repo;
    repo = cases.next(repo, (repo) => {
      replace(repo, none(repo), ids[0]!);
    });
    expect((await expectAnswers(repo, [none(repo)])).read[0]).toMatch(/^commit /);
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "update-ref", "-d", `refs/replace/${none(repo)}`);
    });
    if (init.join().includes("reftable")) {
      return; // git writes no such ref, and reads the others from files
    }
    for (const text of ["junk", none(repo), "0".repeat(none(repo).length), "ref: refs/heads/nosuch"]) {
      repo = cases.next(repo, (repo) => {
        cases.puts(repo.dir, { [`.git/refs/replace/${ids[1]}`]: `${text}\n` });
      });
      expect(await expectAnswers(repo, [ids[1]!]), text).toEqual({ log: null, read: [null] });
    }
    repo = cases.next(repo, (repo) => {
      cases.puts(repo.dir, { [`.git/refs/replace/${ids[1]}`]: "ref: refs/heads/other\n" });
    });
    expect((await expectAnswers(repo)).log).toBe(4);
  });

  it("replaces in a linked work tree, from an alternate, and in a submodule by its own refs", async () => {
    let repo = made(init);
    const { ids } = repo;
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[1]!, alone(repo));
      cases.git(repo.dir, "worktree", "add", "-q", "-b", "linked", `${repo.dir}-linked`);
    });
    expect((await expectAnswers({ ...repo, dir: `${repo.dir}-linked` })).log).toBe(3);
    repo = cases.next(repo, (repo) => {
      cases.git(cases.dir, "clone", "-q", "--shared", repo.dir, `${repo.dir}-shared`);
      cases.git(`${repo.dir}-shared`, "branch", "other", "origin/other");
    });
    expect((await expectAnswers({ ...repo, dir: `${repo.dir}-shared` })).log).toBe(4);
    repo = cases.next(repo, (repo) => {
      cases.git(`${repo.dir}-shared`, "update-ref", `refs/replace/${ids[2]}`, ids[0]!);
    });
    expect((await expectAnswers({ ...repo, dir: `${repo.dir}-shared` })).log).toBe(2);

    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "submodule", "--quiet", "add", `../${basename(repo.dir)}-shared`, "sub");
      cases.git(repo.dir, "commit", "-q", "-m", "sub");
    });
    const top = cases.git(`${repo.dir}/sub`, "rev-parse", "HEAD^{tree}");
    const changed = async (env: Env = {}) =>
      cases.expectChanges(repo.dir, undefined, { env: { ...cases.env, ...env } });
    expect(await changed()).toEqual([]);
    repo = cases.next(repo, (repo) => {
      replace({ ...repo, dir: `${repo.dir}/sub` }, top, cases.git(`${repo.dir}/sub`, "rev-parse", "HEAD~3^{tree}"));
    });
    expect(await changed()).toEqual([" M sub"]);
    expect(await changed({ GIT_NO_REPLACE_OBJECTS: "1" })).toEqual([" M sub"]); // git starts itself there without it
    expect(await changed({ GIT_GRAFT_FILE: "nosuch", GIT_REPLACE_REF_BASE: "refs/nosuch/" })).toEqual([" M sub"]);
    await cases.expectDiff(repo.dir, { format: "raw" });
  });
  it("has no answer for a folder a sparse index holds whose tree is replaced in a loop, where git dies", () => {
    let dir = cases.kept(() => cases.repo({ "aaa/b": "0\n", "far/a": "1\n", "in/x": "2\n" }, ...init));
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "sparse-checkout", "set", "--cone", "--sparse-index", "in");
      cases.git(dir, "repack", "-adq");
    }); // aaa's tree, read first, from the pack: the store then knows it is complete
    const [far, inner] = ["HEAD:far", "HEAD:in"].map((name) => cases.git(dir, "rev-parse", name));

    expect(cases.repository(dir).trackedSync()?.toString()).toBe("aaa/b\0far/a\0in/x\0");
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "update-ref", `refs/replace/${far}`, inner!);
      cases.git(dir, "update-ref", `refs/replace/${inner}`, far!);
    }); // each replaced by the other: not asked of git
    expect(cases.repository(dir).trackedSync()).toBeNull();
  });
});

describe.each(BOTH_FORMATS)("GitRepository where other files tell a commit's parents, %s", (_name, init) => {
  it("takes the parents info/grafts gives, line by line as git reads them", async () => {
    let repo = made(init);
    const { ids, other } = repo;
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "commit-graph", "write", "--reachable");
      mkdirSync(`${repo.dir}/.git/info`, { recursive: true });
    });
    const [a, b, c, d] = [ids[0]!, ids[1]!, ids[2]!, ids[3]!];
    const rows: [string, number | null][] = [
      ["", 4],
      [`${d} ${a}\n`, 2],
      [`${d}\n`, 1],
      [`# ${d}\n\n ${d}\njunk\n${d}  ${a}\n${d}\v${a}\n${d} ${a} x\n${d.slice(1)}\n`, 4],
      [`${d.toUpperCase()}\t${b}\r\n${d} ${a}\n`, 3],
      [`${d} ${other} ${c} \t\r`, 5],
      [`${d} ${a}\0${c}\n${d} ${a} ${a}\n`, 2],
      [`${b}\n${c} ${a}\n`, 3],
      [`${d} ${"1".repeat(d.length)}\n`, null],
    ];
    for (const [text, count] of rows) {
      repo = cases.next(repo, (repo) => {
        writeFileSync(`${repo.dir}/.git/info/grafts`, text);
      });
      expect((await expectAnswers(repo)).log, JSON.stringify(text)).toBe(count);
    }
  });

  it("passes over a grafted commit whose graft parent git read first as a blob, as git's parse fails there", async () => {
    let repo = made(init);
    const { ids, other } = repo;

    const log = async (from: string | readonly string[], not: string) => {
      const said = await cases.ask(repo.dir, ["log", "--format=%H", ...[from].flat(), `^${not}`]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(cases.repository(repo.dir).logSync({ from, not }), `${String(from)} ^${not}`).toEqual(git);
      return git;
    };
    const { now, blob } = cases.nextOf(repo, (repo) => {
      const blob = cases.blob(repo.dir, "no commit\n");
      cases.puts(repo.dir, { ".git/info/grafts": `${ids[2]} ${blob} ${ids[0]}\n` });
      return { now: repo, blob };
    });
    repo = now;
    expect(await log("HEAD", ids[0]!)).toBeNull();
    expect(await log(other, "HEAD")).toEqual([other]);
    expect(await log([blob, other], "HEAD")).toEqual([other, ids[0]]);
  });

  it("reads GIT_GRAFT_FILE and GIT_SHALLOW_FILE from where git runs, in place of the repository's own", async () => {
    let repo = made(init);
    const { ids } = repo;
    repo = cases.next(repo, (repo) => {
      mkdirSync(`${repo.dir}/.git/info`, { recursive: true });
      writeFileSync(`${repo.dir}/.git/info/grafts`, `${ids[3]} ${ids[0]}\n`);
      cases.puts(repo.dir, { grafts: `${ids[3]}\n`, shallow: `${ids[2]}\n` });
    });
    const logs = async (env: Env, root = repo.dir) =>
      (await expectAnswers(repo, [], { ...cases.env, ...env }, root)).log;
    for (const root of [repo.dir, `${repo.dir}/s/t`]) {
      expect(await logs({}, root)).toBe(2);
      expect(await logs({ GIT_GRAFT_FILE: "grafts" }, root)).toBe(1);
      expect(await logs({ GIT_GRAFT_FILE: `${repo.dir}/grafts` }, root)).toBe(1);
      for (const file of ["", "nosuch", "s"]) {
        expect(await logs({ GIT_GRAFT_FILE: file }, root), file).toBe(4);
      }
      expect(await logs({ GIT_GRAFT_FILE: "", GIT_SHALLOW_FILE: "shallow" }, root)).toBe(2);
    }
    const bare = { GIT_GRAFT_FILE: "../../grafts" };
    expect(cases.repository(`${repo.dir}/.git/refs`, { ...cases.env, ...bare }).logSync()).toEqual(
      (await cases.ask(`${repo.dir}/.git/refs`, ["log", "--format=%H"], { ...cases.env, ...bare }))!
        .toString()
        .trim()
        .split("\n"),
    );
    repo = cases.next(repo, (repo) => {
      rmSync(`${repo.dir}/.git/info/grafts`);
      writeFileSync(`${repo.dir}/.git/shallow`, `${ids[1]}\n`);
    });
    expect(await logs({})).toBe(3);
    expect(await logs({ GIT_SHALLOW_FILE: "" })).toBe(4);
    expect(await logs({ GIT_SHALLOW_FILE: "nosuch" })).toBe(4);
  });

  it("ends at the ids of the shallow file, over a graft, and fails at each commit where a line is none", async () => {
    let repo = made(init);
    const { ids } = repo;
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "commit-graph", "write", "--reachable");
      mkdirSync(`${repo.dir}/.git/info`, { recursive: true });
      writeFileSync(`${repo.dir}/.git/info/grafts`, `${ids[3]} ${ids[1]}\n${ids[1]} ${ids[0]}\n`);
    });
    const rows: [string, number | null][] = [
      ["", 3],
      [`${ids[1]}\n`, 2],
      [`${ids[1]!.toUpperCase()} text\r\n${"1".repeat(ids[0]!.length)}`, 2],
      [`${ids[0]}${" ".repeat(1023 - ids[0]!.length)}${ids[3]}\n`, 1],
      [`${ids[1]}\n\n`, null],
      [` ${ids[1]}\n`, null],
      ["junk\n", null],
    ];
    for (const [text, count] of rows) {
      repo = cases.next(repo, (repo) => {
        writeFileSync(`${repo.dir}/.git/shallow`, text);
      });
      const { log, read } = await expectAnswers(repo, ["HEAD:a"]);
      expect([log, read], JSON.stringify(text)).toEqual([count, ["blob a3\n"]]);
    }
  });

  // Ours alone, git near a crash here. git looks each id up as a commit before the first object named, but where
  // objects are replaced or core.commitGraph is off, at the first parse, after its tree (commit_graph_compatible)
  it("holds each id of the shallow file a commit from where git reads the file", () => {
    let repo = made(init);
    const { ids } = repo;
    const logs = (shallow: string) => {
      const cut = cases.next(repo, (repo) => {
        writeFileSync(`${repo.dir}/.git/shallow`, `${cases.git(repo.dir, "rev-parse", shallow)}\n`);
      });
      return cases.repository(cut.dir).logSync()?.length ?? null;
    };
    expect([logs("HEAD^{tree}"), logs(`${ids[1]}^{tree}`)]).toEqual([null, null]);
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "config", "core.commitGraph", "false");
    });
    expect([logs("HEAD^{tree}"), logs(`${ids[1]}^{tree}`)]).toEqual([4, null]);
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "config", "core.commitGraph", "true");
      replace(repo, cases.blob(repo.dir, "x\n"), cases.blob(repo.dir, "y\n"));
    });
    expect([logs("HEAD^{tree}"), logs(`${ids[1]}^{tree}`)]).toEqual([4, null]);
  });
});

describe.each(BOTH_FORMATS)("GitRepository's walks past the commit where they are settled, %s", (_name, init) => {
  /** A commit of `tree` and `parent`, whatever objects they are. */
  const literal = (dir: string, tree: string, parent: string, message: string) => {
    const who = "a <a@a> 1700000000 +0000";
    const text = `tree ${tree}\nparent ${parent}\nauthor ${who}\ncommitter ${who}\n\n${message}\n`;
    return cases.gitIn(dir, text, "hash-object", "-t", "commit", "--literally", "-w", "--stdin");
  };

  /** Each pair's merge-base --all and --is-ancestor, git's and ours; null where git fails. */
  const expectPairs = async (dir: string, pairs: readonly (readonly [string, string])[]) => {
    const repository = cases.repository(dir);
    const rows = await Promise.all(
      pairs.map(async ([left, right]) => {
        const bases = await cases.ask(dir, ["merge-base", "--all", left, right]);
        const code = cases.askSync(dir, ["merge-base", "--is-ancestor", left, right]).code;
        return {
          pair: `${left} ${right}`,
          git: {
            bases: bases?.toString().split("\n").filter(Boolean) ?? null,
            is: code === 0 ? true : code === 1 ? false : null,
          },
          ours: { bases: repository.mergeBasesSync(left, right), is: repository.isAncestorSync(left, right) },
        };
      }),
    );
    for (const { pair, git, ours } of rows) {
      expect(ours, pair).toEqual(git);
    }
    return rows.map((row) => row.git);
  };

  it("fail where git reads the parents of a common commit it has yet to take", async () => {
    const { dir, ids } = cases.kept(() => {
      const repo = made(init);
      const { dir, ids } = repo;
      replace(repo, ids[1]!, cases.blob(dir, "no commit\n"));
      return { dir, ids };
    });
    expect(
      await expectPairs(dir, [
        ["HEAD", "v1"],
        [ids[2]!, "HEAD"],
        [ids[2]!, ids[2]!],
        ["HEAD", "HEAD"],
        ["v1", "other"],
      ]),
    ).toEqual([
      { bases: null, is: null },
      { bases: null, is: null },
      { bases: [ids[2]], is: null },
      { bases: [ids[3]], is: true },
      { bases: null, is: null },
    ]);
  });

  it("pass over a parent that is no commit below the merge bases, as git's walk of what is uninteresting does", async () => {
    let repo = made(init);
    const { ids } = repo;

    const counts = async (left: string, right: string) => {
      const said = await cases.ask(repo.dir, ["rev-list", "--left-right", "--count", `${left}...${right}`]);
      const [ahead, behind] = said?.toString().trim().split("\t").map(Number) ?? [];
      const git = said && { ahead, behind };
      expect(cases.repository(repo.dir).aheadBehindSync(left, right), `${left}...${right}`).toEqual(git);
      return git;
    };
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[0]!, cases.blob(repo.dir, "no commit\n"));
    });
    expect(await counts("HEAD", "HEAD~1")).toEqual({ ahead: 1, behind: 0 });
    expect(await counts("HEAD~1", "HEAD~1")).toEqual({ ahead: 0, behind: 0 });
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[1]!, cases.blob(repo.dir, "no commit\n"));
    });
    expect(await counts("HEAD", "v1")).toBeNull();
  });

  it("take a commit uninteresting before reading its parents, where git knows it so first", async () => {
    let repo = made(init);
    const { ids } = repo;

    const log = async (from: string, not: string) => {
      const said = await cases.ask(repo.dir, ["log", "--format=%H", from, `^${not}`]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(cases.repository(repo.dir).logSync({ from, not }), `${from} ^${not}`).toEqual(git);
      return git;
    };
    // ids[0] <- p <- x <- c <- d <- b, and x <- a, all of one date: git takes a before c knows x uninteresting
    const child = (repo: Repo, parent: string, message: string) =>
      cases.git(repo.dir, "commit-tree", `${ids[0]}^{tree}`, "-p", parent, "-m", message);
    const { now, c, b, a } = cases.nextOf(repo, (repo) => {
      const p = child(repo, ids[0]!, "p");
      const x = child(repo, p, "x");
      const c = child(repo, x, "c");
      const b = child(repo, child(repo, c, "d"), "b");
      const a = child(repo, x, "a");
      replace(repo, p, cases.blob(repo.dir, "no commit\n"));
      return { now: repo, c, b, a };
    });
    repo = now;
    expect(await log(a, b)).toBeNull();
    expect(await log(a, c)).toEqual([a]);
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[1]!, cases.blob(repo.dir, "no commit\n"));
    });
    expect(await log(ids[2]!, "HEAD")).toEqual([]);
    expect(await log("HEAD", ids[2]!)).toEqual([ids[3]]);
    expect(await log("HEAD", "other")).toBeNull();
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[0]!, cases.blob(repo.dir, "no commit\n"));
      cases.git(repo.dir, "update-ref", "-d", `refs/replace/${ids[1]}`);
    });
    expect(await log("HEAD", "other")).toBeNull();
  });

  it("fail at a commit whose parent git read first as another type", async () => {
    let repo = made(init);
    const { ids } = repo;

    const tree = `${ids[0]}^{tree}`;
    const { now, merge } = cases.nextOf(repo, (repo) => {
      const merge = cases.git(repo.dir, "commit-tree", tree, "-p", ids[1]!, "-p", ids[0]!, "-m", "merge");
      const top = cases.git(repo.dir, "commit-tree", tree, "-p", merge, "-m", "top");
      cases.git(repo.dir, "update-ref", "refs/heads/top", top);
      cases.git(repo.dir, "update-ref", "refs/heads/a-blob", ids[1]!);
      cases.git(repo.dir, "update-ref", "refs/heads/z", ids[0]!);
      cases.git(repo.dir, "update-ref", "refs/heads/m", merge);
      cases.git(repo.dir, "tag", "-a", "-m", "t", "t-merge", merge);
      replace(repo, ids[1]!, cases.blob(repo.dir, "no commit\n"));
      return { now: repo, merge };
    });
    repo = now;
    const merged = async (revision: string) => {
      const said = await cases.ask(repo.dir, [
        "for-each-ref",
        "--format=%(refname)",
        `--merged=${revision}`,
        "refs/heads/",
      ]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(
        cases
          .repository(repo.dir)
          .mergedIntoSync(revision, { prefix: "refs/heads/" })
          ?.map((ref) => ref.name) ?? null,
        revision,
      ).toEqual(git);
      return git;
    };
    const log = async (from: string | readonly string[], not: string) => {
      const said = await cases.ask(repo.dir, ["log", "--format=%H", ...[from].flat(), `^${not}`]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(cases.repository(repo.dir).logSync({ from, not }), `${String(from)} ^${not}`).toEqual(git);
      return git;
    };
    expect(await merged("top")).toEqual(["refs/heads/top"]);
    expect(await merged(merge)).toEqual(["refs/heads/m", "refs/heads/z"]);
    expect(await log("a-blob", merge)).toBeNull();
    expect(await log(["a-blob^{blob}", "z"], "top")).toEqual([ids[0]]);
    expect(await log("z", "top")).toEqual([]);
    expect(await log(["a-blob", "z"], "t-merge")).toEqual([ids[0]]);
    expect(await log(["a-blob", "z"], merge)).toBeNull();
    expect(await log(merge, "a-blob")).toBeNull();
  });

  it("throw GitRepositoryDamagedError at a commit whose parent is a blob, in a store that replaces nothing", async () => {
    let repo = made(init);
    const { ids } = repo;

    const log = async (from: string | readonly string[], not: string) => {
      const said = await cases.ask(repo.dir, ["log", "--format=%H", ...[from].flat(), `^${not}`]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(cases.repository(repo.dir).logSync({ from, not }), `${String(from)} ^${not}`).toEqual(git);
      return git;
    };
    const { now, blob, c } = cases.nextOf(repo, (repo) => {
      const blob = cases.blob(repo.dir, "no commit\n");
      const tree = cases.git(repo.dir, "rev-parse", `${ids[0]}^{tree}`);
      const who = "a <a@a> 1700000000 +0000";
      const text = `tree ${tree}\nparent ${blob}\nauthor ${who}\ncommitter ${who}\n\nc\n`;
      const c = cases.gitIn(repo.dir, text, "hash-object", "-t", "commit", "--literally", "-w", "--stdin");
      return { now: repo, blob, c };
    });
    repo = now;
    // git passes over it where it is uninteresting
    expect((await cases.ask(repo.dir, ["log", "--format=%H", ids[1]!, `^${c}`]))?.toString()).toBe(
      `${ids[1]}\n${ids[0]}\n`,
    );
    const damaged = expect.objectContaining({ code: "EDAMAGED", object: blob });
    expect(() => cases.repository(repo.dir).logSync({ from: ids[1]!, not: c })).toThrow(damaged);
    expect(await log([blob, ids[1]!], c)).toBeNull();
    expect(await log(ids[1]!, ids[0]!)).toEqual([ids[1]]);
  });
  it("read the parents of the first commit git's walk takes, and of the uninteresting ones of its date", async () => {
    let repo = made(init);
    const { ids } = repo;

    const log = async (from: string, not: string) => {
      const said = await cases.ask(repo.dir, ["log", "--format=%H", from, `^${not}`]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(cases.repository(repo.dir).logSync({ from, not }), `${from} ^${not}`).toEqual(git);
      return git;
    };
    repo = cases.next(repo, (repo) => {
      replace(repo, ids[0]!, ids[0]!);
    });
    // the history's commits share one date: git takes HEAD~1, HEAD and ids[1], whose parent dies on the loop
    expect(await log("HEAD~1", "HEAD")).toBeNull();
    expect(await log("HEAD", "HEAD")).toBeNull();
    const said = await cases.ask(repo.dir, ["rev-list", "--left-right", "--count", "HEAD...HEAD"]);
    expect(said).toBeNull();
    expect(cases.repository(repo.dir).aheadBehindSync("HEAD", "HEAD")).toBeNull();
  });

  it("read no further than five uninteresting commits past the last interesting one git's walk takes", async () => {
    let repo = made(init);
    const { ids } = repo;

    const log = async (from: string, not: string) => {
      const said = await cases.ask(repo.dir, ["log", "--format=%H", from, `^${not}`]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(cases.repository(repo.dir).logSync({ from, not }), `${from} ^${not}`).toEqual(git);
      return git;
    };
    const counts = async (left: string, right: string) => {
      const said = await cases.ask(repo.dir, ["rev-list", "--left-right", "--count", `${left}...${right}`]);
      const [ahead, behind] = said?.toString().trim().split("\t").map(Number) ?? [];
      const git = said && { ahead, behind };
      expect(cases.repository(repo.dir).aheadBehindSync(left, right), `${left}...${right}`).toEqual(git);
      return git;
    };
    // ids[3] <- c[0] <- ... <- c[7], each a second newer than its parent
    const tree = cases.git(repo.dir, "rev-parse", `${ids[0]}^{tree}`);
    const { now, c } = cases.nextOf(repo, (repo) => {
      const c: string[] = [];
      for (let i = 0; i < 8; ++i) {
        const who = `a <a@a> ${1_700_000_100 + i} +0000`;
        const text = `tree ${tree}\nparent ${c[i - 1] ?? ids[3]}\nauthor ${who}\ncommitter ${who}\n\nc${i}\n`;
        c.push(cases.gitIn(repo.dir, text, "hash-object", "-t", "commit", "-w", "--stdin"));
      }
      replace(repo, ids[0]!, ids[0]!);
      return { now: repo, c };
    });
    repo = now;
    // git takes c[7], then c[6] to c[2], and reads no further than c[1]
    expect(await log(c[7]!, c[6]!)).toEqual([c[7]]);
    expect(await counts(c[7]!, c[6]!)).toEqual({ ahead: 1, behind: 0 });
    expect(await counts(c[6]!, c[7]!)).toEqual({ ahead: 0, behind: 1 });
    // five past c[1]: ids[3] to ids[1], whose parent dies
    expect(await log(c[7]!, c[0]!)).toBeNull();
    expect(await counts(c[7]!, c[0]!)).toBeNull();
  });
  it("fail at a commit whose tree git read first as a commit", async () => {
    let repo = made(init);
    const { ids } = repo;

    const log = async (from: readonly string[], not: readonly string[] = []) => {
      const said = await cases.ask(repo.dir, ["log", "--format=%H", ...from, ...not.map((one) => `^${one}`)]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(cases.repository(repo.dir).logSync({ from, not }), `${from.join()} ^${not.join()}`).toEqual(git);
      return git;
    };
    const tree = cases.git(repo.dir, "rev-parse", `${ids[1]}^{tree}`);
    repo = cases.next(repo, (repo) => {
      replace(repo, tree, ids[0]!);
    });
    expect(await log(["HEAD"])).toEqual([...ids].reverse());
    expect(await log([tree])).toEqual([tree]);
    expect(await log(["HEAD"], [tree])).toBeNull();
    expect(await log([tree, "HEAD"])).toBeNull();
    expect(await log(["HEAD", tree])).toBeNull();
  });

  it("fail at a commit whose tree git holds as a commit, another having named it a parent, a tree read as one damage", async () => {
    let repo = made(init);
    const { ids } = repo;

    const log = async (from: string, not: string) => {
      const said = await cases.ask(repo.dir, ["log", "--format=%H", from, `^${not}`]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(cases.repository(repo.dir).logSync({ from, not }), `${from} ^${not}`).toEqual(git);
      return git;
    };
    const t0 = cases.git(repo.dir, "rev-parse", `${ids[0]}^{tree}`);
    const t = cases.git(repo.dir, "rev-parse", `${ids[1]}^{tree}`);
    // x has tree t; y names t a parent, read before x
    const { now, x2, y } = cases.nextOf(repo, (repo) => {
      const x = literal(repo.dir, t, ids[0]!, "x");
      const x2 = literal(repo.dir, t0, x, "x2");
      const y = literal(repo.dir, t0, t, "y");
      return { now: repo, x2, y };
    });
    repo = now;
    expect(await log(x2, y)).toBeNull();
    // y's parent is a tree: damage where the walk reads it, where git passes over it
    expect((await cases.ask(repo.dir, ["log", "--format=%H", ids[0]!, `^${y}`]))?.toString()).toBe(`${ids[0]}\n`);
    const damaged = expect.objectContaining({ code: "EDAMAGED", object: t });
    expect(() => cases.repository(repo.dir).logSync({ from: ids[0]!, not: y })).toThrow(damaged);
  });

  it("take a commit whose tree is a graph commit git has yet to look up", async () => {
    let repo = made(init);
    const { ids } = repo;

    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "commit-graph", "write", "--reachable");
    });
    const log = async (from: readonly string[]) => {
      const said = await cases.ask(repo.dir, ["log", "--format=%H", ...from]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(cases.repository(repo.dir).logSync({ from }), from.join()).toEqual(git);
      return git;
    };
    const { now, head, middle } = cases.nextOf(repo, (repo) => {
      const head = literal(repo.dir, ids[3]!, ids[2]!, "tree head");
      const middle = literal(repo.dir, ids[1]!, ids[0]!, "tree middle");
      return { now: repo, head, middle };
    });
    repo = now;
    expect(await log([head])).toEqual([head, ids[2], ids[1], ids[0]]);
    expect(await log([middle])).toEqual([middle, ids[0]]);
    const { now: now1, second } = cases.nextOf(repo, (repo) => {
      const second = literal(repo.dir, ids[2]!, ids[0]!, "tree second");
      return { now: repo, second };
    });
    repo = now1;
    expect(await log([second])).toEqual([second, ids[0]]);
  });

  it("fail a diff of a commit whose parent git read first as a tree, on either side, replacing or not", async () => {
    let repo = made(init);
    const { ids } = repo;
    const tree = cases.git(repo.dir, "rev-parse", `${ids[1]}^{tree}`);
    const t0 = cases.git(repo.dir, "rev-parse", `${ids[0]}^{tree}`);
    repo = cases.next(repo, (repo) => {
      cases.git(repo.dir, "update-ref", "refs/heads/c", literal(repo.dir, t0, tree, "c"));
    });
    const diffs = async () =>
      Promise.all(
        [
          { from: `${tree}^{tree}`, to: "c" },
          { from: "c", to: `${tree}^{tree}` },
          { from: `${ids[1]}^{tree}`, to: "c" },
          { from: `${tree}^{object}`, to: "c" },
          { from: tree, to: "c" },
        ].map((options) => cases.expectDiff(repo.dir, options)),
      );
    expect(await diffs()).toEqual([null, null, null, null, null]);
    repo = cases.next(repo, (repo) => {
      replace(repo, cases.blob(repo.dir, "x\n"), cases.blob(repo.dir, "y\n"));
    });
    expect(await diffs()).toEqual([null, null, null, null, null]);
  });

  it("walk on from a commit git fails to parse to the parents before the bad one, where mergedInto does", async () => {
    let repo = made(init);
    const { ids } = repo;

    const tree = `${ids[0]}^{tree}`;
    repo = cases.next(repo, (repo) => {
      const merge = cases.git(repo.dir, "commit-tree", tree, "-p", ids[0]!, "-p", ids[1]!, "-m", "merge");
      const top = cases.git(repo.dir, "commit-tree", tree, "-p", merge, "-m", "top");
      cases.git(repo.dir, "update-ref", "refs/heads/top", top);
      cases.git(repo.dir, "update-ref", "refs/heads/a-blob", ids[1]!);
      cases.git(repo.dir, "update-ref", "refs/heads/z", ids[0]!);
      replace(repo, ids[1]!, cases.blob(repo.dir, "no commit\n"));
    });
    const said = await cases.ask(repo.dir, ["for-each-ref", "--format=%(refname)", "--merged=top", "refs/heads/"]);
    expect(said?.toString().trimEnd().split("\n")).toEqual(["refs/heads/top", "refs/heads/z"]);
    expect(
      cases
        .repository(repo.dir)
        .mergedIntoSync("top", { prefix: "refs/heads/" })
        ?.map((ref) => ref.name),
    ).toEqual(["refs/heads/top", "refs/heads/z"]);
  });

  it("fail again at a grafted commit git failed to parse, each time it is read", async () => {
    let repo = made(init);
    const { ids } = repo;

    const { now, blob } = cases.nextOf(repo, (repo) => {
      const blob = cases.blob(repo.dir, "no commit\n");
      cases.git(repo.dir, "update-ref", "refs/x/a-blob", blob);
      cases.git(repo.dir, "update-ref", "refs/x/c1", ids[2]!);
      cases.git(repo.dir, "update-ref", "refs/x/c2", ids[2]!);
      cases.git(repo.dir, "update-ref", "refs/x/y", ids[1]!);
      cases.git(repo.dir, "update-ref", "refs/x/z", ids[0]!);
      return { now: repo, blob };
    });
    repo = now;
    const merged = async (graft: string) => {
      repo = cases.next(repo, (repo) => cases.puts(repo.dir, { ".git/info/grafts": `${graft}\n` }));
      const said = await cases.ask(repo.dir, ["for-each-ref", "--format=%(refname)", "--merged=HEAD", "refs/x/"]);
      const git = said?.toString().split("\n").filter(Boolean) ?? null;
      expect(
        cases
          .repository(repo.dir)
          .mergedIntoSync("HEAD", { prefix: "refs/x/" })
          ?.map((ref) => ref.name) ?? null,
        graft,
      ).toEqual(git);
      return git;
    };
    expect(await merged(`${ids[2]} ${blob} ${ids[0]}`)).toEqual([]);
    expect(await merged(`${ids[2]} ${ids[1]} ${blob}`)).toEqual(["refs/x/y", "refs/x/z"]);
  });
});
