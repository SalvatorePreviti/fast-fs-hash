import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { GitRepository, GitRepositoryDamagedError, type GitTreeOptions } from "fast-fs-hash";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { FORMATS, shape } from "./_git-history-repo";
import { keeper, madeIn } from "./_kept";
import { KeptGit } from "./_kept-git";
import { tmpRoot } from "./_tmp-root";

const { kept, shared, copied, keepAnswers, answers } = keeper(import.meta.filename);
const git = new KeptGit(tmpRoot("git-history"), answers);

afterAll(() => {
  rmSync(git.root, { recursive: true, force: true });
});

/** What git makes of one revision: its id, null for none. */
function parsed(dir: string, revision: string): string | null {
  const told = git.ask(dir, ["rev-parse", "--verify", "-q", "--end-of-options", revision])?.trim() ?? "";
  return /^[0-9a-f]{40,64}$/.test(told) ? told : null;
}

interface Names {
  readonly dir: string;
  readonly first: string;
  readonly head: string;
}

/** A repository of two commits, a merge, tags of each kind, a submodule and names that could be ids. */
const asMade = (formats: readonly string[] = FORMATS[0]![1]): Names =>
  shared(`names ${formats.join(" ")}`, () => make(formats));

/** A copy of {@link asMade}, for a row that changes it; one of its own in a fixture being built. */
const names = (formats: readonly string[]): Names =>
  madeIn(git.root) === git.root ? copied(asMade(formats)) : make(formats);

function make(formats: readonly string[]): Names {
  const dir = git.init(formats);
  mkdirSync(join(dir, "a/b"), { recursive: true });
  for (const [name, content] of Object.entries({ "a/b/f": "1", "a/g": "2", "a.x": "3", top: "3", "a-b": "" })) {
    writeFileSync(join(dir, name), content);
  }
  git.run(dir, ["add", "."]);
  git.run(dir, ["commit", "-qm", "one"]);
  const first = git.line(dir, "rev-parse", "HEAD");
  git.run(dir, ["update-index", "--add", "--cacheinfo", `160000,${first},sub`]);
  const empty = git.write(dir, "blob", "");
  for (const name of ["r@{1}", "x{y}", "c:d", "w^0"]) {
    git.run(dir, ["update-index", "--add", "--cacheinfo", "100644", empty, name]);
  }
  git.run(dir, ["commit", "-qm", "two"]);
  git.run(dir, ["branch", "side", first]);
  git.run(dir, ["update-ref", "refs/remotes/origin/main", first]);
  git.run(dir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  git.run(dir, ["symbolic-ref", "refs/heads/gone", "refs/heads/none"]);
  const tree = git.line(dir, "rev-parse", "HEAD^{tree}");
  git.run(dir, ["update-ref", "HEAD", git.line(dir, "commit-tree", tree, "-p", "HEAD", "-p", "side", "-m", "three")]);
  const head = git.line(dir, "rev-parse", "HEAD");
  for (const [name, object] of [
    ["v1", "HEAD"],
    ["v1-again", "v1"],
    ["of-tree", "HEAD^{tree}"],
    ["of-blob", "HEAD:top"],
  ]) {
    git.run(dir, ["tag", "-a", "-m", "t", name!, object!]);
  }
  git.run(dir, ["tag", "light", "HEAD:a"]);
  for (const name of [first, first.slice(0, 7), "both", "of/both", "a@b"]) {
    git.run(dir, ["update-ref", `refs/heads/${name}`, head]);
  }
  git.run(dir, ["update-ref", "refs/tags/both", first]);
  return { dir, first, head };
}

describe.each(FORMATS)("GitRepository.resolve, in %s", (_, formats) => {
  const told = (first: string): string[] => [
    ...`
      HEAD @ main heads/main refs/heads/main origin origin/main both of/both gone none refs/heads -x a..b
      a@b a@b^0 main@ @@ @main @^{commit}
      HEAD^ HEAD^1 HEAD^2 HEAD^3 HEAD^0 HEAD^00 HEAD^^ HEAD^^^ HEAD^2^ @^ @~ HEAD~ HEAD~0 HEAD~1 HEAD~01 HEAD~2 HEAD~3
      HEAD~1~1 HEAD~1^1 HEAD^~ HEAD~99999999999999999999 HEAD^@ HEAD^! HEAD^- main..side main...side none^ ^ ~ ^{}
      HEAD^{} HEAD^{commit} HEAD^{tree} HEAD^{blob} HEAD^{tag} HEAD^{object} HEAD^{}^{} HEAD^{foo} HEAD^{
      HEAD^{tree}^{} HEAD^{tree}^{commit} HEAD^{tree}^0 HEAD^{commit}~1
      v1 v1^{} v1^{tag} v1^{object} v1^{commit} v1^{tree} v1^{blob} v1^0 v1~1 v1^2 v1^3
      v1-again v1-again^{} v1-again^{tag} v1-again^{commit} v1-again~1 v1-again:top
      of-tree^{} of-tree^{tree} of-tree^{commit} of-tree^0 of-tree:a of-tree~1
      of-blob^{} of-blob^{blob} of-blob^{tree} of-blob: light light:b light^{tree} light^0
      HEAD: HEAD:a HEAD:a/ HEAD:a/b/f HEAD:a/b/f/ HEAD:a//g HEAD:/a HEAD:a/.. HEAD:none none:a HEAD:. HEAD:a:b HEAD:a/b^
      HEAD:sub HEAD:sub/ HEAD:sub/x HEAD:top HEAD:top/ HEAD:a/none HEAD^{tree}:a HEAD^0:a HEAD~2:sub HEAD~2:top
      HEAD:r@{1} HEAD:x{y} HEAD:c:d HEAD:w^0 HEAD:w v1^0:r@{1} v1^{}:c:d
      ${first} ${first.toUpperCase()} ${first}^0 ${first}^ ${first}:top ${first.slice(0, 12)}^{tree}
      ${first.slice(0, 8)} ${first.slice(0, 8).toUpperCase()} ${first.slice(0, 7)} ${first.slice(0, 4)}
      ${first.slice(0, 3)} ${first.slice(0, -1)} ffffffff
    `
      .trim()
      .split(/\s+/),
    "",
    "main ",
    " main",
    "main\t",
    "HEAD^{ tree}",
    ...["", "^0", "^{}", "^{object}", ":a"].map((rest) => "f".repeat(first.length) + rest),
  ];

  it("gives the id git rev-parse does, loose and packed", () => {
    const { dir, first, head } = names(formats);
    const revisions = told(first);
    // One process for them all; it looks for a full id's object, which rev-parse does not.
    const missing = "f".repeat(first.length);
    const input = `${revisions.join("\n")}\n`;
    const printed = git.run(asMade(formats).dir, ["cat-file", "--batch-check=%(objectname)"], input).toString();
    const ids = printed.split("\n").map((line) => (/^[0-9a-f]+$/.test(line) ? line : null));
    const expected = revisions.map((revision, i) => (revision === missing ? missing : ids[i]));
    expect(expected.filter((id) => id === null).length).toBeGreaterThan(40);
    const answers = () => {
      const ids = git.open(dir).resolveSync(revisions)!;
      return revisions.map((revision, i) => `${revision} = ${ids[i]}`);
    };
    const wanted = revisions.map((revision, i) => `${revision} = ${expected[i]}`);
    expect(answers()).toEqual(wanted);
    git.run(dir, ["repack", "-adfq"]);
    git.run(dir, ["pack-refs", "--all"]);
    expect(answers()).toEqual(wanted);
    git.run(dir, ["commit-graph", "write", "--reachable"]);
    expect(answers()).toEqual(wanted);
    expect(git.open(dir).resolveSync([first, first.slice(0, 7)])).toEqual([first, head]);
  });

  it("gives nothing for a branch with no commit yet, and no answer outside a repository", async () => {
    const dir = kept(() => git.init(formats));
    expect(git.open(dir).resolveSync(["HEAD", "main", "HEAD^"])).toEqual([null, null, null]);
    expect(git.open(dir).resolveSync([])).toEqual([]);
    expect(git.open(git.root).resolveSync(["HEAD"])).toBeNull();
    const full = asMade(formats).dir;
    const revisions = ["HEAD", "none", ":/one"];
    expect(await git.open(full).resolve(revisions)).toEqual(git.open(full).resolveSync(revisions));
  });

  it("takes of the objects a short id starts the one that fits what follows it, as git does", () => {
    const dir = kept(() => {
      const dir = git.init(formats);
      const { parents, times } = shape(1, 500, false);
      git.import(dir, parents, times);
      const blobs = Array.from({ length: 2000 }, (_, i) => `blob\ndata <<.\n${i}\n.\n\n`);
      git.run(dir, ["fast-import", "--quiet"], blobs.join(""));
      return dir;
    });
    const groups = new Map<string, string[]>();
    for (const line of git.lines(dir, "cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)")) {
      const digits = line.slice(0, 4);
      groups.set(digits, [...(groups.get(digits) ?? []), line.slice(line.indexOf(" ") + 1)]);
    }
    const shared = [...groups].filter(([, types]) => types.length > 1).map(([digits]) => digits);
    const kinds = new Set(shared.map((digits) => [...new Set(groups.get(digits))].sort().join()));
    expect([...kinds]).toEqual(expect.arrayContaining(["blob", "blob,commit", "blob,tree"]));
    const revisions = shared
      .slice(0, 40)
      .flatMap((digits) => ["", "^0", "^{commit}", "^{tree}", ":", ":f1", "^{blob}"].map((rest) => digits + rest));
    const told = git.run(dir, ["cat-file", "--batch-check=%(objectname)"], revisions.join("\n")).toString().trim();
    const expected = told.split("\n").map((line) => (line.includes(" ") ? null : line));
    expect(expected.filter((id) => id !== null).length).toBeGreaterThan(10);
    expect(git.open(dir).resolveSync(revisions)).toEqual(expected);
    const commit = shared.find((digits) => expected[revisions.indexOf(`${digits}^0`)])!;
    expect(git.open(dir).logSync({ from: commit })).toEqual(git.lines(dir, "log", "--format=%H", commit));
    const counts = git.line(dir, "rev-list", "--left-right", "--count", `${commit}...b499`).split("\t").map(Number);
    expect(git.open(dir).aheadBehindSync(commit, "b499")).toEqual({ ahead: counts[0], behind: counts[1] });
    // these take no such id, whatever it could only mean
    expect(git.ask(dir, ["merge-base", "--all", commit, "b499"])).toBeNull();
    expect(git.open(dir).mergeBasesSync(commit, "b499")).toBeNull();
    expect(git.ask(dir, ["merge-base", "--is-ancestor", commit, "b499"])).toBeNull();
    expect(git.open(dir).isAncestorSync(commit, "b499")).toBeNull();
    expect(git.ask(dir, ["for-each-ref", `--merged=${commit}`])).toBeNull();
    expect(git.open(dir).mergedIntoSync(commit)).toBeNull();
  });

  it("reads a linked work tree and a bare repository, found from a folder in it too", () => {
    const { dir, first, head, linked, bare } = kept(() => {
      const made = names(formats);
      const linked = `${made.dir}-linked`;
      git.run(made.dir, ["worktree", "add", "-q", "--detach", linked, made.first]);
      const bare = git.init([...formats, "--bare"]);
      git.run(made.dir, ["push", "-q", bare, "main"]);
      return { ...made, linked, bare };
    });
    const entry = parsed(dir, `${first}:a/g`);
    expect(git.open(join(linked, "a")).resolveSync(["HEAD", "main", "HEAD:a/g"])).toEqual([first, head, entry]);
    for (const root of [bare, join(bare, "objects")]) {
      expect(git.open(root).resolveSync(["HEAD", "main~2:a/g"]), root).toEqual([head, entry]);
    }
  });

  it("takes a tag and its commit that share a short id for two", () => {
    const { dir, commit, tag } = kept(() => {
      const dir = git.init(formats);
      const commit = git.import(dir, [[]], [5]).ids[0]!;
      const digits = commit.slice(0, 4);
      const tagOf = (i: number) => `object ${commit}\ntype commit\ntag t\ntagger t <t@t> ${i} +0000\n\nt\n`;
      const idOf = (text: string) =>
        createHash(commit.length === 40 ? "sha1" : "sha256")
          .update(`tag ${text.length}\0${text}`)
          .digest("hex");
      let seconds = 0;
      while (!idOf(tagOf(seconds)).startsWith(digits)) {
        ++seconds;
      }
      return { dir, commit, tag: git.write(dir, "tag", tagOf(seconds)) };
    });
    const digits = commit.slice(0, 4);
    expect(tag.slice(0, 4)).toBe(digits);
    const forms = ["", "^0", "^{commit}", "^{tag}", "^{tree}", ":f0"];
    const revisions = forms.map((form) => digits + form);
    expect(
      git
        .open(dir)
        .resolveSync(revisions)!
        .map((id) => id ?? null),
    ).toEqual(revisions.map((revision) => parsed(dir, revision)));
  });

  it("finds an object in an alternate, and in a pack a repack replaces", () => {
    const { dir, first, borrower } = copied(
      kept(() => {
        const made = names(formats);
        const borrower = git.init(formats);
        writeFileSync(join(borrower, ".git/objects/info/alternates"), `${join(made.dir, ".git/objects")}\n`);
        return { ...made, borrower };
      }),
    );
    const revisions = [`${first}^0`, first.slice(0, 10), `${first}:a/b/f`];
    const expected = [first, first, parsed(asMade(formats).dir, `${first}:a/b/f`)];
    expect(git.open(borrower).resolveSync(revisions)).toEqual(expected);
    git.run(dir, ["repack", "-adq"]);
    expect(git.open(borrower).resolveSync(revisions)).toEqual(expected);
  });

  it("does not tell a missing object from one a partial clone has still to fetch", () => {
    const { dir, head } = names(formats);
    const missing = "e".repeat(head.length);
    expect(git.open(dir).resolveSync([`${missing}^0`, "eeeeeeee"])).toEqual([null, null]);
    expect(git.open(dir).readSync([missing])).toEqual([null]);
    git.run(dir, ["repack", "-adq"]);
    const pack = join(dir, ".git/objects/pack");
    writeFileSync(
      join(
        pack,
        readdirSync(pack)
          .find((name) => name.endsWith(".pack"))!
          .replace(".pack", ".promisor"),
      ),
      "",
    );
    expect(git.open(dir).resolveSync([`${missing}^0`, "eeeeeeee"])).toEqual([undefined, undefined]);
    expect(git.open(dir).readSync([missing])).toEqual([undefined]);
  });
});

describe.each(FORMATS)("GitRepository.read, in %s", (_, formats) => {
  it("gives each object as git cat-file --batch does", async () => {
    const bytes = Buffer.from([0, 10, 255, 13, 10, 0]);
    const { dir, first, binary, large } = kept(() => {
      const made = names(formats);
      const binary = git.write(made.dir, "blob", bytes);
      return { ...made, binary, large: git.write(made.dir, "blob", Buffer.alloc(3 << 20, "line\n")) };
    });
    const revisions = ["HEAD", "v1", "HEAD^{tree}", "HEAD:top", "HEAD:a-b", binary, large, "none", first, "HEAD:none"];
    const read = git.open(dir).readSync(revisions)!;
    for (const [i, revision] of revisions.entries()) {
      const told = git.run(dir, ["cat-file", "--batch"], `${revision}\n`);
      const got = read[i];
      const shown = got
        ? Buffer.concat([Buffer.from(`${got.id} ${got.type} ${got.data.length}\n`), got.data, Buffer.from("\n")])
        : Buffer.from(`${revision} missing\n`);
      expect(shown.equals(told), revision).toBe(true);
    }
    expect(read[5]!.data).toEqual(bytes);
    expect(await git.open(dir).read(revisions)).toEqual(read);
    const empty = git.run(dir, ["hash-object", "-t", "tree", "--stdin"], "").toString().trim();
    expect(git.open(dir).readSync([empty])).toEqual([{ id: empty, type: "tree", data: Buffer.alloc(0) }]);
  });

  it("throws GitRepositoryDamagedError for an object that does not read, and answers null for one that is missing", async () => {
    const dir = names(formats).dir;
    const id = git.line(asMade(formats).dir, "rev-parse", "HEAD:top");
    const path = join(dir, ".git/objects", id.slice(0, 2), id.slice(2));
    rmSync(path, { force: true });
    writeFileSync(path, "no object");
    const damaged = expect.objectContaining({
      code: "EDAMAGED",
      path,
      object: id,
    });
    expect(() => git.open(dir).readSync([id])).toThrow(damaged);
    expect(() => git.open(dir).readSync(["HEAD:top"])).toThrow(damaged);
    await expect(git.open(dir).read([id, "HEAD"])).rejects.toBeInstanceOf(GitRepositoryDamagedError);
    expect(git.open(dir).readSync(["HEAD"])).toEqual([expect.anything()]);
    rmSync(path, { force: true });
    expect(git.open(dir).readSync([id])).toEqual([null]);
  });
});

describe("GitRepository.tree", () => {
  const shown = (bytes: Buffer | null) => bytes?.toString("latin1").split("\0").slice(0, -1);

  function same(dir: string, revision: string, options: GitTreeOptions): string[] {
    const { recursive, trees, folders } = options;
    const args = ["ls-tree", "--full-tree", "-z", ...(recursive ? ["-r"] : []), ...(trees ? ["-t"] : []), revision];
    const expected = shown(git.run(dir, [...args, ...(folders ? ["--", ...folders] : [])]))!;
    expect(shown(git.open(dir).treeSync(revision, options)), JSON.stringify(options)).toEqual(expected);
    return expected;
  }

  it.each(FORMATS)("gives git ls-tree's records, of the names asked alone too, in %s", (_, formats) => {
    const dir = asMade(formats).dir;
    const asked =
      `a|a/|a/b|a/b/|a a/b|a a/b/|a/b a/b/f|a/ a|a/g|top|top/|top top|sub|sub/|sub/x|a/b/f|a/b/f/|a/b/f/x|none`
        .concat("|a/none|a.x a|a-|*|a/b top none")
        .split("|")
        .map((names) => names.split(" "));
    for (const [recursive, trees] of [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ]) {
      for (const revision of ["HEAD", "v1-again", "of-tree", "HEAD:a", "HEAD~2"]) {
        expect(same(dir, revision, { recursive, trees })).not.toEqual([]);
      }
      for (const folders of asked) {
        same(dir, "HEAD", { recursive, trees, folders });
      }
      expect(git.open(dir).treeSync("HEAD", { recursive, trees, folders: [] })).toEqual(Buffer.alloc(0));
    }
  });

  it("gives each folder before what is in it, not the tree asked, with trees", async () => {
    const dir = asMade().dir;
    const told = shown(await git.open(dir).tree("HEAD~1", { recursive: true, trees: true, folders: ["a", "sub"] }))!;
    expect(told.map((record) => record.replace(/ [0-9a-f]+\t/, " "))).toEqual([
      "040000 tree a",
      "040000 tree a/b",
      "100644 blob a/b/f",
      "100644 blob a/g",
      "160000 commit sub",
    ]);
    expect(told[1]).toContain(git.line(dir, "rev-parse", "HEAD:a/b"));
  });

  it.each(FORMATS)("gives modes as git prints them, and a tree as deep as it reads one, in %s", async (_, formats) => {
    const path = `${"d/".repeat(2049)}f`;
    const modes = ["100600", "100644", "100664", "100755", "100775", "120000", "120777", "160000"];
    const { dir, blob, odd } = kept(() => {
      const dir = git.init(formats);
      const blob = git.write(dir, "blob", "x");
      const entry = (mode: string, name: string, id: string) =>
        Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]);
      const odd = git.write(dir, "tree", Buffer.concat(modes.map((mode, i) => entry(mode, `f${i}`, blob))));
      const commit = "commit refs/heads/deep\ncommitter t <t@t> 1 +0000\ndata 1\nd\n";
      git.run(dir, ["fast-import", "--quiet"], `${commit}M 100644 inline ${path}\ndata 1\nx\n`);
      return { dir, blob, odd };
    });
    expect(same(dir, odd, { recursive: true })).toHaveLength(modes.length);
    expect(same(dir, "deep:d", { recursive: true })).toEqual([`100644 blob ${blob}\t${path.slice(2)}`]);
    expect(await git.open(dir).tree("deep:d", { recursive: true })).not.toBeNull();
    expect(same(dir, "deep:d", { folders: [path.slice(2)] })).toHaveLength(1);
    for (const options of [{ recursive: true }, { folders: [path] }]) {
      expect(() => same(dir, "deep", options)).toThrow("exit 1:");
      expect(git.open(dir).treeSync("deep", options)).toBeNull();
    }
  });

  it.each(FORMATS)(
    "lists a tree named under many names once per name, and as deep as git reads it, in %s",
    async (_, formats) => {
      const { dir, tree } = copied(
        kept(() => {
          const dir = git.init(formats);
          let tree = git.write(
            dir,
            "tree",
            Buffer.concat([Buffer.from("100644 f\0"), Buffer.from(git.write(dir, "blob", "x"), "hex")]),
          );
          for (let level = 0; level < 6; ++level) {
            const entry = (name: string) => Buffer.concat([Buffer.from(`40000 ${name}\0`), Buffer.from(tree, "hex")]);
            tree = git.write(dir, "tree", Buffer.concat([entry("a"), entry("b")]));
          }
          return { dir, tree };
        }),
      );
      await keepAnswers(async () => {
        expect(same(dir, tree, { recursive: true })).toHaveLength(64);
        expect(same(dir, tree, { folders: ["a/b/a", "b/b/a/", "b/a/b/a/b/a/f"] })).toHaveLength(4);
      });
      appendFileSync(join(dir, ".git/config"), "[core]\n\tmaxTreeDepth = 5\n");
      await keepAnswers(async () => {
        expect(() => same(dir, tree, { recursive: true })).toThrow("exit 1:");
        expect(git.open(dir).treeSync(tree, { recursive: true })).toBeNull();
        expect(same(dir, tree, { folders: ["b/b/b/b/b/b"] })).toHaveLength(1);
      });
    },
  );

  it("gives null for a tree that holds itself", () => {
    const { dir, id } = kept(() => {
      const dir = names(FORMATS[0]![1]).dir;
      const id = git.line(dir, "rev-parse", "HEAD:a");
      const entry = Buffer.concat([Buffer.from("40000 d\0"), Buffer.from(id, "hex")]);
      const path = join(dir, ".git/objects", id.slice(0, 2), id.slice(2));
      rmSync(path, { force: true });
      writeFileSync(path, deflateSync(Buffer.concat([Buffer.from(`tree ${entry.length}\0`), entry])));
      return { dir, id };
    });
    expect(() => same(dir, id, { recursive: true })).toThrow("exit 128:");
    expect(git.open(dir).treeSync(id, { recursive: true })).toBeNull();
  });

  it.each(["true", "false"])("composes the names asked as git does, core.precomposeUnicode %s", (compose) => {
    const nfc = "\u{e9}";
    const nfd = nfc.normalize("NFD");
    const dir = kept(() => {
      const dir = git.init(FORMATS[0]![1]);
      const commit = "commit refs/heads/main\ncommitter t <t@t> 1 +0000\ndata 1\nd\n";
      const files = [`${nfc}/f`, `${nfd}x/g`, `${nfc}x/h`].map((path) => `M 100644 inline ${path}\ndata 1\nx\n`);
      git.run(dir, ["fast-import", "--quiet"], Buffer.from(commit + files.join("")));
      git.run(dir, ["config", "core.precomposeUnicode", compose]);
      return dir;
    });
    for (const recursive of [false, true]) {
      for (const name of [nfc, nfd, `${nfd}/`, `${nfd}/f`, `${nfd}x`, `${nfc}x`]) {
        same(dir, "main", { recursive, folders: [name] });
      }
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "gives null for names asked where git fails on the global config it reads them by, as git ls-tree does",
    () => {
      const dir = asMade().dir;
      const global = join(git.root, "global");
      writeFileSync(global, "[core\n");
      const env = { ...git.env, GIT_CONFIG_GLOBAL: global };
      expect(git.ask(dir, ["ls-tree", "HEAD", "--", "a"], env)).toBeNull();
      expect(new GitRepository({ root: dir, env }).treeSync("HEAD", { folders: ["a"] })).toBeNull();
    },
  );

  it("gives null for no tree and for what is no name from the top", () => {
    const dir = asMade().dir;
    for (const revision of ["of-blob", "HEAD:top", "none", ":/none", "f".repeat(40)]) {
      expect(git.open(dir).treeSync(revision), revision).toBeNull();
    }
    for (const name of ["", "/", "/a", "/a/./b", "..", "a/../../a"]) {
      expect(git.open(dir).treeSync("HEAD", { folders: [name] }), name).toBeNull();
    }
  });
});
