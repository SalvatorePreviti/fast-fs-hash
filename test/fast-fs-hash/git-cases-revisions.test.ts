import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-cases-revisions", { logs: true });

afterAll(() => cases.clean());

type Env = GitCases["env"];

const isWindows = process.platform === "win32";

const expectRevisions = cases.expectRevisions.bind(cases);

const FILES = { a: "1\n", "a~1": "2\n", "d/e/f": "3\n", "d/g": "4\n" };

interface Branches {
  readonly dir: string;
  readonly ids: Readonly<Record<string, string>>;
}

/** A repository whose commits, one for each of `refs`, share no parent but the first. */
function branches(init: readonly string[], refs: readonly string[]): Branches {
  const dir = cases.repo(FILES, ...init);
  const ids: Record<string, string> = { main: cases.git(dir, "rev-parse", "HEAD") };
  for (const ref of refs) {
    ids[ref] = cases.git(dir, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", ref);
    cases.git(dir, "update-ref", `refs/${ref}`, ids[ref]);
  }
  return { dir, ids };
}

/** A repository in which short ids of four digits are of several objects: of a commit and a tag in one pack, of a packed
 *  one and a loose one. `groups`: the types of the objects of each four digits. */
function sharing(init: readonly string[]) {
  const dir = cases.looseRepo(FILES, ...init);
  const commits = Array.from({ length: 500 }, (_, i) =>
    ["commit refs/heads/more", `committer a <a@b.c> ${i} +0000`, "data 0", "", ""].join("\n"),
  );
  const texts = Array.from({ length: 2500 }, (_, i) => `${i}\n`);
  const hash = createHash.bind(undefined, cases.git(dir, "rev-parse", "--show-object-format"));
  const idOf = (type: string, text: string) => hash().update(`${type} ${text.length}\0${text}`).digest("hex");
  const more: string[] = []; // the ids the import gives them, newest first
  for (let i = 0; i < commits.length; ++i) {
    const parent = more[0] === undefined ? "" : `parent ${more[0]}\n`;
    const by = `a <a@b.c> ${i} +0000\n`;
    more.unshift(idOf("commit", `tree ${idOf("tree", "")}\n${parent}author ${by}committer ${by}\n`));
  }
  // Of 700 tags, those that share digits with another object: each is a file of refs/tags too
  const others = new Set([...more, ...texts.map((text) => idOf("blob", text))].map((id) => id.slice(0, 4)));
  const isShared = (i: number) => {
    const text = `object ${more[0]}\ntype commit\ntag t${i}\ntagger a <a@b.c> ${i} +0000\n\n`;
    return others.has(idOf("tag", text).slice(0, 4));
  };
  const tags = Array.from({ length: 700 }, (_, i) => i).filter(isShared);
  const tagged = tags.map((i) =>
    [`tag t${i}`, "from refs/heads/more", `tagger a <a@b.c> ${i} +0000`, "data 0", "", ""].join("\n"),
  );
  writeFileSync(`${dir}/.git/stream`, [...commits, ...tagged].join(""));
  cases.git(dir, "-c", "alias.import=!git fast-import --quiet <.git/stream", "import");
  const listed = cases.git(dir, "rev-list", "more").split("\n");
  const counted = cases.git(dir, "count-objects", "-v");
  const objects = () => {
    const listed = cases.git(dir, "cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)");
    return listed.split("\n").map((line) => line.split(" "));
  };
  // Some ids are of a packed object and a loose one, which are listed apart: the blobs that share digits are loose
  const inPack = new Set(objects().map(([id]) => id!.slice(0, 4)));
  const shares = (text: string) => inPack.has(idOf("blob", text).slice(0, 4));
  const loose = cases.blobs(dir, texts.filter(shares), true);
  cases.blobs(
    dir,
    texts.filter((text) => !shares(text)),
  );
  const groups = new Map<string, string[]>();
  for (const [id, type] of objects()) {
    const digits = id!.slice(0, 4);
    groups.set(digits, [...(groups.get(digits) ?? []), type!]);
  }
  return { dir, more, listed, counted, packed: commits.length + tags.length + 1, loose, groups: [...groups] };
}

describe.each(BOTH_FORMATS)("GitRepository's revisions, %s", (_name, init) => {
  it("read the index by path and stage, a conflict's and a file to be added among them", async () => {
    const { dir, sides } = cases.kept(() => {
      const dir = cases.repo(FILES, ...init);
      const base = cases.git(dir, "rev-parse", "HEAD");
      cases.puts(dir, { a: "ours\n" });
      const ours = cases.commit(dir);
      cases.git(dir, "checkout", "-q", base);
      cases.puts(dir, { a: "theirs\n" });
      cases.git(dir, "rm", "-q", "--cached", "d/g");
      const theirs = cases.commit(dir);
      cases.git(dir, "read-tree", "--empty");
      cases.git(dir, "read-tree", "-i", "-m", base, ours, theirs);
      cases.puts(dir, { new: "n" });
      cases.git(dir, "add", "-N", "new");
      return { dir, sides: ["1\n", "ours\n", "theirs\n"].map((text) => cases.blob(dir, text)) };
    });
    const names = [
      "a",
      "0:a",
      "1:a",
      "2:a",
      "3:a",
      "4:a",
      "d/e/f",
      "2:d/e/f",
      "d",
      "d/",
      "d//e/f",
      "new",
      "a~1",
      "gone",
    ];
    const rows = [":", ":/", ":0:", ":a^{}", ":a~0", ":./a", ":1:./a", ":../a", ":./d//e/./f", ":./d/../a", ":a@{1}"];
    const revisions = [...names.map((name) => `:${name}`), ...rows];
    const ids = await expectRevisions(dir, revisions);
    expect([ids[2], ids[3], ids[4]]).toEqual(sides);
    const below = await expectRevisions(`${dir}/d`, [":./e/f", ":e/f", ":../a~1", ":0:./e/f", ":../../a", ":2:../a"]);
    expect(below.map((id) => id !== null)).toEqual([true, false, true, true, false, true]);
    expect((await expectRevisions(`${dir}/.git`, [":a~1", ":./a~1"]))[0]).not.toBeNull();
  });

  it("read another index, a sparse one, none, and that of a repository with no work tree", async () => {
    const asked = [":a", ":d/e/f", ":d/", ":d/e", ":./d/g"];
    let dir = cases.keptRepo(
      FILES,
      (dir) => {
        cases.puts(dir, { a: "other" });
        cases.git(dir, "add", "a");
        cases.git(dir, "read-tree", "--index-output=.git/second", "HEAD");
      },
      ...init,
    );
    const own = await expectRevisions(dir, asked);
    const env = { ...cases.env, GIT_INDEX_FILE: ".git/second" };
    const second = await expectRevisions(dir, asked, env);
    expect(second[1]).not.toBeNull();
    expect(await expectRevisions(`${dir}/d`, [":a", ":./g"], env)).toEqual([second[0], second[4]]);
    dir = cases.next(dir, (dir) => cases.commit(dir));
    const staged = await expectRevisions(dir, asked);
    dir = cases.next(dir, (dir) => cases.git(dir, "sparse-checkout", "set", "--cone", "--sparse-index", "none"));
    expect(cases.git(dir, "ls-files", "--sparse")).toContain("d/");
    expect(await expectRevisions(dir, asked)).toEqual(staged);
    dir = cases.next(dir, (dir) => cases.git(dir, "config", "core.bare", "true"));
    expect((await expectRevisions(dir, asked))[0]).toBe(staged[0]);
    dir = cases.next(dir, (dir) => rmSync(`${dir}/.git/index`));
    expect((await expectRevisions(dir, asked))[0]).toBeNull();
    expect(own[0]).not.toBeNull();
  });

  it("read a path that starts at ./ or ../ from the folder git runs in", async () => {
    const dir = cases.keptRepo(
      FILES,
      (dir) => cases.git(dir, "worktree", "add", "-q", "--detach", `${dir}-linked`),
      ...init,
    );
    const paths = ["./", "./a", "./a/", "./d", "./d/", "./e/f", "./d//e/./f", "../", "../a", "../a~1", "../d/e/f"];
    const revisions = [...paths, ".", "../../a", "./../d/g", "a", "e/f"].map((path) => `HEAD:${path}`);
    const found = async (root: string, env?: Env) =>
      (await expectRevisions(root, [...revisions, "HEAD^{tree}:./a", "nosuch:./a"], env)).filter((id) => id).length;
    expect(await found(dir)).toBeGreaterThan(6);
    expect(await found(`${dir}/d`)).toBeGreaterThan(6);
    expect(await found(`${dir}/d/e`)).toBeGreaterThan(2);
    expect(await found(`${dir}-linked/d`)).toBeGreaterThan(6);
    const git = { ...cases.env, GIT_DIR: `${dir}/.git` };
    expect(await found(`${dir}/d`, git)).toBeGreaterThan(6); // the folder asked is the work tree
    expect(await found(`${dir}/d`, { ...git, GIT_WORK_TREE: dir })).toBeGreaterThan(6);
    expect(await found(dirname(dir), { ...git, GIT_WORK_TREE: dir })).toBe(1);
    expect(await found(`${dir}/.git`)).toBe(1);
    expect(await found(cases.next(dir, (dir) => cases.git(dir, "config", "core.bare", "true")))).toBe(1);
  });

  it.runIf(process.platform === "darwin")("read it from a folder of a decomposed name as git composes it", async () => {
    for (const value of ["true", "false"]) {
      const dir = cases.keptRepo(
        { "\u{e9}/f": "1" },
        (dir) => {
          rmSync(`${dir}/\u{e9}`, { recursive: true });
          mkdirSync(`${dir}/e\u{301}`);
          cases.git(dir, "config", "core.precomposeUnicode", value);
        },
        ...init,
      );
      const [id] = await expectRevisions(realpathSync.native(`${dir}/e\u{301}`), ["HEAD:./f", ":./f"]);
      expect(id !== null, value).toBe(value === "true");
    }
  });

  it.runIf(gitIs(56))(
    "read from the right: a name git describe gives, what follows a ^{type}, more digits",
    async () => {
      const { dir, other } = cases.kept(() => {
        const dir = cases.looseRepo(FILES, ...init);
        cases.git(dir, "tag", "-a", "-m", "t", "v1");
        return { dir, other: cases.blob(dir, "2\n") };
      });
      const id = cases.git(dir, "rev-parse", "HEAD");
      const some = id.slice(0, 9);
      const blob = cases.git(dir, "rev-parse", "HEAD:a");
      const tree = cases.git(dir, "rev-parse", "HEAD^{tree}");
      const tag = cases.git(dir, "rev-parse", "v1");
      const short = id.length === 40; // else there is no room for more digits
      const rows: [revision: string, names: string | null][] = [
        ...["v1-2", "nosuch-0", "x-ab", "v/1-0"].map((name): [string, string] => [`${name}-g${some}`, id]),
        ...["v1", "x-y", "-1", "a..b-1", "a.lock-1", "@-1", "HEAD:a-1", "x@{u}-1"].map((name): [string, null] => [
          `${name}-g${some}`,
          null,
        ]),
        [`v1-2-g${some}^{tree}`, tree],
        [`v1-2-g${some}~0`, id],
        [`v1-2-g${some}^1`, null],
        [`v1-2-g${some}:a`, blob],
        [`v1-2-g${some}g`, null],
        [`v1-2-g${blob.slice(0, 9)}`, blob],
        [`v1-2-g${tag.slice(0, 9)}`, tag],
        [`v1-2-g${id}`, id],
        [`v1-2-G${some}`, null],
        ["v1-2-gabc", null],
        ["v1^{}:a{b}", id],
        ["v1^{tree}:a{b}", tree],
        ["v1^{commit}zz}", id],
        ["v1^{}@{1}", id],
        ["v1^{blob}:a}", null],
        ["v1^{nosuch}", null],
        ["v1^{", null],
        ["v1^{}", id],
        ["v1^{/}", id],
        ["v1^{tree}:a", blob],
        ["v1^{object}", tag],
        ["HEAD:a~1", other],
        ["HEAD^{}:a{b}~0", id],
        ["HEAD:nosuch~1", null],
        ["HEAD~2147483648", null],
        ["HEAD^99999999999999999999", null],
        ["HEAD:a@{1}", null],
        [`${id}0`, short ? id : null],
        [`${id}0000`, short ? id : null],
        [`${id}f`, null],
        [`${id}0f^0`, null],
        [`${id}g`, null],
        [id + "0".repeat(64 - id.length), id],
        [id + "0".repeat(65 - id.length), null],
        [`${blob}ab`, null],
      ];
      const revisions = rows.map((row) => row[0]);
      expect(await expectRevisions(dir, revisions)).toEqual(rows.map((row) => row[1]));
      const packed = cases.next(dir, (dir) => cases.git(dir, "repack", "-adfq"));
      await expectRevisions(packed, revisions);
      const long = ["^{}", "~0"].map((step) => `HEAD${step.repeat(50_000)}`);
      expect(cases.repository(packed).resolveSync(long)).toEqual([id, id]);
    },
  );

  it("are none for a short id of several objects, but the one core.disambiguate asks for", async () => {
    const made = cases.kept(() => sharing(init));
    expect(made.listed).toEqual(made.more);
    // One pack holds both, so a short id may be of a commit and a tag in it
    expect(made.counted).toMatch(new RegExp(`^in-pack: ${made.packed}\npacks: 1$`, "m"));
    expect(made.loose).not.toEqual([""]);
    const { dir, groups } = cases.copied(made);
    const shared = groups.filter(([, types]) => types.length > 1);
    const pairs = ["blob,commit", "blob,tag", "commit,tag"].map((pair) =>
      shared.filter(([, types]) => types.sort().join() === pair),
    );
    expect(pairs.map((some) => some.length === 0)).toEqual([false, false, false]);
    const asked = [...pairs, shared].flatMap((some) => some.slice(0, 3).map(([digits]) => digits));
    const none = asked.map(() => null);
    expect(await cases.keepAnswers(() => expectRevisions(dir, asked))).toEqual(none);
    const described = await cases.keepAnswers(() =>
      expectRevisions(
        dir,
        asked.map((digits) => `x-1-g${digits}`),
      ),
    );
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    const hinted = (value: string) => {
      writeFileSync(`${dir}/.git/config`, `${own}[core]\ndisambiguate = ${value}\n`);
      return cases.keepAnswers(() => expectRevisions(dir, asked, cases.env, value !== "nosuch"));
    };
    expect(await hinted("commit")).toEqual(described);
    expect(await hinted("Committish")).not.toEqual(described); // a tag is one, or leads to one
    for (const value of ["tree", "treeish", "blob"]) {
      await hinted(value);
    }
    expect(await hinted("nosuch")).toEqual(none);
    expect(await hinted("none")).toEqual(none);
    cases.puts(dir, { ".git/in": "[x]\ny = \0\n" }); // a NUL, past which this library does not read
    writeFileSync(`${dir}/.git/config`, `${own}[core]\ndisambiguate = none\n[include]\npath = in\n`);
    expect(cases.repository(dir).resolveSync(asked)).toEqual(asked.map(() => undefined));
  });

  const marked = ["@{u}", "main@{UPSTREAM}", "HEAD@{u}", "@@{u}", "topic@{u}", "none@{u}", "a/b@{upstream}"];
  const pushed = [
    "@{push}",
    "topic@{Push}",
    "none@{push}",
    "@@{push}",
    ...(gitIs(98) ? ["@{p}", "main@{P}", "topic@{p}"] : []),
  ];
  const followed = ["@{u}~1", "@{u}:d/g", "@{u}^{tree}", "main@{u}x", "heads/main@{u}", "main@{u}@{u}", "x:@{u}"];
  const marks = ["@{u}", "topic@{u}", "@{push}", "topic@{push}"];
  const refs = [
    "heads/topic",
    "heads/a/b",
    "remotes/origin/main",
    "remotes/origin/topic",
    "remotes/fork/main",
    "remotes/fork/topic",
    "remotes/lone/HEAD",
    "tags/topic",
    "other/topic",
  ];
  const remote = (name: string, more = `fetch = +refs/heads/*:refs/remotes/${name}/*`, url = `../${name}`) =>
    `[remote "${name}"]\n${url && `url = ${url}\n`}${more}\n`;
  const branch = (name: string, of: string, merge = `refs/heads/${name}`, more = "") =>
    `[branch "${name}"]\n${of && `remote = ${of}\n`}${merge && `merge = ${merge}\n`}${more}\n`;
  const origin = remote("origin");
  const fork = remote("fork");
  const both = origin + fork + branch("main", "origin") + branch("topic", "origin", "refs/heads/main");

  /** Asks every form in a repository whose config each of `rows` ends in its turn; how many answered, by row. Git takes
   *  none of the texts of `refused`, whatever is asked. */
  async function configured(
    rows: Readonly<Record<string, string>>,
    more: readonly string[] = [],
    refused: readonly string[] = [],
  ): Promise<Readonly<Record<string, number>>> {
    const made = cases.shared(`branches ${[...init, ...more].join(" ")}`, () => branches(init, [...refs, ...more]));
    const { dir } = cases.copied(made);
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    const counts = new Map<string, number>();
    for (const [name, text] of Object.entries(rows)) {
      writeFileSync(`${dir}/.git/config`, own + text);
      const ids = await cases.keepAnswers(() => expectRevisions(dir, marks, cases.env, !refused.includes(name)));
      counts.set(name, ids.filter((id) => id !== null).length);
    }
    return Object.fromEntries(counts);
  }

  it("take a mark of the branch before it, and read on from what it names", async () => {
    const dir = cases.kept(() => {
      const dir = branches(init, refs).dir;
      writeFileSync(`${dir}/.git/config`, readFileSync(`${dir}/.git/config`, "utf8") + both);
      return dir;
    });
    const all = (await expectRevisions(dir, [...marked, ...pushed, ...followed])).map((id) => (id === null ? 0 : 1));
    expect(all.join("")).toBe("1111100" + (gitIs(98) ? "1001110" : "1001") + "1110000");
  });

  it("take a branch's upstream from its remote's fetch refspecs", async () => {
    const all = "fetch = refs/heads/*:refs/remotes/origin/*";
    const tracked = branch("main", "origin");
    const counts = await configured({
      nothing: "",
      "no remote configured": tracked,
      "no merge": origin + branch("main", "origin", ""),
      "no remote named": origin + branch("main", ""),
      "both tracked": both,
      "another name": origin + branch("main", "origin", "refs/heads/topic"),
      "a short merge": origin + branch("main", "origin", "topic"),
      "the first merge": origin + branch("main", "origin", "refs/heads/topic", "merge = refs/heads/main"),
      "a gone one": origin + branch("main", "origin", "refs/heads/gone"),
      "a local one": branch("main", ".", "refs/heads/topic") + branch("topic", ".", "topic"),
      "a local one gone": branch("main", ".", "refs/heads/lone") + branch("topic", ".", "refs/heads/none"),
      "HEAD of ours": branch("main", ".", "HEAD") + branch("topic", ".", "@"),
      "a URL": origin + branch("main", "../origin"),
      "a remote with no URL": remote("origin", undefined, "") + tracked,
      "an emptied URL": remote("origin", `url =\n${all}`) + tracked,
      "one ref fetched": remote("origin", "fetch = refs/heads/main:refs/remotes/fork/topic") + tracked,
      "fetched, not stored": remote("origin", "fetch = refs/heads/main") + tracked,
      "stored nowhere": remote("origin", "fetch = refs/heads/main:") + tracked,
      "two refspecs": remote("origin", `fetch = refs/heads/m*n:refs/remotes/fork/m*n\n${all}`) + tracked,
      "left out by name":
        remote("origin", "fetch = refs/heads/main:refs/remotes/origin/main\nfetch = ^refs/heads/main") + tracked,
      "left out of a pattern": remote("origin", `${all}\nfetch = ^refs/heads/main`) + tracked,
      "left out of itself":
        remote("origin", "fetch = refs/heads/*:refs/heads/*\nfetch = ^refs/heads/m*") +
        tracked +
        branch("topic", "origin"),
      "HEAD fetched": remote("origin", "fetch = @:refs/remotes/origin/main") + branch("main", "origin", "HEAD"),
      "set twice": both + branch("main", "fork", "refs/heads/topic"),
      "no ref's name": branch("main", ".", "refs/../HEAD"),
      "a remote's HEAD": remote("lone", "fetch = refs/heads/main:refs/remotes/lone") + branch("main", "lone"),
    });
    expect(counts["nothing"]).toBe(0);
    expect(counts["both tracked"]).toBe(3);
    expect(counts["a local one gone"]).toBe(1);
    expect(counts["left out by name"]).toBeLessThan(counts["left out of a pattern"]!);
  });

  it("take refs/remotes/HEAD for a ref of that name, no remote's HEAD", async () => {
    const rows = {
      "a local merge": branch("main", ".", "refs/remotes/HEAD"),
      "HEAD fetched": remote("origin", "fetch = HEAD:refs/remotes/HEAD") + branch("main", "origin", "HEAD"),
      "heads fetched":
        remote("origin", "fetch = +refs/heads/*:refs/remotes/*") + branch("main", "origin", "refs/heads/HEAD"),
      "every ref fetched": remote("origin", "fetch = +refs/*:refs/remotes/*") + branch("main", "origin", "refs/HEAD"),
    };
    const answering = (count: number) => Object.fromEntries(Object.keys(rows).map((name) => [name, count]));
    expect(await configured(rows)).toEqual(answering(0));
    expect(await configured(rows, ["remotes/HEAD"])).toEqual(answering(1));
  });

  it("take HEAD for another ref of that name before its branch has a commit", async () => {
    const { dir, id, blob } = cases.kept(() => {
      const { dir, ids } = branches(init, ["remotes/HEAD"]);
      cases.git(dir, "symbolic-ref", "HEAD", "refs/heads/none");
      return { dir, id: ids["remotes/HEAD"], blob: cases.blob(dir, "1\n") };
    });
    expect(await expectRevisions(dir, ["HEAD", "@", "HEAD^0", "HEAD:a"])).toEqual([id, id, id, blob]);
    await cases.expectRefs(dir, ["HEAD", "@"]);
    expect(cases.repository(dir).refsSync(["HEAD"])).toEqual([{ name: "refs/remotes/HEAD", oid: id, target: null }]);
  });

  it("leave to git what it reads elsewhere, or where its config cannot be read, and throw GitRepositoryDamagedError where its index does not parse", async () => {
    const { dir, ids } = cases.copied(cases.kept(() => branches(init, refs)));
    const config = `${dir}/.git/config`;
    const own = `${readFileSync(config, "utf8")}[push]\ndefault = current\n`;
    const told = (text: string) => {
      writeFileSync(config, own + text);
      return cases.repository(dir).resolveSync(["@{u}", "@{push}", "HEAD"])!;
    };
    const id = ids["main"]!; // HEAD's
    const left = [undefined, undefined, id];
    const old = branch("main", "old");
    expect(told(old)).toEqual([null, null, id]);
    for (const folder of ["remotes", "branches"]) {
      cases.puts(dir, { [`.git/${folder}/old`]: folder === "remotes" ? "URL: ../old\n" : "../old\n" });
      expect(told(old), folder).toEqual(left);
      rmSync(`${dir}/.git/${folder}/old`);
    }
    const secret = remote("origin", undefined, "https://a:b@nosuch.invalid/x") + branch("main", "origin");
    expect(told(`${secret}[transfer]\ncredentialsInUrl = die\n`)).toEqual(left);
    cases.puts(dir, { ".git/in": "[x]\ny = \0\n" });
    expect(told(`${both}[include]\npath = in\n`)).toEqual(left);

    told("[core]\nbare = true\n");
    const treeless = { ...cases.env, GIT_INDEX_FILE: "index" };
    const said = await cases.keepAnswers(() => cases.ask(dir, ["rev-parse", "--verify", ":a"], treeless));
    expect(said).toBeNull(); // from the folder asked
    expect(cases.repository(dir, treeless).resolveSync([":a", "HEAD"])).toEqual([null, id]);
    told("");
    writeFileSync(`${dir}/.git/index`, "no index"); // one that does not parse: the repository is damaged
    expect(cases.repository(dir).resolveSync(["HEAD"])).toEqual([id]);
    expect(() => cases.repository(dir).resolveSync([":a", ":0:a", "HEAD"])).toThrow(
      expect.objectContaining({
        code: "EDAMAGED",
        path: `${dir}/.git/index`,
        object: null,
      }),
    );
  });

  it("take the upstream of remote . from the one ref its name means, else from the name as it is", async () => {
    const made = cases.kept(() => {
      const dir = cases.repo(FILES, ...init);
      const [one, two, three] = [cases.commit(dir), cases.commit(dir), cases.commit(dir)];
      const to: Record<string, string> = {
        "refs/tags/refs/heads/one": one,
        "refs/tags/refs/heads/two": one,
        "refs/heads/refs/heads/two": two,
        "refs/heads/there": three,
        "refs/tags/refs/heads/there": one,
        "refs/tags/short": one,
        "refs/heads/tags/short": two,
      };
      cases.gitIn(
        dir,
        Object.entries(to)
          .flatMap(([ref, id]) => `create ${ref} ${id}\n`)
          .join(""),
        "update-ref",
        "--stdin",
      );
      return { dir, one, two, three };
    });
    const { dir, one, two, three } = cases.copied(made);
    const own = readFileSync(`${dir}/.git/config`, "utf8");
    const upstream = async (merge: string, warn: string) => {
      writeFileSync(`${dir}/.git/config`, own + branch("main", ".", merge));
      const env = {
        ...cases.env,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.warnAmbiguousRefs",
        GIT_CONFIG_VALUE_0: warn,
      };
      writeFileSync(`${dir}-user`, `[core]\nwarnAmbiguousRefs = ${warn}\n`);
      const user = { ...cases.env, GIT_CONFIG_GLOBAL: `${dir}-user` };
      return cases.keepAnswers(async () => {
        const told = await expectRevisions(dir, ["@{u}", "@{u}@{0}"], env);
        expect(await expectRevisions(dir, ["@{u}", "@{u}@{0}"], user), `the user's ${warn}`).toEqual(told);
        return told;
      });
    };
    expect(await upstream("refs/heads/one", "true")).toEqual([one, null]);
    expect(await upstream("refs/heads/two", "true")).toEqual([null, null]);
    expect(await upstream("refs/heads/two", "false")).toEqual([one, two]);
    expect(await upstream("refs/heads/there", "true")).toEqual([three, three]);
    expect(await upstream("refs/heads/there", "false")).toEqual([three, three]);
    expect(await upstream("tags/short", "true")).toEqual([one, two]);
    expect(await upstream("tags/short", "false")).toEqual([one, null]);
  });

  it("take where a branch is pushed from its remote, its refspecs and push.default", async () => {
    const rows: [string, string][] = [];
    for (const value of ["", "nothing", "matching", "simple", "upstream", "tracking", "current"]) {
      const push = value && `[push]\ndefault = ${value}\n`;
      const named = branch("main", "", "", "pushRemote = fork");
      const local = branch("main", ".", "refs/remotes/origin/main", "pushRemote = origin");
      const at = (name: string, text: string) => rows.push([`${value}${name}`, text + push]);
      at("", both);
      at(", pushDefault", `${both}[remote]\npushDefault = fork\n`);
      at(", pushRemote", `${both}[remote]\npushDefault = none\n${named}`);
      at(", no upstream", origin);
      at(", the only remote", fork);
      at(", two, none of them origin", fork + remote("lone"));
      at(", a local upstream", origin + branch("main", ".", "refs/heads/topic"));
      at(", its remote's local", origin + local);
    }
    const current = `${both}[push]\ndefault = current\n`;
    const to = (...push: string[]) => current + remote("origin", push.map((one) => `push = ${one}`).join("\n"), "");
    const counts = await configured({
      ...Object.fromEntries(rows.filter(([name]) => gitIs(98) || !/^(simple)?, push(Default|Remote)$/.test(name))),
      "pushed elsewhere": to("refs/heads/main:refs/heads/topic"),
      "pushed by pattern": to("+refs/heads/*:refs/heads/*"),
      "pushed below": to("refs/heads/*:refs/heads/x/*", "refs/heads/main:refs/heads/main"),
      "pushed by name alone": to("refs/heads/main"),
      "pushed as matching": to(":"),
      "pushed but left out": to("refs/heads/*:refs/heads/*", "^refs/heads/main"),
      "HEAD pushed": to("HEAD:refs/heads/main"),
      mirror: `${both}[push]\ndefault = nothing\n${remote("origin", "mirror = true", "")}`,
      "another branch set": both + branch("other", "fork"),
    });
    expect(counts[""]).toBeGreaterThan(0);
    // to another remote than the upstream's, simple is current: main is pushed, and topic, whose upstream is main
    if (gitIs(98)) {
      expect(counts["simple, pushDefault"]).toBe(counts["current, pushDefault"]);
    }
    expect(counts["current, pushDefault"]).toBeGreaterThan(counts["upstream, no upstream"]!);
    expect(counts["current, the only remote"]).toBeGreaterThan(0);
  });

  it.runIf(gitIs(56))("take for a URL pushed to the one remote that pushes there", async () => {
    const current = `${both}[push]\ndefault = current\n`;
    const at = (url: string) => current + branch("main", "", "", `pushRemote = ${url}`);
    const counts = await configured({
      "its URL": at("../fork"),
      "no one's URL": at("../nobody"),
      "two of it": at("../fork") + remote("lone", undefined, "../fork"),
      "its push URL": at("../p") + remote("fork", "pushUrl = ../p", ""),
      "not its push URL": at("../fork") + remote("fork", "pushUrl = ../p", ""),
      rewritten: `${at("x:fork")}[url "../"]\ninsteadOf = x:\ninsteadOf = y:\n`,
      "rewritten to push": `${at("x:fork")}[url "../"]\npushInsteadOf = x:\n`,
      "the longest": `${at("x:fork")}[url "../no"]\ninsteadOf = x:\n[url "../fo"]\ninsteadOf = x:fo\n`,
      "a remote pushed elsewhere": `${at("z:fork")}[url "z:"]\npushInsteadOf = ../\n`,
    });
    expect(counts["its URL"]).toBeGreaterThan(counts["no one's URL"]!);
    expect(counts["its push URL"]).toBe(counts["its URL"]);
    expect(counts["rewritten"]).toBe(counts["its URL"]);
  });

  it("are none by a config git refuses", async () => {
    const inRemote = [
      "url",
      "pushUrl",
      "push",
      "fetch",
      "vcs",
      "proxy",
      "mirror = 2x",
      "prune = no!",
      "prune = 08",
      "fetch = a:b:c?",
      "fetch = refs/*:refs/x",
      "fetch = refs/*",
      "fetch = ^a:b",
      "fetch = ^",
      "push = a:",
      "push = refs/*:b",
      "push = x..y",
    ];
    const push = ["[push]\ndefault = none\n", "[push]\ndefault\n"];
    const rows = [
      ...["remote", "pushRemote", "merge"].map((key) => `[branch "topic"]\n${key}\n`),
      ...inRemote.map((line) => `[remote "other"]\n${line}\n`),
      '[branch ""]\nx = y\n',
      "[remote]\npushDefault\n",
      '[url "x"]\ninsteadOf\n',
      '[url "x"]\npushInsteadOf\n',
      ...push,
      "[transfer]\ncredentialsInUrl = maybe\n",
    ];
    const taken = [
      "[remote]\nx = y\n",
      '[remote "/x"]\nfetch = a:b:c?\n',
      '[branch "x"]\ny\n',
      "[push]\ndefault = simple\n",
      "[transfer]\ncredentialsInUrl = warn\n",
      '[remote "other"]\nmirror\n',
      ...(gitIs(98) ? ['[remote "other"]\ntagOpt\n'] : []),
      ...["prune = 1k", "mirror = 0x1", "prune = 010", "pruneTags = -1", "skipFetchAll = +1", "mirror = 00"].map(
        (line) => `[remote "other"]\n${line}\n`,
      ),
    ];
    const counts = await configured(Object.fromEntries([...rows, ...taken].map((row) => [row, both + row])), [], push);
    expect(counts).toEqual(Object.fromEntries([...rows.map((row) => [row, 0]), ...taken.map((row) => [row, 3])]));
  });

  it("take the branch HEAD is on: before its first commit, detached, in a linked work tree", async () => {
    let made = cases.kept(() => {
      const { dir, ids } = branches(init, refs);
      const config = `${dir}/.git/config`;
      writeFileSync(config, readFileSync(config, "utf8") + both + branch("new", "origin", "refs/heads/topic"));
      cases.git(dir, "symbolic-ref", "HEAD", "refs/heads/new");
      return { dir, ids };
    });
    const { ids } = made;
    const asked = ["@{u}", "HEAD@{u}", "@{push}", "main@{u}", "new@{u}"];
    expect((await expectRevisions(made.dir, asked))[0]).toBe(ids["remotes/origin/topic"]);
    made = cases.next(made, ({ dir }) => {
      cases.git(dir, "symbolic-ref", "HEAD", "refs/heads/main");
      cases.git(dir, "worktree", "add", "-q", `${dir}-linked`, "a/b");
      cases.git(`${dir}-linked`, "symbolic-ref", "HEAD", "refs/heads/topic");
    });
    expect((await expectRevisions(`${made.dir}-linked`, asked))[0]).toBe(ids["remotes/origin/main"]);
    made = cases.next(made, ({ dir }) => cases.git(dir, "checkout", "-q", "-f", "--detach", "main"));
    const detached = await expectRevisions(made.dir, asked);
    expect(detached.map((id) => id !== null)).toEqual([false, false, false, true, true]);
    made = cases.next(made, ({ dir }) => {
      cases.git(dir, "update-ref", "-d", "refs/remotes/origin/main");
      const bare = `${dir}-bare`;
      cases.git(cases.dir, "clone", "-q", "--bare", dir, bare);
      cases.git(bare, "config", "branch.topic.remote", ".");
      cases.git(bare, "config", "branch.topic.merge", "refs/heads/main");
    });
    expect((await expectRevisions(made.dir, asked))[3]).toBeNull();
    const ofBare = await expectRevisions(`${made.dir}-bare`, ["topic@{u}", "main@{u}"]);
    expect(ofBare.map((id) => id !== null)).toEqual([true, false]);
  });

  it("are taken by every method that takes one", async () => {
    const { dir, ids } = cases.kept(() => {
      const { dir, ids } = branches(init, refs);
      const config = `${dir}/.git/config`;
      writeFileSync(config, `${readFileSync(config, "utf8")}${both}[push]\ndefault = current\n`);
      cases.puts(dir, { "d/h": "5\n" });
      cases.commit(dir);
      return { dir, ids };
    });
    const root = `${dir}/d`;
    const ours = cases.repository(root);
    const text = async (...args: string[]) => (await cases.ask(root, args))?.toString() ?? null;
    const lines = (said: string | null) => said?.split("\n").slice(0, -1) ?? null;
    const commits = ["@{u}", "topic@{push}", `x-1-g${ids["tags/topic"]!.slice(0, 12)}`, "@{u}^{}"];
    for (const revision of [...commits, "HEAD:../d", "HEAD:./", ":./g", ":a", "topic@{u}", "none@{u}"]) {
      const [object] = ours.readSync([revision])!;
      const type = (await text("cat-file", "-t", revision))?.trim() ?? null;
      expect(object?.type ?? null, revision).toBe(type);
      expect(object?.data ?? null, revision).toEqual(type && (await cases.ask(root, ["cat-file", type, revision])));
      const tree = await cases.ask(root, ["ls-tree", "--full-tree", "-z", revision]);
      expect(ours.treeSync(revision), revision).toEqual(tree);
      const short = await text("rev-parse", "--short", revision);
      expect(ours.shortIdSync(revision), revision).toBe(short?.trim() ?? null);
    }
    for (const revision of commits) {
      expect(ours.logSync({ from: revision }), revision).toEqual(lines(await text("log", "--format=%H", revision)));
      const left = lines(await text("log", "--format=%H", "HEAD", `^${revision}`));
      expect(ours.logSync({ not: revision }), revision).toEqual(left);
      expect(left).toHaveLength(1);
      expect(ours.mergeBasesSync(revision, "HEAD"), revision).toEqual([ids["main"]]);
      const counts = (await text("rev-list", "--left-right", "--count", `${revision}...HEAD`))!.trim().split("\t");
      expect(ours.aheadBehindSync(revision, "HEAD"), revision).toEqual({ ahead: +counts[0]!, behind: +counts[1]! });
      expect(ours.isAncestorSync("main~1", revision), revision).toBe(true);
      const merged = lines(await text("for-each-ref", "--format=%(refname)", `--merged=${revision}`));
      const names = ours.mergedIntoSync(revision, { prefix: "refs/" })?.map((ref) => ref.name);
      expect(names, revision).toEqual(merged);
      const changed = await cases.expectDiff(dir, { from: revision, to: "HEAD", format: "name-status" });
      expect(changed, revision).toBe("A\0d/h\0");
    }
    await cases.expectDiff(dir, { from: "HEAD:./d", to: ":./a" });
    expect((await cases.expectDiff(dir, { from: "HEAD", to: "HEAD:./" }))?.length).toBe(0);
  });
});

describe("GitRepository's revisions of one call", () => {
  const overwrite = (path: string, change: (bytes: Buffer) => Buffer) => {
    const bytes = change(readFileSync(path));
    rmSync(path);
    writeFileSync(path, bytes);
  };
  const tableOf = (dir: string) =>
    `${dir}/.git/reftable/${readFileSync(`${dir}/.git/reftable/tables.list`, "utf8").split("\n")[0]}`;

  const damaged = [
    {
      of: "a ref's file",
      runs: !isWindows && process.getuid?.() !== 0,
      init: [],
      damage: (dir: string) => {
        mkdirSync(`${dir}/.git/refs/heads`, { recursive: true });
        writeFileSync(`${dir}/.git/refs/heads/z045`, "", { mode: 0 });
      },
    },
    {
      of: "a line of packed-refs",
      runs: true,
      init: [],
      damage: (dir: string) =>
        overwrite(`${dir}/.git/packed-refs`, (bytes) => Buffer.from(bytes.toString().replace(/^.(?=.*z045$)/m, "x"))),
    },
    {
      of: "a block of a reftable",
      runs: gitIs(45),
      init: ["--ref-format=reftable"],
      damage: (dir: string) => overwrite(tableOf(dir), (bytes) => bytes.fill(0xff, 1600, 1606)),
    },
  ].filter((row) => row.runs);

  it.each(damaged)("are each told as alone, beside one read from $of that does not read", ({ init, damage }) => {
    const { dir, names, id } = cases.kept(() => {
      const dir = cases.repo(FILES, ...init);
      const names = Array.from({ length: 120 }, (_, i) => `z${String(i).padStart(3, "0")}`);
      const id = cases.git(dir, "rev-parse", "HEAD");
      if (init.length === 0) {
        const lines = names.map((name) => `${id} refs/heads/${name}\n`);
        const head = "# pack-refs with: peeled fully-peeled sorted \n";
        cases.puts(dir, { ".git/packed-refs": head + lines.join("") }); // no file for each
      } else {
        cases.gitIn(dir, names.map((name) => `create refs/heads/${name} HEAD\n`).join(""), "update-ref", "--stdin");
      }
      cases.git(dir, "pack-refs", "--all");
      damage(dir);
      return { dir, names, id };
    });
    const asked = ["main", ...names, "none", "HEAD", "main:a"];
    const alone = asked.map((name) => cases.repository(dir).resolveSync([name])![0]);
    expect([alone[0], alone.at(-2)]).toEqual([id, id]);
    expect(alone).toContain(undefined);
    expect(cases.repository(dir).resolveSync(asked)).toEqual(alone);
    expect(cases.repository(dir).resolveSync([...asked].reverse())).toEqual([...alone].reverse());
  });

  it("are none for a full id of no object, peeled or followed into a path, as git", async () => {
    const dir = cases.keptRepo(FILES);
    const missing = "1".repeat(40);
    const asked = [`${missing}^{tree}`, `${missing}^{commit}`, `${missing}:a`];
    expect(await expectRevisions(dir, asked)).toEqual([null, null, null]);
  });
});

describe("GitRepository's revisions by a message", () => {
  const isMac = process.platform === "darwin";
  const isGlibc = process.platform === "linux" && JSON.stringify(process.report.getReport()).includes('"glibcVersionR');
  // Where git is built with the system's regcomp: with musl and on Windows it brings its own
  const isSystems = isMac || isGlibc;
  const UTF8 = isMac ? "en_US.UTF-8" : "C.UTF-8";
  // A locale of letters of two bytes, whose second may be a byte that stands for a sign alone
  const SJIS = isSystems
    ? ["ja_JP.SJIS", "ja_JP.sjis"].find((name) =>
        spawnSync("locale", ["-a"]).stdout?.toString().split("\n").includes(name),
      )
    : undefined;
  const TIED = 1_700_000_005;

  /** {@link speak}, which every row only reads or copies. */
  const spoken = (): Branches => cases.shared("spoken", speak);

  /** Commits a second apart but the last two, on branches of their own at one time; main is at `merge`. */
  function speak(): Branches {
    const dir = cases.repo(FILES);
    const tree = cases.git(dir, "rev-parse", "HEAD^{tree}");
    const ids: Record<string, string> = {};
    const make = (name: string, parents: readonly string[], time: number, message: string, extra = "\n") => {
      const lines = [`tree ${tree}`, ...parents.map((parent) => `parent ${ids[parent]}`), "author fix <a@x> 1 +0000"];
      const head = `${lines.join("\n")}\ncommitter a <a@x> ${time} +0000\n`;
      const args = ["hash-object", "-t", "commit", "-w", "--literally", "--stdin"];
      ids[name] = cases.gitIn(dir, `${head}${extra}${message}`, ...args).trim();
    };
    make("root", [], TIED - 5, "first\n");
    make("fix", ["root"], TIED - 4, "fix a.b\n\nbody word9\n");
    make("side", ["root"], TIED - 3, "Add (x)\n");
    make("accent", ["fix"], TIED - 2, "caf\u{e9}\n");
    make("merge", ["accent", "side"], TIED - 1, "merge, fix\n");
    make("bare", ["merge"], TIED, "", "");
    make("left", ["merge"], TIED, "!tied one\n");
    make("right", ["bare"], TIED, "!tied two\n");
    for (const [ref, name] of Object.entries({ "heads/main": "merge", "heads/left": "left", "x/right": "right" })) {
      cases.git(dir, "update-ref", `refs/${ref}`, ids[name]!);
    }
    cases.git(dir, "tag", "-a", "-m", "fix", "v1", ids.fix!);
    cases.git(dir, "update-ref", "refs/tags/tree", tree);
    return { dir, ids };
  }

  const TEXTS = [
    "fix",
    "^fix",
    "fix$",
    "a.b",
    "a[.]b",
    "(x)",
    "[(]x",
    "word[0-9]+",
    "^body",
    "first|Add",
    "tied",
    "none",
  ];
  const REFUSED = ["(", "[", "*", "a{2,1}", "!", "!x"];
  const TURNED = ["!!tied", "!-tied", "!-e", "!-", "!-.", "fix^{tree}", "fix~1"];
  const C = { LC_ALL: "C" };

  describe("in one repository", () => {
    let dir: string;
    let ids: Readonly<Record<string, string>>;

    beforeAll(() => {
      ({ dir, ids } = spoken());
    });

    it("finds a text with no special character as bytes, whatever git reads it by", async () => {
      const texts = [
        "fix",
        "x a",
        "word9",
        "merge, fix",
        "body word9\n",
        "\n\nbody",
        "!!tied",
        "!-tied",
        "!-",
        "Fix",
        "none",
      ];
      const env = { ...cases.env, ...C };
      const revisions = texts.flatMap((text) => [`:/${text}`, `refs/x/right^{/${text}}`]);
      const found = await expectRevisions(dir, [...revisions, ":/!x", "main^{/}"], env);
      expect(found[0]).toBe(ids.merge);
      const bare = { ...cases.env, LC_ALL: undefined, LC_CTYPE: undefined, LANG: undefined };
      const asked = [":/merge, fix", "main~1^{/body}"];
      if (process.platform === "darwin") {
        // git with GNU gettext takes the user's own locale there, unknown here
        expect(cases.repository(dir, bare).resolveSync(asked)).toEqual([ids.merge, undefined]);
      } else {
        await expectRevisions(dir, asked, bare);
      }
    });

    it.runIf(isSystems)("finds the youngest one a commit leads to, and goes on from it", async () => {
      const revisions = [...TEXTS, ...REFUSED, "!!tied", "!-tied", "!-"].map((text) => `refs/x/right^{/${text}}`);
      const steps = ["v1^{/first}", "main^{/Add}:a", "main^{/fix}^{tree}", "tree^{/fix}"];
      const env = { ...cases.env, ...C };
      await expectRevisions(dir, [...revisions, ...steps, "none^{/fix}", "main:a^{/fix}"], env);
      expect(await expectRevisions(dir, ["main^{/fix}~1", "main~1^{/fix}"], env)).toEqual([ids.accent, ids.fix]);
      expect(cases.repository(dir, env).logSync({ from: ":/^fix" })).toEqual([ids.fix, ids.root]);
    });

    it.runIf(isSystems).each([
      [{ LC_ALL: UTF8, LC_CTYPE: "C", LANG: "C" }, UTF8],
      [{ LC_ALL: "", LC_CTYPE: UTF8, LANG: "C" }, UTF8],
      [{ LC_ALL: undefined, LC_CTYPE: "", LANG: "en_US.ISO8859-1" }, "en_US.ISO8859-1"],
      [{ LC_ALL: "C", LC_CTYPE: UTF8, LANG: UTF8 }, "C"],
    ])("reads letters by the locale of %j", async (set, locale) => {
      const revisions = [":/^caf.$", ":/^caf.\n$", ":/^caf..\n$", ":/caf[[:alpha:]]", ":/\u{e9}", ":/[\u{e9}]"];
      // The helper has git's own LC_ALL be C: an alias of the shell sets another
      const alias = `alias.spoken=!LC_ALL=${locale} git rev-parse --verify -q`;
      const told = await Promise.all(revisions.map((name) => cases.ask(dir, ["-c", alias, "spoken", name])));
      const asked = told.map((id) => id?.toString().trim() || null);
      expect(asked).toContain(null);
      expect(new Set(asked).size).toBeGreaterThan(1);
      expect(cases.repository(dir, { ...cases.env, ...set }).resolveSync(revisions)).toEqual(asked);
    });

    it.runIf(isMac)("has no answer for letters past ASCII where no locale there is is named", () => {
      for (const LANG of [undefined, "no_SUCH"]) {
        const repository = cases.repository(dir, { ...cases.env, LC_ALL: undefined, LC_CTYPE: undefined, LANG });
        const revisions = [":/merge", ":/first", ":/\u{e9}", "main~2^{/first}"];
        expect(repository.resolveSync(revisions)).toEqual([ids.merge, undefined, undefined, ids.root]);
      }
    });

    it.runIf(isGlibc)(
      "reads letters as C does where no locale there is is named, as setlocale then has it",
      async () => {
        const revisions = [":/^caf..\n$", ":/^caf.\n$", ":/\u{e9}"];
        const inC = await expectRevisions(dir, revisions, { ...cases.env, ...C });
        for (const LANG of [undefined, "no_SUCH"]) {
          const env = { ...cases.env, LC_ALL: undefined, LC_CTYPE: undefined, LANG };
          expect(cases.repository(dir, env).resolveSync(revisions)).toEqual(inC);
        }
      },
    );

    it.runIf(isSystems)("has no answer for a text that may take much memory, time or stack to read", async () => {
      // As heavy as what is read, each up to 12 MiB and 7 ms on macOS
      const read = [
        ":/((x{2}){2})",
        `:/${"(".repeat(101)}${")".repeat(101)}`,
        `:/${"(".repeat(100)}fix${")".repeat(100)}`,
        `:/${"x*".repeat(150)}`,
        `:/${"x?".repeat(150)}fix`,
      ];
      expect(await expectRevisions(dir, read, { ...cases.env, ...C })).not.toContain(undefined);
      const heavy = [`:/${"x*".repeat(300)}`, `:/(${"a|".repeat(400)}b)`, `:/${"x".repeat(1025)}*`, `:/(x{0,40}){30}`];
      expect(cases.repository(dir).resolveSync(heavy)).toEqual(heavy.map(() => undefined));
    });

    it.runIf(isSystems)("gives back what it read each text into", async () => {
      const repository = cases.repository(dir, { ...cases.env, ...C });
      const text = `:/${"x?".repeat(150)}zzz`; // about 11 MiB read each time
      const asked = Array.from({ length: 50 }, () => text);
      repository.resolveSync([text]);
      const before = process.memoryUsage().rss;
      expect(repository.resolveSync(asked)).toEqual(asked.map(() => null));
      expect(await Promise.all(asked.map(async (one) => (await repository.resolve([one]))?.[0]))).toEqual(
        asked.map(() => null),
      );
      expect(process.memoryUsage().rss - before).toBeLessThan(200 * 2 ** 20);
    });
  });

  it.runIf(isSystems)("finds the youngest commit of HEAD and every ref whose message the expression fits", async () => {
    let made = spoken();
    const { ids } = made;
    const env = { ...cases.env, ...C };
    const found = await expectRevisions(
      made.dir,
      [...TEXTS, ...REFUSED, ...TURNED].map((text) => `:/${text}`),
      env,
    );
    const of = (text: string) => found[[...TEXTS, ...REFUSED, ...TURNED].indexOf(text)];
    expect([of("fix"), of("^fix"), of("[(]x"), of("none"), of("(")]).toEqual([
      ids.merge,
      ids.fix,
      ids.side,
      null,
      null,
    ]);
    made = cases.next(made, ({ dir }) => cases.git(dir, "update-ref", "--no-deref", "HEAD", ids.left!));
    await expectRevisions(made.dir, [":/tied", ":/!-fix"], env);
    made = cases.next(made, ({ dir }) => cases.git(dir, "symbolic-ref", "HEAD", "refs/heads/unborn"));
    await expectRevisions(made.dir, [":/tied", ":/fix", "HEAD^{/fix}"], env);
    made = cases.next(made, ({ dir }) => {
      cases.git(dir, "commit-graph", "write", "--reachable");
      cases.git(dir, "pack-refs", "--all");
    });
    await expectRevisions(made.dir, [":/tied", ":/fix", ":/first"], env);
  });

  it.runIf(SJIS !== undefined)(
    "reads a text by the letters of a locale of two bytes, and weighs it by them",
    async () => {
      const { dir, id } = cases.kept(() => {
        const dir = cases.repo({ a: "a\n" });
        cases.git(dir, "commit", "-q", "--allow-empty", "-m", "\u{3041}[x"); // E3 81 81 5B: the last two one letter in SJIS
        const id = cases.git(dir, "rev-parse", "HEAD");
        return { dir, id };
      });
      const env = { ...cases.env, LC_ALL: SJIS };
      const revisions = [":/^\u{3041}[x", ":/\u{3041}[", ":/\u{3041}[x*\n$", ":/\u{3041}[]"];
      // The helper has git's own LC_ALL be C: an alias of the shell sets another
      const alias = `alias.spoken=!LC_ALL=${SJIS} git rev-parse --verify -q`;
      const told = await Promise.all(revisions.map((name) => cases.ask(dir, ["-c", alias, "spoken", name])));
      expect(told.map((said) => said?.toString().trim() || null)).toEqual([id, id, id, null]);
      expect(cases.repository(dir, env).resolveSync(revisions)).toEqual([id, id, id, null]);
      expect(cases.repository(dir, env).resolveSync([`:/\u{3041}[${"x*".repeat(300)}]`])).toEqual([undefined]);
    },
  );

  it("has none for a text holding a NUL, which no message holds", () => {
    const dir = cases.kept(() => spoken().dir);
    const revisions = [":/^fix\0zz", "main^{/^fix\0zz}", ":/fix\0zz", "main^{/fix\0zz}"];
    expect(cases.repository(dir).resolveSync(revisions)).toEqual([null, null, null, null]);
  });

  /** Makes `dir` a partial clone, where git may fetch what is missing. */
  function promised(dir: string): void {
    const blob = cases.gitIn(dir, "promised\n", "hash-object", "-w", "--stdin").trim();
    const packs = join(dir, ".git", "objects", "pack");
    const pack = cases.gitIn(dir, `${blob}\n`, "pack-objects", join(packs, "pack")).trim();
    writeFileSync(join(packs, `pack-${pack}.promisor`), "");
    cases.git(dir, "config", "core.repositoryFormatVersion", "1");
    cases.git(dir, "config", "extensions.partialClone", "origin");
    cases.git(dir, "config", "remote.origin.promisor", "true");
    cases.git(dir, "config", "remote.origin.url", join(dir, "nowhere"));
  }

  it.runIf(isSystems)(
    "throws GitRepositoryDamagedError at a ref that leads to no object, where git passes over it once it said so",
    async () => {
      const missing = "1".repeat(40);
      const { dir, ids } = cases.next(spoken(), ({ dir }) => {
        const write = (type: string, text: string) =>
          cases.gitIn(dir, text, "hash-object", "-t", type, "-w", "--literally", "--stdin").trim();
        const tag = (type: string, object: string) =>
          write("tag", `object ${object}\ntype ${type}\ntag t\ntagger a <a@x> 1 +0000\n\nt\n`);
        const refs = { commit: tag("commit", missing), tag: tag("tag", missing), tree: tag("tree", missing) };
        for (const [name, id] of Object.entries(refs)) {
          cases.git(dir, "update-ref", `refs/tags/broken-${name}`, id);
        }
      });
      expect((await cases.ask(dir, ["rev-parse", ":/fix"]))?.toString().trim()).toBe(ids.merge);
      const damaged = expect.objectContaining({ code: "EDAMAGED", object: missing });
      expect(() => cases.repository(dir).resolveSync([":/fix"])).toThrow(damaged);
      const partial = cases.next(dir, promised); // where git may fetch what is missing, only it can tell
      expect(cases.repository(partial).resolveSync([":/fix"])).toEqual([undefined]);
    },
  );

  it.runIf(isSystems)("passes over a ref to a gone commit, as git does", async () => {
    const { dir, ids } = cases.next(spoken(), ({ dir }) => {
      const gone = cases
        .gitIn(
          dir,
          `tree ${cases.git(dir, "rev-parse", "HEAD^{tree}")}\nauthor a <a@x> 1 +0000\ncommitter a <a@x> ${TIED + 9} +0000\n\nfix gone\n`,
          "hash-object",
          "-t",
          "commit",
          "-w",
          "--stdin",
        )
        .trim();
      cases.git(dir, "update-ref", "refs/tags/gone", gone);
      rmSync(join(dir, ".git", "objects", gone.slice(0, 2), gone.slice(2)));
    });
    expect((await cases.ask(dir, ["rev-parse", ":/fix"]))?.toString().trim()).toBe(ids.merge);
    expect(cases.repository(dir).resolveSync([":/fix"])).toEqual([ids.merge]);
  });

  it.runIf(isSystems)(
    "throws GitRepositoryDamagedError at a tag that says commit of a blob, where git passes over it",
    async () => {
      const { dir, ids, blob } = cases.nextOf(spoken(), ({ dir, ids }) => {
        const write = (type: string, text: string) =>
          cases.gitIn(dir, text, "hash-object", "-t", type, "-w", "--literally", "--stdin").trim();
        const blob = write("blob", "b\n");
        const tag = write("tag", `object ${blob}\ntype commit\ntag t\ntagger a <a@x> 1 +0000\n\nt\n`);
        cases.git(dir, "update-ref", "refs/tags/blob", tag);
        return { dir, ids, blob };
      });
      expect((await cases.ask(dir, ["rev-parse", ":/fix"]))?.toString().trim()).toBe(ids.merge);
      const damaged = expect.objectContaining({ code: "EDAMAGED", object: blob });
      expect(() => cases.repository(dir).resolveSync([":/fix"])).toThrow(damaged);
    },
  );

  it.runIf(isSystems).each([
    ["one file", [], "commit-graph"],
    ["a chain", ["--split"], "commit-graphs/commit-graph-chain"],
  ])(
    "leaves to git a commit whose object is not there where a partial clone may fetch it, the commit-graph, %s, gone",
    (_, split, file) => {
      const dir = cases.kept(() => {
        const { dir, ids } = spoken();
        cases.git(dir, "commit-graph", "write", "--reachable", ...split);
        for (const name of ["right", "side"]) {
          rmSync(join(dir, ".git", "objects", ids[name]!.slice(0, 2), ids[name]!.slice(2)));
        }
        rmSync(join(dir, ".git", "objects", "info", file));
        promised(dir); // where git may fetch what is missing, only it can tell
        return dir;
      });
      expect(cases.repository(dir).resolveSync([":/first"])).toEqual([undefined]);
    },
  );

  it.runIf(isSystems).each([
    ["one file", []],
    ["a chain", ["--split"]],
  ])("reads the commit-graph, %s, written after a kept repository's calls", async (_, split) => {
    const { dir, ids } = cases.copied(spoken());
    const kept = cases.repository(dir);
    for (let i = 0; i < 2; ++i) {
      expect(kept.resolveSync([":/first"])).toEqual([ids.root]); // asked again: it keeps what it found, no graph
    }
    cases.git(dir, "commit-graph", "write", "--reachable", ...split);
    const revisions = [":/Add", ":/first", ":/merge"];
    // git's answers, the graph and the objects both there
    await cases.keepAnswers(() => expectRevisions(dir, revisions));
    expect(kept.resolveSync(revisions)).toEqual(cases.repository(dir).resolveSync(revisions));
    for (const name of ["right", "side"]) {
      rmSync(join(dir, ".git", "objects", ids[name]!.slice(0, 2), ids[name]!.slice(2)));
    }
    // a repository with gone objects is damaged: the kept one tells it as a new one
    expect(() => kept.resolveSync(revisions)).toThrow(GitRepositoryDamagedError);
    expect(() => cases.repository(dir).resolveSync(revisions)).toThrow(GitRepositoryDamagedError);
  });

  it.skipIf(isSystems)("has no answer for a special character where git brings its own engine", () => {
    const dir = cases.kept(() => spoken().dir);
    const repository = cases.repository(dir);
    expect(repository.resolveSync([":/^fix", "main^{/fi.}", "main^{/}", ":/!x"])).toEqual([
      undefined,
      undefined,
      cases.git(dir, "rev-parse", "main"),
      null,
    ]);
    expect(repository.readSync([":/^fix"])).toEqual([undefined]);
  });
});
