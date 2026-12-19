import { lutimesSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";

import type { GitDiffOptions, GitFileStatus } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { FORMATS, GitCases, INDEX } from "./_git-cases";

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

const DIFFS: readonly GitDiffOptions[] = [
  { format: "raw" },
  { format: "numstat" },
  { format: "raw", renames: true },
  { to: INDEX, format: "raw" },
  { to: INDEX, format: "raw-numstat" },
  { from: "HEAD~1", to: "HEAD", format: "raw-numstat" },
  { from: "other", to: "HEAD", format: "numstat", renames: true },
  { from: "other", to: "HEAD", mergeBase: true, format: "name-status" },
];

function made(init: readonly string[]): Repo {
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
  return { dir, ids, other };
}

const replace = (repo: Repo, of: string, by: string, base = "refs/replace/") =>
  cases.git(repo.dir, "update-ref", `${base}${of}`, by);

/** Expects what git says of the objects and the history, and gives how many commits git log lists from HEAD, null where
 *  it fails, with the type and text git has of each of `names`. */
async function expectHistory(
  { dir, ids, other }: Repo,
  names: readonly string[] = [],
  env: Env = cases.env,
  root = dir,
): Promise<{ log: number | null; read: (string | null)[] }> {
  const ask = async (...args: string[]) => (await cases.ask(root, args, env))?.toString("latin1") ?? null;
  const lines = async (...args: string[]) => (await ask(...args))?.split("\n").filter(Boolean) ?? null;
  const repository = cases.repository(root, env);
  const revisions = ["HEAD", "HEAD~1", "HEAD~3", "HEAD^{tree}", "v1^{commit}", "HEAD:a", "HEAD:s/x", ...ids, ...names];

  const resolved = await Promise.all(
    revisions.map(async (name) => (await lines("rev-parse", "--verify", "-q", "--end-of-options", name))?.[0] ?? null),
  );
  expect(repository.resolveSync(revisions)!.map((id) => id ?? null)).toEqual(resolved);
  expect(await repository.resolve(revisions)).toEqual(repository.resolveSync(revisions));

  const texts = await Promise.all(
    revisions.map(async (name) => {
      const type = (await ask("cat-file", "-t", name))?.trim();
      return type === undefined ? null : `${type} ${await ask("cat-file", type, name)}`;
    }),
  );
  const objects = repository.readSync(revisions)!;
  expect(objects.map((one) => (one ? `${one.type} ${one.data.toString("latin1")}` : null))).toEqual(texts);
  expect(objects.map((one) => one?.id ?? null)).toEqual(resolved.map((id, i) => (texts[i] === null ? null : id)));
  expect(await repository.read(revisions)).toEqual(objects);

  for (const name of ["HEAD", "HEAD~1", "v1", ids[0]!]) {
    const tree = await ask("ls-tree", "-z", "-r", "--full-tree", name);
    expect(repository.treeSync(name, { recursive: true })?.toString("latin1") ?? null, `tree ${name}`).toBe(tree);
    expect((await repository.tree(name, { recursive: true }))?.toString("latin1") ?? null).toBe(tree);
    const short = (await lines("rev-parse", "--short", name))?.[0] ?? null;
    expect([repository.shortIdSync(name), await repository.shortId(name)], name).toEqual([short, short]);
  }

  const log = await lines("log", "--format=%H", "HEAD");
  expect(repository.logSync()).toEqual(log);
  expect(await repository.log()).toEqual(log);
  expect(repository.logSync({ from: "HEAD", not: "other", firstParent: true })).toEqual(
    await lines("log", "--format=%H", "--first-parent", "HEAD", "^other"),
  );
  const bases = await cases.ask(root, ["merge-base", "--all", "HEAD", other], env);
  const based = bases?.toString().split("\n").filter(Boolean) ?? null;
  expect([repository.mergeBasesSync("HEAD", other), await repository.mergeBases("HEAD", other)]).toEqual([
    based,
    based,
  ]);
  const counts = (await ask("rev-list", "--left-right", "--count", "HEAD...other"))?.trim().split("\t") ?? null;
  const ahead = counts && { ahead: Number(counts[0]), behind: Number(counts[1]) };
  expect([repository.aheadBehindSync("HEAD", "other"), await repository.aheadBehind("HEAD", "other")]).toEqual([
    ahead,
    ahead,
  ]);
  const above = (await lines("rev-list", "HEAD"))?.includes(ids[0]!) ?? null;
  expect([repository.isAncestorSync(ids[0]!, "HEAD"), await repository.isAncestor(ids[0]!, "HEAD")]).toEqual([
    above,
    above,
  ]);
  const merged = await lines("for-each-ref", "--format=%(refname)", "--merged=HEAD", "refs/heads/");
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
  const answers = await expectHistory(repo, names, env, root);
  const repository = cases.repository(root, env);
  await cases.expectChanges(repo.dir, undefined, { root, env, renames: true });
  expect(await repository.changes({ untracked: "all" })).toEqual(repository.changesSync({ untracked: "all" }));
  for (const options of DIFFS) {
    await cases.expectDiff(repo.dir, options, { root, env });
    expect(await repository.diff(options)).toEqual(repository.diffSync(options));
  }
  return answers;
}

describe.each(FORMATS)("GitRepository where git reads other objects than the ids name, %s", (_name, init) => {
  /** A commit of the first one's tree and no parent, and one of no object's id. */
  const alone = (repo: Repo) => cases.git(repo.dir, "commit-tree", `${repo.ids[0]}^{tree}`, "-m", "alone");
  const none = (repo: Repo) => "1".repeat(repo.ids[0]!.length);

  it("gives a commit's, a tree's and a blob's replacement under their own ids", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    replace(repo, ids[1]!, alone(repo));
    expect(await expectAnswers(repo, [ids[1]!])).toMatchObject({
      log: 3,
      read: [expect.stringMatching(/\n\nalone\n$/)],
    });
    cases.git(dir, "pack-refs", "--all");
    cases.git(dir, "repack", "-q", "-a", "-d");
    cases.git(dir, "commit-graph", "write", "--reachable");
    expect((await expectAnswers(repo)).log).toBe(3);

    const tree = cases.git(dir, "rev-parse", "HEAD^{tree}");
    const below = cases.git(dir, "rev-parse", "HEAD:s");
    replace(repo, tree, cases.git(dir, "rev-parse", `${ids[0]}^{tree}`));
    expect((await expectAnswers(repo, [tree])).read[0]).toMatch(/^tree /);
    replace(repo, below, cases.git(dir, "rev-parse", "HEAD:s/t"), "refs/replace/deeper/");
    const x = cases.git(dir, "rev-parse", "HEAD:a");
    replace(repo, x, cases.blob(dir, "other\ntext\n"));
    expect((await expectAnswers(repo, [below, x])).read[1]).toBe("blob other\ntext\n");
    await cases.expectDiff(dir, { from: "HEAD~1", to: "HEAD", format: "hunks" });
  });

  it("gives the content git compares a replaced blob by, its file checked out, touched or of the replacement's", async () => {
    const repo = made(init);
    const dir = repo.dir;
    const by = cases.blob(dir, "by\n");
    replace(repo, cases.git(dir, "rev-parse", "HEAD:a"), by);
    replace(repo, cases.git(dir, "rev-parse", "HEAD:b"), cases.blob(dir, "b\nb\n"));
    cases.git(dir, "rm", "-q", "--cached", "s/x");
    const renamed = { to: INDEX, from: "HEAD~1", renames: true, format: "raw-numstat" } as const;
    await cases.expectDiff(dir, renamed);
    await expectAnswers(repo);
    cases.puts(dir, { a: "by\n" });
    expect(await cases.expectDiff(dir, { format: "name-only" })).not.toContain("a\0");
    expect(await cases.expectChanges(dir)).toContain(" M a");
    await expectAnswers(repo);
    cases.puts(dir, { b: "b\n" });
    await expectAnswers(repo);
    cases.puts(dir, { ".gitattributes": "a text\n", "s/t/y": "by\n" });
    cases.git(dir, "add", "a", "s/t/y", ".gitattributes");
    await cases.expectDiff(dir, renamed);
    await expectAnswers(repo);
  });

  it("gives the content of a file staged and then touched, its new blob replaced", async () => {
    const repo = made(init);
    const dir = repo.dir;
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
    cases.puts(dir, { old: lines });
    cases.git(dir, "add", "old");
    cases.git(dir, "commit", "-q", "-m", "old");
    cases.git(dir, "mv", "old", "new");
    cases.puts(dir, { a: "1\n2\n3\n", new: `${lines}more\n` });
    cases.git(dir, "add", "a", "new");
    for (const name of ["a", "new"]) {
      replace(repo, cases.git(dir, "rev-parse", `:${name}`), cases.blob(dir, "by\n"));
      utimesSync(`${dir}/${name}`, 1, 1);
    }
    expect(await cases.expectDiff(dir, { format: "numstat" })).toContain("3\t1\ta\0");
    await cases.expectDiff(dir, { format: "hunks" });
    expect(await cases.expectDiff(dir, { format: "name-status", renames: true })).toMatch(/R09\d\0old\0new\0/);
    await expectAnswers(repo);
  });

  it.skipIf(isWindows)("compares a link with what its blob is replaced by, whatever then decides", async () => {
    const repo = made(init);
    const dir = repo.dir;
    const link = `${dir}/l`;
    const point = (to: string, time: number) => {
      rmSync(link, { force: true });
      symlinkSync(to, link);
      lutimesSync(link, time, time);
    };
    const told = async (state: GitFileStatus, changes: readonly string[]) => {
      await cases.expectStates(dir, { l: state });
      expect(await cases.expectChanges(dir)).toEqual(changes);
      await cases.expectDiff(dir, { format: "raw" });
      await cases.expectDiff(dir, { format: "numstat" });
    };
    point("b", 1);
    cases.git(dir, "add", "l");
    cases.git(dir, "commit", "-q", "-m", "link");
    replace(repo, cases.git(dir, "rev-parse", "HEAD:l"), cases.blob(dir, "c"));
    await told("clean", []); // by its stat alone
    utimesSync(`${dir}/.git/index`, 1, 1);
    await told("modified", [" M l"]); // as new as the index
    utimesSync(`${dir}/.git/index`, 9, 9);
    lutimesSync(link, 5, 5);
    await told("modified", [" M l"]);
    point("c", 5);
    await told("clean", []);
    point("a", 1);
    cases.git(dir, "add", "l");
    replace(repo, cases.git(dir, "rev-parse", ":l"), cases.blob(dir, "d"));
    await told("clean", ["M  l"]);
    lutimesSync(link, 5, 5);
    await told("modified", ["MM l"]);
  });

  it("compares a file with what its blob is replaced by for status(), by its id for changes()", async () => {
    const repo = made(init);
    const dir = repo.dir;
    const told = async (state: GitFileStatus, changes: readonly string[]) => {
      await cases.expectStates(dir, { c: state });
      expect(await cases.expectChanges(dir)).toEqual(changes);
      await cases.expectDiff(dir, { format: "raw" });
    };
    const write = (text: string, time: number) => {
      writeFileSync(`${dir}/c`, text);
      utimesSync(`${dir}/c`, time, time);
    };
    write("1\n2\n", 1);
    writeFileSync(`${dir}/.gitattributes`, "c text=auto\n");
    cases.git(dir, "add", "c", ".gitattributes");
    cases.git(dir, "commit", "-q", "-m", "c");
    const id = cases.git(dir, "rev-parse", "HEAD:c");
    replace(repo, id, cases.blob(dir, "3\n4\n"));
    utimesSync(`${dir}/.git/index`, 1, 1);
    await told("clean", []); // as new as the index, git diff asks first by the id too
    utimesSync(`${dir}/.git/index`, 9, 9);
    write("1\n2\n", 5);
    await told("modified", []);
    write("3\n4\n", 5);
    await told("clean", [" M c"]);
    write("1\r\n2\r\n", 1);
    cases.git(dir, "add", "c");
    write("1\r\n2\r\n", 5);
    await told("modified", []);
    replace(repo, id, cases.blob(dir, "1\r\n2\r\n")); // git converts no file whose copy in the index has a CRLF
    await told("clean", [" M c"]);
    replace(repo, id, cases.git(dir, "rev-parse", "HEAD^{tree}")); // which git takes for no copy there
    expect(await cases.expectChanges(dir)).toEqual([]);
  });

  it("counts the file on disk for a replaced blob where git reads it: not one left unchecked, null in a sparse checkout", async () => {
    const repo = made(init);
    const dir = repo.dir;
    replace(repo, cases.git(dir, "rev-parse", "HEAD:a"), cases.blob(dir, "1\n2\n3\n"));
    const staged: GitDiffOptions = { from: "HEAD~1", to: INDEX, format: "numstat" };
    expect(await cases.expectDiff(dir, staged)).toBe("1\t1\ta\0");
    for (const mark of ["assume-unchanged", "skip-worktree"]) {
      cases.git(dir, "update-index", `--${mark}`, "a");
      expect(await cases.expectDiff(dir, staged), mark).toBe("3\t1\ta\0");
      cases.git(dir, "update-index", `--no-${mark}`, "a");
    }
    cases.git(dir, "config", "core.sparseCheckout", "true");
    expect(cases.repository(dir).diffSync(staged)).toBeNull(); // by the patterns too, git reads the file
    expect(await cases.expectDiff(dir, { ...staged, format: "raw", renames: true })).not.toBe(""); // nothing to pair
    expect(await cases.expectDiff(dir, { from: "HEAD~1", to: "HEAD", format: "numstat" })).toBe("3\t1\ta\0");
  });

  it("gives as many commits as the limit asks for before one replaced by, or grafted to, a gone one", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    const gone = alone(repo);
    const limits = () =>
      Promise.all(
        [1, 2, 3].map(async (limit) => [
          cases.repository(dir).logSync({ limit })?.length ?? null,
          (await cases.ask(dir, ["log", "--format=%H", `-${limit}`]))?.toString().split("\n").filter(Boolean).length ??
            null,
        ]),
      );
    const cut = [
      [1, 1],
      [2, null], // as where nothing is replaced: the commits asked for, where git fails at the parent of the last
      [null, null],
    ];
    replace(repo, ids[1]!, gone);
    rmSync(`${dir}/.git/objects/${gone.slice(0, 2)}/${gone.slice(2)}`);
    expect(await limits()).toEqual(cut);
    cases.git(dir, "update-ref", "-d", `refs/replace/${ids[1]}`);
    expect(await limits()).toEqual([1, 2, 3].map((limit) => [limit, limit]));
    cases.puts(dir, { ".git/info/grafts": `${ids[2]} ${gone}\n` });
    expect(await limits()).toEqual(cut);
  });

  it("follows four replacements of replacements, and fails as git does at five, a loop or an object not there", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    const chain = [
      ids[1]!,
      ...["1", "2", "3", "4"].map((m) => cases.git(dir, "commit-tree", `${ids[0]}^{tree}`, "-m", m)),
    ];
    chain.slice(1).forEach((by, i) => replace(repo, chain[i]!, by));
    expect(await expectAnswers(repo, [ids[1]!])).toMatchObject({ log: 3, read: [expect.stringMatching(/\n\n4\n$/)] });
    replace(repo, chain[4]!, ids[0]!);
    expect((await expectAnswers(repo, [chain[1]!])).log).toBeNull();
    replace(repo, chain[1]!, chain[1]!);
    expect((await expectAnswers(repo)).log).toBeNull();
    cases.git(dir, "update-ref", "-d", `refs/replace/${ids[1]}`);
    expect((await expectAnswers(repo, [chain[1]!])).log).toBe(4);
  });

  it("reads a tag, a path and a revision through objects replaced by ones of another type", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    const blob = cases.git(dir, "rev-parse", "HEAD:b");
    replace(repo, ids[2]!, cases.git(dir, "rev-parse", `${ids[0]}^{tree}`));
    expect(await expectHistory(repo, ["v1:a", "v1^{}"])).toMatchObject({ log: null, read: ["blob a0\n", null] });
    cases.git(dir, "update-ref", "-d", `refs/replace/${ids[2]}`);
    replace(repo, blob, ids[0]!);
    expect((await expectAnswers(repo, [blob, `${blob}^{commit}`])).read[0]).toMatch(/^commit /);
  });

  it("takes an id for what the commit, the parent or the graft that names it says, each revision asked apart", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    const tree = (name: string) => cases.git(dir, "rev-parse", `${name}^{tree}`);
    const log = async (from: string, not?: string) => {
      const said = await cases.ask(dir, ["log", "--format=%H", from, ...(not === undefined ? [] : [`^${not}`])]);
      expect(cases.repository(dir).logSync({ from, not })).toEqual(
        said?.toString().split("\n").filter(Boolean) ?? null,
      );
      return said?.toString() ?? null;
    };
    const top = tree("HEAD");
    const below = cases.git(dir, "rev-parse", "HEAD:s");
    replace(repo, top, ids[0]!);
    expect(await cases.expectDiff(dir, { from: ids[1], to: "HEAD", format: "name-only" })).toBe("a\0");
    cases.git(dir, "replace", "-d", top);
    replace(repo, below, ids[0]!);
    expect(await cases.expectDiff(dir, { from: ids[1], to: "HEAD", format: "name-only" })).toContain("s/b\0");
    expect(cases.repository(dir).treeSync("HEAD", { recursive: true })).toBeNull(); // git ls-tree -r fails there
    cases.git(dir, "replace", "-d", below);

    replace(repo, ids[0]!, tree(ids[0]!));
    expect(await log("HEAD", ids[1])).toBe(`${ids[3]}\n${ids[2]}\n`); // ids[1]'s parent is no commit, and left out
    expect(await log("HEAD")).toBeNull();
    expect((await expectHistory(repo, [`${ids[0]}^{tree}`])).read[0]).toMatch(/^tree /); // but HEAD~3 is none
    cases.puts(dir, { ".git/info/grafts": `${ids[0]} ${ids[2]}\n` });
    expect(await log(ids[0]!)).toBe(""); // a tree, and no commit has been read that names it
    rmSync(`${dir}/.git/info/grafts`);
    cases.git(dir, "replace", "-d", ids[0]!);

    const empty = cases.gitIn(dir, "", "mktree");
    const bare = cases.git(dir, "commit-tree", empty, "-m", "empty");
    replace(repo, empty, top);
    expect(await cases.expectDiff(dir, { from: bare, to: "HEAD", format: "name-only" })).toBe("a\0b\0s/t/y\0s/x\0");
    await expectHistory(repo, [empty, bare, `${bare}^{tree}`]);
  });

  it("takes the refs git does: by the end of their names, in any case, and fails where two replace one object", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    replace(repo, `deeper/${ids[1]!.toUpperCase()}.old`, alone(repo));
    replace(repo, "name", ids[0]!);
    replace(repo, ids[2]!.slice(1), ids[0]!);
    expect((await expectAnswers(repo)).log).toBe(3);
    replace(repo, ids[1]!, ids[0]!);
    expect(await expectAnswers(repo, ["HEAD", ids[3]!])).toEqual({ log: null, read: [null, null] });
    expect(cases.repository(dir).resolveSync(["HEAD"])).toEqual([ids[3]]);
  });

  it("sees, kept between questions, what is replaced since, packed or not, and what no longer is", () => {
    const repo = made(init);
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

  it("replaces by the refs GIT_REPLACE_REF_BASE names, and by none where the environment or the config turns it off", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    replace(repo, ids[1]!, alone(repo), "refs/other/");
    replace(repo, ids[2]!, alone(repo));
    const logs = async (env: Env) => (await expectAnswers(repo, [], { ...cases.env, ...env })).log;
    expect(await logs({})).toBe(2);
    expect(await logs({ GIT_REPLACE_REF_BASE: "refs/other/" })).toBe(3);
    expect(await logs({ GIT_REPLACE_REF_BASE: "" })).toBe(2);
    expect(await logs({ GIT_REPLACE_REF_BASE: "refs/nosuch/" })).toBe(4);
    expect(await logs({ GIT_NO_REPLACE_OBJECTS: "" })).toBe(4);
    expect(await logs({ GIT_NO_REPLACE_OBJECTS: "1", GIT_REPLACE_REF_BASE: "refs/other/" })).toBe(4);
    cases.git(dir, "config", "core.useReplaceRefs", "false");
    expect(await logs({ GIT_REPLACE_REF_BASE: "refs/other/" })).toBe(4);
    // git ends by an assertion of its own on a base that does not end in `/`, once it reads an object
    cases.git(dir, "config", "core.useReplaceRefs", "true");
    const cut = cases.repository(dir, { ...cases.env, GIT_REPLACE_REF_BASE: "refs/other" });
    expect([cut.logSync(), cut.changesSync(), cut.resolveSync(["HEAD"])]).toEqual([null, null, [ids[3]]]);
  });

  it("asks the whole config whether to replace, its last value of all, and fails at one git refuses", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    replace(repo, ids[1]!, alone(repo));
    replace(repo, cases.git(dir, "rev-parse", "HEAD:b"), cases.blob(dir, "by\nby\n"));
    const file = `${dir}-config`;
    writeFileSync(file, "[core]\n\tuseReplaceRefs = false\n");
    const set = (value: string): Env => ({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.useReplaceRefs",
      GIT_CONFIG_VALUE_0: value,
    });
    const logs = async (env: Env) => (await expectAnswers(repo, [], { ...cases.env, ...env })).log;
    expect(await logs({ GIT_CONFIG_GLOBAL: file })).toBe(4);
    expect(await logs({ GIT_CONFIG_PARAMETERS: "'core.useReplaceRefs'='false'" })).toBe(4);
    expect(await logs(set("false"))).toBe(4);
    expect(await logs({ GIT_CONFIG_GLOBAL: file, ...set("true") })).toBe(3);
    cases.git(dir, "config", "include.path", file);
    expect(await logs({})).toBe(4);
    expect(await logs(set("true"))).toBe(3);
    cases.git(dir, "config", "--unset", "include.path");
    cases.git(dir, "config", "extensions.worktreeConfig", "true");
    cases.git(dir, "config", "--worktree", "core.useReplaceRefs", "false");
    expect(await logs({})).toBe(4);

    cases.git(dir, "config", "--worktree", "--unset", "core.useReplaceRefs");
    writeFileSync(file, "[include]\n\tpath = %(prefix)/no/such/file\n");
    const later = { ...cases.env, GIT_CONFIG_GLOBAL: file };
    const says = await cases.ask(dir, ["log", "--format=%H"], later);
    expect(says?.toString()).toBe(`${ids[3]}\n${ids[2]}\n${ids[1]}\n`);
    const prefixless = { ...later, PATH: `${dir}/none` }; // only git can tell where it is installed
    const moment = cases.repository(dir, prefixless);
    expect([moment.logSync(), moment.resolveSync(["HEAD~1"])]).toEqual([null, [undefined]]);
    const none = cases.repository(dir, { ...prefixless, GIT_REPLACE_REF_BASE: "refs/nosuch/" });
    expect(none.logSync()).toHaveLength(4);

    const env = { ...cases.env, ...set("bogus") };
    const refused = [["log"], ["ls-tree", "HEAD"], ["diff", "HEAD~1", "HEAD"], ["status"], ["ls-files"]];
    for (const asked of [env, { ...env, GIT_REPLACE_REF_BASE: "refs/nosuch/" }]) {
      const said = await Promise.all(refused.map((args) => cases.ask(dir, args, asked)));
      expect(said).toEqual([null, null, null, null, null]);
      const repository = cases.repository(dir, asked);
      const diff = repository.diffSync({ from: "HEAD~1", to: "HEAD" });
      const ours = [repository.logSync(), repository.treeSync("HEAD"), diff, repository.changesSync()];
      expect([...ours, repository.trackedSync()]).toEqual([null, null, null, null, null]);
    }
  });

  it("fails where a replacement is no object, and reads an object missing that another replaces", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    replace(repo, none(repo), ids[0]!);
    expect((await expectAnswers(repo, [none(repo)])).read[0]).toMatch(/^commit /);
    cases.git(dir, "update-ref", "-d", `refs/replace/${none(repo)}`);
    if (init.join().includes("reftable")) {
      return; // git writes no such ref, and reads the others from files
    }
    for (const text of ["junk", none(repo), "0".repeat(none(repo).length), "ref: refs/heads/nosuch"]) {
      cases.puts(dir, { [`.git/refs/replace/${ids[1]}`]: `${text}\n` });
      expect(await expectAnswers(repo, [ids[1]!]), text).toEqual({ log: null, read: [null] });
    }
    cases.puts(dir, { [`.git/refs/replace/${ids[1]}`]: "ref: refs/heads/other\n" });
    expect((await expectAnswers(repo)).log).toBe(4);
  });

  it("replaces in a linked work tree, from an alternate, and in a submodule by its own refs", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    replace(repo, ids[1]!, alone(repo));
    cases.git(dir, "worktree", "add", "-q", "-b", "linked", `${dir}-linked`);
    expect((await expectAnswers({ ...repo, dir: `${dir}-linked` })).log).toBe(3);
    cases.git(cases.dir, "clone", "-q", "--shared", dir, `${dir}-shared`);
    cases.git(`${dir}-shared`, "branch", "other", "origin/other");
    expect((await expectAnswers({ ...repo, dir: `${dir}-shared` })).log).toBe(4);
    cases.git(`${dir}-shared`, "update-ref", `refs/replace/${ids[2]}`, ids[0]!);
    expect((await expectAnswers({ ...repo, dir: `${dir}-shared` })).log).toBe(2);

    cases.git(dir, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", `${dir}-shared`, "sub");
    cases.git(dir, "commit", "-q", "-m", "sub");
    const sub = `${dir}/sub`;
    const top = cases.git(sub, "rev-parse", "HEAD^{tree}");
    const changed = async (env: Env = {}) => cases.expectChanges(dir, undefined, { env: { ...cases.env, ...env } });
    expect(await changed()).toEqual([]);
    cases.git(sub, "update-ref", `refs/replace/${top}`, cases.git(sub, "rev-parse", "HEAD~3^{tree}"));
    expect(await changed()).toEqual([" M sub"]);
    expect(await changed({ GIT_NO_REPLACE_OBJECTS: "1" })).toEqual([" M sub"]); // git starts itself there without it
    expect(await changed({ GIT_GRAFT_FILE: "nosuch", GIT_REPLACE_REF_BASE: "refs/nosuch/" })).toEqual([" M sub"]);
    await cases.expectDiff(dir, { format: "raw" });
  });
});

describe.each(FORMATS)("GitRepository where other files tell a commit's parents, %s", (_name, init) => {
  it("takes the parents info/grafts gives, line by line as git reads them", async () => {
    const repo = made(init);
    const { dir, ids, other } = repo;
    cases.git(dir, "commit-graph", "write", "--reachable");
    mkdirSync(`${dir}/.git/info`, { recursive: true });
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
      writeFileSync(`${dir}/.git/info/grafts`, text);
      expect((await expectAnswers(repo)).log, JSON.stringify(text)).toBe(count);
    }
  });

  it("reads GIT_GRAFT_FILE and GIT_SHALLOW_FILE from where git runs, in place of the repository's own", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    mkdirSync(`${dir}/.git/info`, { recursive: true });
    writeFileSync(`${dir}/.git/info/grafts`, `${ids[3]} ${ids[0]}\n`);
    cases.puts(dir, { grafts: `${ids[3]}\n`, shallow: `${ids[2]}\n` });
    const logs = async (env: Env, root = dir) => (await expectAnswers(repo, [], { ...cases.env, ...env }, root)).log;
    for (const root of [dir, `${dir}/s/t`]) {
      expect(await logs({}, root)).toBe(2);
      expect(await logs({ GIT_GRAFT_FILE: "grafts" }, root)).toBe(1);
      expect(await logs({ GIT_GRAFT_FILE: `${dir}/grafts` }, root)).toBe(1);
      for (const file of ["", "nosuch", "s"]) {
        expect(await logs({ GIT_GRAFT_FILE: file }, root), file).toBe(4);
      }
      expect(await logs({ GIT_GRAFT_FILE: "", GIT_SHALLOW_FILE: "shallow" }, root)).toBe(2);
    }
    const bare = { GIT_GRAFT_FILE: "../../grafts" };
    expect(cases.repository(`${dir}/.git/refs`, { ...cases.env, ...bare }).logSync()).toEqual(
      (await cases.ask(`${dir}/.git/refs`, ["log", "--format=%H"], { ...cases.env, ...bare }))!
        .toString()
        .trim()
        .split("\n"),
    );
    rmSync(`${dir}/.git/info/grafts`);
    writeFileSync(`${dir}/.git/shallow`, `${ids[1]}\n`);
    expect(await logs({})).toBe(3);
    expect(await logs({ GIT_SHALLOW_FILE: "" })).toBe(4);
    expect(await logs({ GIT_SHALLOW_FILE: "nosuch" })).toBe(4);
  });

  it("ends at the ids of the shallow file, over a graft, and fails at each commit where a line is none", async () => {
    const repo = made(init);
    const { dir, ids } = repo;
    cases.git(dir, "commit-graph", "write", "--reachable");
    mkdirSync(`${dir}/.git/info`, { recursive: true });
    writeFileSync(`${dir}/.git/info/grafts`, `${ids[3]} ${ids[1]}\n${ids[1]} ${ids[0]}\n`);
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
      writeFileSync(`${dir}/.git/shallow`, text);
      const { log, read } = await expectAnswers(repo, ["HEAD:a"]);
      expect([log, read], JSON.stringify(text)).toEqual([count, ["blob a3\n"]]);
    }
  });
});
