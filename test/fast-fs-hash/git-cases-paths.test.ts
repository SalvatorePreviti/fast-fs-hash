import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases } from "./_git-cases";

const cases = new GitCases("git-cases-paths");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

/** Asked below each way to the top. */
const BELOW = [
  "",
  "/",
  "/.",
  "/a",
  "/a/",
  "/a/f",
  "/a/f/",
  "/a/f/.",
  "/a/../a/b/x.b",
  "/a/b/..",
  "//a//f",
  "/a/x.log",
  "/a/x.log/",
  "/new",
  "/new/",
  "/changed",
  "/deleted",
  "/gone",
  "/gone/x.log",
  "/all/x",
  "/changed/x",
  "/changed/in",
  "/changed/a/b.log",
  "/.git/config",
];

/** A repository `dir` with links beside it: `dir-by` to its top, `dir-in` to its folder `a`. */
function linkedRepo(): string {
  const dir = cases.repo({
    ".gitattributes": "* k=all\n/a/* k=a\na/b/ k=folder\n*.b k=b\n",
    ".gitignore": "*.log\nall/*\nchanged/in\n",
    "a/.gitattributes": "f k=own\n",
    "a/f": "f",
    "a/b/x.b": "b",
    changed: "c",
    deleted: "d",
  });
  cases.puts(dir, { changed: "more", new: "", "a/x.log": "", "all/x": "" });
  rmSync(`${dir}/deleted`);
  symlinkSync(dir, `${dir}-by`, "junction");
  symlinkSync(`${dir}/a`, `${dir}-in`, "junction");
  return dir;
}

/** {@link linkedRepo} for the rows that only read it, with git's empty tree stored; `dir-above` beside it leads to the
 *  folder it is in, `dir-chain` holds 40 folders with a link `on` to the next and one `top` to its top. */
const linked = () =>
  cases.shared("linked", () => {
    const dir = linkedRepo();
    cases.git(dir, "mktree", "--missing");
    symlinkSync(dirname(dir), `${dir}-above`, "junction");
    for (let i = 0; i < (isWindows ? 0 : 40); ++i) {
      mkdirSync(`${dir}-chain/${i}`, { recursive: true });
      symlinkSync(`../${i + 1}`, `${dir}-chain/${i}/on`);
      symlinkSync(dir, `${dir}-chain/${i}/top`);
    }
    return dir;
  });

/** A repository with an untracked link to its top, `a/up`, and one that leads nowhere. */
function linkedInside(): string {
  const dir = linkedRepo();
  symlinkSync("..", `${dir}/a/up`);
  symlinkSync("gone", `${dir}/a/dangling`);
  return dir;
}

describe("names given to GitRepository's lists as folders", () => {
  it("lose their `.`, `..` and empty parts as git takes them off, the top itself being everything", async () => {
    const dir = linked();
    // The top beside other names: ls-tree without -r enters the folders on their way
    const lists = [
      ["./a"],
      ["a//b/"],
      ["a/../a/b", "new"],
      ["a/b/.."],
      ["a/b/x.b/."],
      ["."],
      ["./"],
      ["a/.."],
      ["a/b", "."],
      [`${dir}/a`],
      [`${dir}/`, "new"],
      [`${dir}/a/b`, "."],
    ];
    // one git refuses fails the whole list, the top beside it too
    const refused = [
      [".."],
      ["a/../.."],
      ["../a"],
      [""],
      ["./a", ".."],
      [".", "../a"],
      [".", "/elsewhere"],
      [".", `${dir}x/a`],
    ];
    const from = cases.git(dir, "hash-object", "-t", "tree", "--stdin");
    const repository = cases.repository(dir);
    const given: number[] = [];
    const beside = ["a/b", "."];
    expect([
      repository.trackedSync({ folders: beside }),
      repository.treeSync("HEAD", { recursive: true, folders: beside }),
    ]).toEqual([repository.trackedSync(), repository.treeSync("HEAD", { recursive: true })]);
    expect(repository.treeSync("HEAD", { folders: beside })).not.toEqual(repository.treeSync("HEAD"));
    for (const folders of [...lists, ...refused]) {
      const says = await Promise.all(
        [
          ["ls-files", "-z"],
          ["ls-files", "-z", "--others", "--exclude-standard"],
          ["status", "--porcelain", "-z", "--no-renames"],
          ["diff", "--name-only", "-z", "--no-renames", from],
          ["ls-tree", "--full-tree", "-z", "HEAD"],
          ["ls-tree", "--full-tree", "-z", "-r", "HEAD"],
        ].map((args) => cases.ask(dir, ["--literal-pathspecs", ...args, "--", ...folders])),
      );
      const ours = [
        repository.trackedSync({ folders }),
        repository.untrackedSync({ folders }),
        repository.changesSync({ folders }),
        repository.diffSync({ from, format: "name-only", folders }),
        repository.treeSync("HEAD", { folders }),
        repository.treeSync("HEAD", { recursive: true, folders }),
      ];
      const texts = (answers: readonly (Buffer | null)[]) => answers.map((answer) => answer?.toString() ?? null);
      expect(texts(ours), folders.join()).toEqual(texts(says));
      given.push(says.filter((said) => said !== null).length);
    }
    expect(given).toEqual([...lists.map(() => 6), ...refused.map(() => 0)]);
  });

  it("may be absolute, below the top or through a link to the top, as git takes them; elsewhere they fail", async () => {
    const dir = linked();
    const from = cases.git(dir, "hash-object", "-t", "tree", "--stdin");
    const repository = cases.repository(dir);
    expect(repository.trackedSync({ folders: [`${dir}/a`] })).toEqual(repository.trackedSync({ folders: ["a"] }));
    const lists = [[`${dir}/a`], [dir], [`${dir}/`, "new"], [`${dir}/a/b/`], [`${dir}-by/a`]];
    // git follows a link to the top alone, not one to a folder in it
    const refused = [[`${dir}-in/b`], [`${dir}x/a`], ["/"], [`${dir}/..`], [".", "/elsewhere"], [".", `${dir}x/a`]];
    const given: number[] = [];
    for (const folders of [...lists, ...refused]) {
      const says = await Promise.all(
        [
          ["ls-files", "-z"],
          ["ls-files", "-z", "--others", "--exclude-standard"],
          ["status", "--porcelain", "-z", "--no-renames"],
          ["diff", "--name-only", "-z", "--no-renames", from],
        ].map((args) => cases.ask(dir, ["--literal-pathspecs", ...args, "--", ...folders])),
      );
      const ours = [
        repository.trackedSync({ folders }),
        repository.untrackedSync({ folders }),
        repository.changesSync({ folders }),
        repository.diffSync({ from, format: "name-only", folders }),
      ];
      const texts = (answers: readonly (Buffer | null)[]) => answers.map((answer) => answer?.toString() ?? null);
      expect(texts(ours), folders.join()).toEqual(texts(says));
      given.push(says.filter((said) => said !== null).length);
    }
    expect(given).toEqual([...lists.map(() => 4), ...refused.map(() => 0)]);
  });
});

describe("a path given to GitRepository's isIgnored, attribute and status", () => {
  it("leads to the work tree's top by its own name or through a link, whichever way root does", async () => {
    const dir = linked();
    const ways = [dir, `${dir}-by`];
    const paths = ways.flatMap((way) => BELOW.map((name) => `${way}${name}`));
    await Promise.all(
      [...ways, `${dir}/a`, `${dir}-by/a`, `${dir}-in`].map(async (root) => {
        const says = await cases.expectPlaced(root, paths);
        expect([says[`${dir}/a/f`], says[`${dir}-by/a/f`], says[`${dir}-by`]]).toEqual([
          [false, "own", "clean"],
          [false, "own", "clean"],
          [false, "all", "tracked"],
        ]);
      }),
    );
  });

  it("is outside through a link to a folder below the top, beside it, above it or where nothing is", async () => {
    const dir = linked();
    const above = dirname(dir);
    const name = basename(dir);
    expect(readdirSync(above)).toContain(name);
    const outside = [
      `${dir}-in`,
      `${dir}-in/f`,
      `${dir}-in/../${name}-in/b/x.b`,
      `${dir}-gone`,
      `${dir}-gone/a/f`,
      `${dir}2/a`,
      above,
      `${above}/home/x`,
      `${dir}-above`,
    ];
    const says = await cases.expectPlaced(dir, [...outside, `${dir}-above/${name}/a/f`]);
    expect(outside.map((path) => says[path])).toEqual(outside.map(() => [null, null, "unknown"]));
    expect(says[`${dir}-above/${name}/a/f`]).toEqual([false, "own", "clean"]);
  });

  it.skipIf(process.platform === "win32")("is outside past the links git follows in one path", async () => {
    const dir = linked();
    const chain = `${dir}-chain`;
    const ways = Array.from({ length: 12 }, (_, i) => `${chain}/0${"/on".repeat(i + 25)}/top`);
    const paths = ways.map((way) => `${way}/a/f`);
    const says = await cases.expectPlaced(dir, [...paths, ...ways]);
    expect([says[paths[0]!], says[paths.at(-1)!]]).toEqual([
      [false, "own", "clean"],
      [null, null, "unknown"],
    ]);
  });

  it("answers for paths of many ways asked at once, in any order, as for each alone", async () => {
    const dir = linked();
    const states = {
      "-gone/x": "unknown",
      "-by/a/f": "clean",
      "-in/f": "unknown",
      "/a/f": "clean",
      "-by/changed": "modified",
      "-in/b/x.b": "unknown",
      "-gone/y": "unknown",
      "-by": "tracked",
      "": "tracked",
      "-in": "unknown",
    };
    const paths = Object.keys(states).map((name) => `${dir}${name}`);
    const repository = cases.repository(dir);
    const alone = paths.map((path) => [
      repository.statusSync([path])[0],
      repository.attributeSync([path], "k")[0],
      repository.isIgnoredSync([path])[0],
    ]);
    expect(alone.map(([state]) => state)).toEqual(Object.values(states));
    await Promise.all(
      [paths, Array.from(paths).reverse()].map(async (order) => {
        const [found, marks, ignored] = await Promise.all([
          repository.status(order),
          repository.attribute(order, "k"),
          repository.isIgnored(order),
        ]);
        const at = paths.map((path) => order.indexOf(path));
        expect(at.map((i) => [found[i], marks[i], ignored[i]])).toEqual(alone);
      }),
    );
  });

  it.skipIf(isWindows)(
    "has the first folder on its way that leads to the top for it, not a link back below",
    async () => {
      const dir = cases.kept(() => linkedInside());
      const names = ["/a/up", "/a/up/", "/a/up/changed", "/a/up/a/f", "/a/dangling", "/a/dangling/x"];
      const paths = [dir, `${dir}-by`].flatMap((way) => names.map((name) => `${way}${name}`));
      await Promise.all(
        [dir, `${dir}/a/up`, `${dir}-by/a/up`, `${dir}-by/a/up/a`].map(async (root) => {
          const says = await cases.expectPlaced(root, paths);
          expect([says[`${dir}-by/a/up`], says[`${dir}-by/a/up/changed`]]).toEqual([
            [false, "a", "untracked"],
            [null, "all", "unknown"],
          ]);
        }),
      );
    },
  );

  it("leads to the top of a GIT_WORK_TREE by its own name and through a link, asked from in it and elsewhere", async () => {
    const dir = linked();
    const env = { ...cases.env, GIT_DIR: `${dir}/.git`, GIT_WORK_TREE: `${dir}-by` };
    const paths = [dir, `${dir}-by`].flatMap((way) => ["", "/a/f", "/a/x.log", "/changed"].map((name) => way + name));
    await Promise.all(
      [dir, dirname(dir)].map(async (root) => {
        const says = await cases.expectPlaced(root, paths, env);
        expect(says[`${dir}/a/f`]).toEqual([false, "own", "clean"]);
      }),
    );
  });

  it.each(["true", "false"])(
    "leads to the top in other letters where the volume folds them and core.ignoreCase is true, whatever root's: %s",
    async (ignoreCase) => {
      const { dir, upper, paths, folds } = cases.kept(() => {
        const dir = linkedRepo();
        cases.git(dir, "config", "core.ignoreCase", ignoreCase);
        const upper = `${cases.dir}/${dir.slice(cases.dir.length + 1).toUpperCase()}`;
        const paths = ["", "/a/f", "/a/x.log", "-BY/changed", "-IN/f"].map((name) => upper + name);
        if (!isWindows) {
          symlinkSync("..", `${dir}/a/up`);
          paths.push(`${upper}/a/up`, `${upper}/a/up/changed`);
        }
        const folds = existsSync(upper);
        return { dir, upper, paths, folds };
      });
      const below = isWindows ? ["", "/a"] : ["", "/a", "/a/up"];
      for (const root of folds ? [dir, ...below.map((name) => upper + name)] : [dir]) {
        const says = await cases.expectPlaced(root, paths);
        if (folds && !isWindows) {
          const own = [says[upper], says[`${upper}/a/f`], says[`${upper}-BY/changed`]];
          const outside = [null, null, "unknown"];
          expect(own, root).toEqual(
            ignoreCase === "true"
              ? [
                  [false, "all", "tracked"],
                  [false, "own", "clean"],
                  [false, "all", "modified"],
                ]
              : [outside, outside, [false, "all", "modified"]],
          );
        }
      }
    },
  );

  it.runIf(process.platform === "darwin").each([
    ["NFC", "true"],
    ["NFC", "false"],
    ["NFD", "true"],
    ["NFD", "false"],
  ])(
    "leads to a top named in %s as git composes a path, core.precomposeUnicode being %s",
    async (form, precomposes) => {
      const base = cases.kept(() => {
        const base = `${cases.dir}/${form}-${precomposes}-`;
        const top = base + "né".normalize(form);
        renameSync(cases.repo({ ".gitattributes": "é/f k=own\n", "é/f": "" }), top);
        cases.git(top, "config", "core.precomposeUnicode", precomposes);
        symlinkSync(top, `${base}by`);
        return base;
      });
      const ways = ["né", "né".normalize("NFD"), "by"].map((way) => base + way);
      const paths = ways.flatMap((way) => ["é", "é".normalize("NFD")].map((name) => `${way}/${name}/f`));
      const isFound = precomposes === "true" ? [true, true, form === "NFC"] : [form === "NFC", form === "NFD", true];
      await Promise.all(
        ways.map(async (root) => {
          const says = await cases.expectPlaced(root, paths);
          // By the link the top has the name its target is written with, which git composes not
          expect(
            [0, 2, 4].map((i) => says[paths[i]!]),
            root,
          ).toEqual(isFound.map((found) => (found ? [false, "own", "clean"] : [null, null, "unknown"])));
        }),
      );
    },
  );

  it.runIf(process.platform === "darwin")("is outside by a firmlink, which git does not see", async () => {
    const path = `/System/Volumes/Data${linked()}/a/f`;
    expect(existsSync(path)).toBe(true);
    expect(await cases.expectPlaced(path.slice("/System/Volumes/Data".length, -"/a/f".length), [path])).toEqual({
      [path]: [null, null, "unknown"],
    });
  });

  it("is the top itself: an empty path to the attributes, a folder of what the index holds to the status", async () => {
    const patterns = '* /* ** /** **/* **/ */ / . ? [!a] a* *a */* /**/ !* [*] \\* ""'.split(" ");
    const every = cases.kept(() => {
      const dir = cases.init();
      cases.puts(dir, { ".gitattributes": patterns.map((pattern, i) => `${pattern} k${i}\n`).join("") });
      return dir;
    });
    const set: string[] = [];
    for (const [i, pattern] of patterns.entries()) {
      const states = await cases.expectAttributes(every, ["."], `k${i}`);
      set.push(...(states["."] === "set" ? [pattern] : []));
    }
    expect(set).toEqual(["*", "**", '""']);

    const macro = cases.next(every, (dir) => {
      cases.puts(dir, { ".gitattributes": "* k=file\n[attr]m k=macro\n", ".git/info/attributes": "* m\n" });
    });
    expect(await cases.expectPlaced(macro, [macro])).toEqual({ [macro]: [false, "macro", "untracked"] });
    const added = cases.next(macro, (dir) => {
      cases.git(dir, "add", ".gitattributes");
      cases.puts(dir, { ".git/info/attributes": "a k=1\n", ".gitignore": "*\n" });
    });
    expect(await cases.expectPlaced(added, [added])).toEqual({ [added]: [true, "file", "tracked"] });
  });

  it("is below a file: ignored as below a folder of that name, whatever the file becomes", async () => {
    const files = {
      ".gitignore": "whole/\npart/x\n*.log\n!part/keep.log\n/deep/a/b\nown\n",
      whole: "",
      part: "",
      deep: "",
      "sub/.gitignore": "part/y\n",
      "sub/part": "",
    };
    const dir = cases.copied(cases.kept(() => cases.repo(files)));
    const names = [
      "whole",
      "whole/x",
      "part/x",
      "part/x/",
      "part/y",
      "part/y/",
      "part/y.log",
      "part/keep.log",
      "part/own",
      "deep/a/b",
      "deep/a/b/c",
      "deep/a/c",
      "sub/part/x",
      "sub/part/y",
      "sub/part/y/z",
    ];
    const repository = cases.repository(dir);
    const kept = async () => {
      const ignored = await cases.keepAnswers(() => cases.expectIgnored(dir, names));
      const ours = repository.isIgnoredSync(names.map((name) => `${dir}/${name}`));
      expect(ours).toEqual(names.map((name) => ignored.includes(name)));
      return ignored;
    };
    const below = ["whole/x", "part/x", "part/x/", "part/y.log", "part/own", "deep/a/b", "deep/a/b/c"];
    const asFile = [...below, "sub/part/y", "sub/part/y/z"];
    expect(await kept()).toEqual(asFile);

    rmSync(`${dir}/part`);
    cases.puts(dir, { "part/.gitignore": "y\n!own\n" });
    expect(await kept()).toEqual(expect.arrayContaining(["part/y", "part/y/"]));
    expect(await kept()).not.toContain("part/own");

    rmSync(`${dir}/part`, { recursive: true });
    writeFileSync(`${dir}/part`, "");
    expect(await kept()).toEqual(asFile);
    if (!isWindows) {
      rmSync(`${dir}/part`);
      execFileSync("mkfifo", [`${dir}/part`]);
      expect(await kept()).toEqual(asFile);
      rmSync(`${dir}/part`);
      symlinkSync("sub", `${dir}/part`);
      const beyond = [`${dir}/part/x`, `${dir}/part/y/z`];
      const says = Object.values(await cases.keepAnswers(() => cases.expectPlaced(dir, beyond)));
      expect(says).toEqual(beyond.map(() => [null, "unspecified", "absent"])); // nothing in sub there either
      expect(repository.isIgnoredSync(beyond)).toEqual([null, null]);
    }
  });

  it("names no file with a `/` at its end: it has the state of a folder, or none", async () => {
    const dir = cases.keptRepo({ f: "f", "d/f": "f", "was/f": "f", gone: "g" }, (dir) => {
      mkdirSync(`${dir}/empty`);
      rmSync(`${dir}/was`, { recursive: true });
      rmSync(`${dir}/gone`);
      cases.puts(dir, { new: "", f: "more", was: "a file now" });
    });
    const states = {
      f: "modified",
      "f/": "unknown",
      "f/.": "unknown",
      d: "tracked",
      "d/": "tracked",
      "was/": "tracked",
      new: "untracked",
      "new/": "unknown",
      "empty/": "absent",
      "gone/": "absent", // a file of the index gone: `/` names no file
    };
    const paths = Object.entries(states).map(([name, state]) => [`${dir}/${name}`, [false, "unspecified", state]]);
    const says = await cases.expectPlaced(
      dir,
      Object.keys(states).map((name) => `${dir}/${name}`),
    );
    expect(says).toEqual(Object.fromEntries(paths));
  });
});

describe("status of a path neither on disk nor in the index", () => {
  it("is absent where it holds a NUL, never the state of the file it is cut to; its rules and attributes are null", () => {
    const dir = cases.keptRepo({ f: "f", ".gitattributes": "* k=1\n", ".gitignore": "new\n" }, (dir) =>
      cases.puts(dir, { new: "", more: "" }),
    );
    const paths = ["f\0", "f\0x", "new\0x", "more\0x", "more\0/", "more"].map((name) => `${dir}/${name}`);
    const repository = cases.repository(dir);
    const nul = paths.slice(1);
    expect(repository.statusSync(paths, { ignored: true })).toEqual([...nul.map(() => "absent"), "untracked"]);
    expect(repository.isIgnoredSync(paths)).toEqual([...nul.map(() => null), false]);
    expect(repository.attributeSync(paths, "k")).toEqual([...nul.map(() => null), "1"]);
  });

  it('is "absent" where git status lists nothing, ls-files matches nothing and no file is there; "unknown" below a submodule or where the disk cannot be read', async () => {
    const made = cases.kept(() => {
      const dir = cases.repo({ ".gitignore": "*.log\nign/\n", f: "f", "d/a": "a", del: "d", "gonedir/a": "a" });
      cases.puts(dir, { "sub/k": "k" });
      cases.git(`${dir}/sub`, "init", "-q", "-b", "main");
      cases.git(`${dir}/sub`, "add", "k");
      cases.git(`${dir}/sub`, "commit", "-q", "-m", "s");
      cases.git(dir, "add", "sub"); // a gitlink
      cases.git(dir, "commit", "-q", "-m", "sub");
      rmSync(`${dir}/del`);
      rmSync(`${dir}/gonedir`, { recursive: true });
      mkdirSync(`${dir}/nested`);
      cases.git(`${dir}/nested`, "init", "-q");
      mkdirSync(`${dir}/empty`);
      return dir;
    });
    const dir = cases.copied(made); // two folders in it are closed, as none of what is kept may be
    symlinkSync(`${dir}/d`, `${dir}/link`, "junction");
    const states: Record<string, string> = {
      gone: "absent",
      "x.log": "absent", // ignored by name
      "ign/x": "absent", // under an ignored folder
      "missing/x": "absent",
      "missing/": "absent",
      "f/x": "absent", // through a file
      "f/x/": "absent",
      ".git/nothing": "absent",
      "link/x": "absent", // through a symlink to a folder
      "nested/x": "absent", // a repository the index has no gitlink of
      "empty/x": "absent",
      "sub/x": "unknown", // the submodule's own index may hold it
      empty: "absent", // a folder git finds no file in
      del: "deleted",
      gonedir: "tracked",
      "gonedir/a": "deleted",
      "d/a": "clean",
    };
    if (!isWindows) {
      mkdirSync(`${dir}/locked`);
      chmodSync(`${dir}/locked`, 0);
      states["locked/x"] = "unknown"; // what is there cannot be told
      mkdirSync(`${dir}/listless`);
      chmodSync(`${dir}/listless`, 0o311);
      states["listless/x"] = "absent"; // entered, not listed: a stat tells
    }
    try {
      const names = Object.keys(states);
      const gone = names.filter((name) => states[name] === "absent" || states[name] === "unknown");
      const listed = await cases.keepAnswers(() =>
        Promise.all(
          gone.map(async (name) => [
            name,
            (await cases.ask(dir, ["status", "--porcelain", "--ignored", "--", name]))?.toString(),
            (await cases.ask(dir, ["ls-files", "--error-unmatch", "--", name]))?.length,
          ]),
        ),
      );
      expect(listed, "git: [name, status, ls-files]").toEqual(gone.map((name) => [name, "", 0]));
      const repository = cases.repository(dir);
      const paths = names.map((name) => `${dir}/${name}`);
      for (const ignored of [false, true]) {
        const ours = repository.statusSync(paths, { ignored });
        expect(Object.fromEntries(names.map((name, i) => [name, ours[i]])), `ignored: ${ignored}`).toEqual(states);
        expect(await repository.status(paths, { ignored })).toEqual(ours);
      }
    } finally {
      if (!isWindows) {
        chmodSync(`${dir}/locked`, 0o755);
        chmodSync(`${dir}/listless`, 0o755);
      }
    }
  });
});
