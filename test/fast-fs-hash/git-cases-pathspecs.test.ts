import { mkdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { GitCases, INDEX } from "./_git-cases";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-cases-pathspecs");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

const NAMES = [
  "a/f.ts",
  "a/b/g.ts",
  "a/b/h.snap",
  "a-b",
  "src/x.ts",
  "src/sub/deep/z.snap",
  "yarn.lock",
  "pkg/yarn.lock",
  "Readme",
  "x.d/f",
  "top.d",
];

/** A repository whose files `names` differ at two commits and again in the work tree, and its first commit's id. */
function changed(names: readonly string[]): { dir: string; from: string } {
  const texts = (text: string) => Object.fromEntries(names.map((name) => [name, `${text} ${name}`]));
  const dir = cases.repo(texts("1"));
  const from = cases.git(dir, "rev-parse", "HEAD");
  cases.puts(dir, texts("2"));
  cases.commit(dir);
  cases.puts(dir, texts("3"));
  return { dir, from };
}

/** {@link changed} with untracked files, folders, repositories of their own and a submodule. */
function tree(): { dir: string; from: string } {
  const { dir, from } = changed(NAMES);
  cases.puts(dir, {
    ".gitignore": "*.log\n",
    "new/a.ts": "",
    "new/b.snap": "",
    "new/deep/c.snap": "",
    "other.ts": "",
    "a/new.ts": "",
    "a/nd/q.ts": "",
    "a/i.log": "",
    "only/x.snap": "",
    "new.d/k": "",
  });
  for (const nested of ["nest", "new/nest3", "sub"]) {
    mkdirSync(`${dir}/${nested}`);
    cases.git(dir, "init", "-q", nested);
    cases.puts(dir, { [`${nested}/f`]: "" });
    cases.commit(`${dir}/${nested}`);
  }
  cases.git(dir, "-c", "advice.addEmbeddedRepo=false", "add", "sub");
  return { dir, from };
}

/** Expects git's answer for the pathspecs of every command that takes them, and gives its list of two trees. */
async function expectAll(
  { dir, from }: { dir: string; from: string },
  pathspecs: readonly string[],
  env = cases.env,
): Promise<string[]> {
  const format = "name-status";
  const [says] = await Promise.all([
    cases.expectDiff(dir, { from, to: "HEAD", format, pathspecs }, { env }),
    cases.expectDiff(dir, { from, to: INDEX, format, pathspecs }, { env }),
    cases.expectDiff(dir, { from, format, untracked: true, pathspecs }, { env }),
    cases.expectChanges(dir, undefined, { env, pathspecs }),
  ]);
  return (says ?? "null").split("\0").filter((_, i) => i % 2 === 1);
}

describe("pathspecs of GitRepository.changes and diff", () => {
  describe("over one work tree", () => {
    let made: { dir: string; from: string };

    beforeAll(() => {
      made = cases.shared("tree", () => {
        const made = tree();
        symlinkSync(made.dir, `${made.dir}-by`, "junction");
        symlinkSync(`${made.dir}/a`, `${made.dir}-in`, "junction");
        return made;
      });
    });

    it("are read and matched as git does, in every form", async () => {
      const snaps = ["a/b/h.snap", "src/sub/deep/z.snap"];
      const sorted = [...NAMES].sort();
      const without = (...names: string[]) => sorted.filter((name) => !names.includes(name));
      const told: [pathspecs: string[], names: readonly string[]][] = [
        [[], sorted],
        [["."], sorted],
        [[":"], sorted],
        [[":/"], sorted],
        [[":(glob)"], sorted],
        [[":()a/b"], ["a/b/g.ts", "a/b/h.snap"]],
        [[".", ":(glob,exclude)**/*.snap"], without(...snaps)],
        [
          [":(glob,exclude)**/*.snap", ":(top,glob,exclude)**/yarn.lock"],
          without(...snaps, "yarn.lock", "pkg/yarn.lock"),
        ],
        [[":(glob)**/*.ts"], ["a/b/g.ts", "a/f.ts", "src/x.ts"]],
        [[":(glob)*.ts"], []],
        [["*.ts"], ["a/b/g.ts", "a/f.ts", "src/x.ts"]],
        [["src/*.snap"], ["src/sub/deep/z.snap"]],
        [[":(glob)src/*.snap"], []],
        [[":(glob)a/**"], ["a/b/g.ts", "a/b/h.snap", "a/f.ts"]],
        [[":(glob)a**/g.ts"], ["a/b/g.ts"]],
        [[":(glob)*/*/?.ts"], ["a/b/g.ts"]],
        [[":(glob)a[/]f.ts"], []],
        [["a[/]f.ts"], ["a/f.ts"]],
        [[":(literal)*.ts"], []],
        [[":(icase)README"], ["Readme"]],
        [
          [":(icase,glob)**/*.TS", ":(icase)YARN*"],
          ["a/b/g.ts", "a/f.ts", "src/x.ts", "yarn.lock"],
        ],
        [[":!a", ":^src/"], without("a/b/g.ts", "a/b/h.snap", "a/f.ts", "src/x.ts", "src/sub/deep/z.snap")],
        [[":!!/:a"], without("a/b/g.ts", "a/b/h.snap", "a/f.ts")],
        [["a", "a", ":!a/b"], ["a/f.ts"]],
        [["a", ":!a"], []],
        [[":!"], []],
        [["a/"], ["a/b/g.ts", "a/b/h.snap", "a/f.ts"]],
        [["a/f.ts/"], []],
        [["*.ts/"], []],
        [
          ["a/../src/./x.ts", "a//f.ts"],
          ["a/f.ts", "src/x.ts"],
        ],
        [["a/..", "*.ts"], sorted],
        [[":(top)a//f.ts"], []],
        [[":(top)./a"], []],
        [[":(top)../a"], []],
        [[":(prefix:2)a/f.ts"], ["a/f.ts"]],
        [[":(prefix:0,icase)A/F.TS"], ["a/f.ts"]],
        [
          [":(prefix:-1)a//f.ts", ":(prefix:)a-b"],
          ["a-b", "a/f.ts"],
        ],
        [["[[:upper:]]*"], ["Readme"]],
        [["[[:bad:]]*", "a["], []],
        [["*.d"], ["top.d"]],
      ];
      await Promise.all(
        told.map(async ([pathspecs, names]) => {
          expect(await expectAll(made, pathspecs), pathspecs.join(" ")).toEqual(names);
        }),
      );
    });

    it("have git status open an untracked folder or tell it as one entry, as each matches it", async () => {
      await Promise.all(
        [
          ["new"],
          ["new/"],
          ["new/*"],
          [":(glob)new/*"],
          ["new/*/c*"],
          ["new*"],
          ["*.d"],
          [".", "new/a*"],
          ["new", "new/b*"],
          ["n*", "new/b*"],
          [":!new/a*"],
          [".", "new/[[:bad:]]"],
          [":(literal)a/..", "ne[w]/x/*"],
          ["only", ":!*.snap"],
          ["only/*", ":!only/y"],
          ["new/deep/c.snap"],
          ["a/i.log", "*.log"],
          [":(glob)**/", ":!*[!a-z]"],
          ["*[!a-z]"],
        ].map(async (pathspecs) => {
          await expectAll(made, pathspecs);
        }),
      );
      const of = (pathspecs: string[]) => cases.expectChanges(made.dir, undefined, { pathspecs });
      expect(await of(["new", "new/b*"])).toEqual([
        "?? new/a.ts",
        "?? new/b.snap",
        "?? new/deep/c.snap",
        "?? new/nest3/",
      ]);
    });

    it("take a submodule, or a repository of its own, by its name alone, with and without a slash", async () => {
      await Promise.all(
        ["sub", "nest", "new/nest3"].map(async (name) => {
          const last = name.slice(-3);
          await Promise.all(
            [name, `${name}/`, `${name}/f`, `*${last}`, `*${last}/`, `*${last}*`, `${name}/*`].map(async (asked) => {
              await expectAll(made, [asked]);
              await expectAll(made, [`:!${asked}`]);
            }),
          );
        }),
      );
    });

    it("are refused where git fails, and for what is not covered", async () => {
      const bad = [
        [""],
        ["a", ""],
        [".."],
        ["a/../../x"],
        ["a", ":!../x"],
        ["/nowhere"],
        [`${made.dir}x`],
        [":(glob,literal)a"],
        [":(bad)a"],
        [":(TOP)a"],
        [":( top)a"],
        [":(top"],
        [":(top\\,glob)a"],
        [":(prefix:x)a"],
        [":(attr:)a"],
        ...Array.from("\"#%&',-;<=>@_`~", (mark) => [`:${mark}a`]),
      ];
      const repository = cases.repository(made.dir);
      for (const pathspecs of bad) {
        expect(await expectAll(made, pathspecs), pathspecs.join()).toEqual([]);
        expect(cases.failure).not.toBe("");
        expect([repository.trackedSync({ pathspecs }), repository.untrackedSync({ pathspecs })]).toEqual([null, null]);
      }
      for (const pathspecs of [[":(prefix:2)*/f.ts"], [":(prefix:2,icase)a/F.TS"], ["a\0"]]) {
        expect([repository.diffSync({ pathspecs }), repository.changesSync({ pathspecs })]).toEqual([null, null]);
        expect([repository.trackedSync({ pathspecs }), repository.untrackedSync({ pathspecs })]).toEqual([null, null]);
      }
    });

    it("that git leaves with an empty part end git status alone, where a folder lies on their way", async () => {
      await Promise.all(
        [[":(top)a//b"], [":(top)new//a.ts"], [":(top)gone//b"], [":(top)/"], [":(top)/a/f"], [":/a/./nd/q.ts"]].map(
          async (pathspecs) => {
            await expectAll(made, pathspecs);
          },
        ),
      );
      const repository = cases.repository(made.dir);
      // git lists nothing for the second: null all the same, as for any of which `a` is there
      for (const pathspecs of [[":(top)a//b"], [":(top)a//gone"]]) {
        expect(repository.changesSync({ pathspecs })).toBeNull();
      }
      expect(repository.changesSync({ pathspecs: [":(top)a//b"], untracked: "no" })?.toString()).toBe("");
      expect(repository.diffSync({ pathspecs: [":(top)a//b"] })?.toString()).toBe("");
    });

    it("are read as GIT_*_PATHSPECS have git read them", async () => {
      const rows: [env: Record<string, string>, names: readonly string[]][] = [
        [{ GIT_LITERAL_PATHSPECS: "1" }, []],
        [{ GIT_LITERAL_PATHSPECS: "0", GIT_GLOB_PATHSPECS: "" }, ["a/b/g.ts", "a/f.ts", "src/x.ts"]],
        [{ GIT_GLOB_PATHSPECS: "yes" }, []],
        [{ GIT_NOGLOB_PATHSPECS: "on" }, []],
        [{ GIT_ICASE_PATHSPECS: "1" }, ["a/b/g.ts", "a/f.ts", "src/x.ts"]],
        [{ GIT_ICASE_PATHSPECS: "1", GIT_NOGLOB_PATHSPECS: "1" }, []],
        [{ GIT_LITERAL_PATHSPECS: "1", GIT_NOGLOB_PATHSPECS: "1" }, []],
        [{ GIT_GLOB_PATHSPECS: "1", GIT_NOGLOB_PATHSPECS: "1" }, []],
        [{ GIT_LITERAL_PATHSPECS: "1", GIT_ICASE_PATHSPECS: "1" }, []],
        [{ GIT_LITERAL_PATHSPECS: "1", GIT_GLOB_PATHSPECS: "1" }, []],
        [{ GIT_ICASE_PATHSPECS: "bad" }, []],
      ];
      await Promise.all(
        rows.map(async ([set, names]) => {
          const env = { ...cases.env, ...set };
          expect(await expectAll(made, ["*.ts"], env), JSON.stringify(set)).toEqual(names);
          await Promise.all(
            [["A"], [":(glob)**/*.ts"], [":(literal)a"], [":!A"], ["./a/../src"], []].map(async (pathspecs) => {
              await expectAll(made, pathspecs, env);
            }),
          );
        }),
      );
    });

    it("lead to the work tree from anywhere, by an absolute path", async () => {
      await Promise.all(
        [made.dir, `${made.dir}-by`, `${made.dir}/a/../`].map(async (top) => {
          expect(await expectAll(made, [`${top}/a/b/`, `:(glob)${top}/*/x.ts`])).toEqual([
            "a/b/g.ts",
            "a/b/h.snap",
            "src/x.ts",
          ]);
        }),
      );
      expect(await expectAll(made, [made.dir])).toEqual([...NAMES].sort());
      expect(await expectAll(made, [`:(top)${made.dir}/a`])).toEqual([]);
      expect(await expectAll(made, [`${made.dir}-in/f.ts`])).toEqual([]);
      expect(cases.failure).not.toBe("");
    });
  });

  it("have git status look for untracked files beside a folder gone that they do not ask for", async () => {
    const gone = (dir: string) => rmSync(`${dir}/src/gen`, { recursive: true });
    // Each leaves `src` as many names as the index has in it, but the last
    const changes: ((dir: string) => void)[] = [
      (dir) => {
        gone(dir);
        cases.puts(dir, { "src/new.ts": "" });
      },
      (dir) => renameSync(`${dir}/src/gen`, `${dir}/src/out.ts`),
      (dir) => {
        gone(dir);
        cases.puts(dir, { "src/gen": "" });
      },
      (dir) => {
        gone(dir);
        symlinkSync(`${dir}/src/keep`, `${dir}/src/gen`, "junction");
      },
      (dir) => renameSync(`${dir}/src/gen/in`, `${dir}/src/gen/on.ts`),
      (dir) => cases.puts(dir, { "src/new.ts": "", "src/gen/new.ts": "", "src/gen/in/b.ts": "" }),
    ];
    const told: string[][] = [];
    for (const change of changes) {
      const files = { "src/a.ts": "", "src/gen/x.js": "", "src/gen/in/y.js": "", "src/keep/k.js": "" };
      const dir = cases.keptRepo(files, (dir) => {
        change(dir);
        cases.puts(dir, { "src/keep/new.ts": "" });
      });
      await Promise.all(
        [["*.ts"], [":!src/gen"], [":(glob)src/*"], [":(glob)src/*/*.ts"], ["src", ":!src/gen"], ["src/gen"]].map(
          async (pathspecs) => {
            await cases.expectDiff(dir, { format: "name-status", untracked: true, pathspecs });
            await cases.expectChanges(dir, undefined, { pathspecs });
          },
        ),
      );
      await Promise.all(
        [["src/a.ts", "src/new.ts"], ["src/a.ts", "src/gen/new.ts", "src/gen"], ["src"]].map(async (folders) => {
          await cases.expectChanges(dir, folders);
        }),
      );
      told.push(await cases.expectChanges(dir, undefined, { pathspecs: ["src/*.ts"] }));
    }
    const kept = "?? src/keep/new.ts";
    expect(told[0]).toEqual([kept, "?? src/new.ts"]);
    expect(told[5]).toEqual(["?? src/gen/in/b.ts", "?? src/gen/new.ts", kept, "?? src/new.ts"]);
  });

  it("list nothing of an untracked folder where nothing in it can match", async () => {
    const dir = cases.keptRepo({ a: "" }, (dir) => {
      cases.puts(dir, { "out/b.js": "", "out/in/c.ts": "", "x.ts": "" });
      cases.git(dir, "init", "-q", "out/nest");
      mkdirSync(`${dir}/out/.gitignore`);
    });
    expect(await cases.expectChanges(dir, undefined, { pathspecs: [":(glob)*.ts"] })).toEqual(["?? x.ts"]);
    await Promise.all(
      [[":(glob)*/*/*.js"], [":(glob)o*/*.md"], [":(glob)ou?", "a"], [":(glob)*.ts", ":!out"]].map(
        async (pathspecs) => {
          await expectAll({ dir, from: "HEAD" }, pathspecs);
        },
      ),
    );
  });

  it("take a submodule the index no longer has, or has as a file, as the index has it", async () => {
    let dir = cases.kept(() => {
      const dir = changed(["x"]).dir;
      for (const name of ["gone", "file", "moved"]) {
        cases.puts(dir, { [`${name}/f`]: "1" });
        cases.git(`${dir}/${name}`, "init", "-q");
        cases.commit(`${dir}/${name}`);
      }
      cases.git(dir, "-c", "advice.addEmbeddedRepo=false", "add", "-A");
      cases.commit(dir);
      rmSync(`${dir}/gone`, { recursive: true });
      rmSync(`${dir}/file`, { recursive: true });
      cases.puts(dir, { file: "2", "moved/f": "2" });
      cases.commit(`${dir}/moved`);
      cases.git(dir, "add", "-A");
      return dir;
    });
    await Promise.all(
      ["gone", "file", "moved"].map(async (name) => {
        await Promise.all(
          [name, `${name}/`, `${name}/*`, `*${name.slice(1)}/`, `:(icase)${name.toUpperCase()}/`].map(async (asked) => {
            await expectAll({ dir, from: "HEAD" }, [asked]);
            await expectAll({ dir, from: "HEAD~" }, [asked]);
            await expectAll({ dir, from: "HEAD" }, [
              ".",
              asked.replace(/^(?::\()?/, (open) => (open ? ":(exclude," : ":!")),
            ]);
          }),
        );
      }),
    );
    // Of one the index lost, what git add --intent-to-add would make of the name on disk is the index's side
    dir = cases.next(dir, (dir) => {
      cases.puts(dir, { gone: "3" });
      rmSync(`${dir}/x`);
      cases.puts(dir, { "x/f": "1" });
      cases.git(`${dir}/x`, "init", "-q");
      cases.commit(`${dir}/x`);
      cases.git(dir, "rm", "-q", "--cached", "x");
    });
    await Promise.all(
      [["gone/"], ["gone"], [":!gone/"], ["x/"], ["x"], [":!x/"], ["g*/"], [".", ":!x"]].map(async (pathspecs) => {
        await expectAll({ dir, from: "HEAD" }, pathspecs);
      }),
    );
    await Promise.all(
      [["gone/"], ["gone"], ["x/"], ["x"], ["x/", "gone/"]].map(async (folders) => {
        await cases.expectDiff(dir, { format: "name-status", untracked: true, folders });
      }),
    );
    dir = cases.next(dir, (dir) => rmSync(`${dir}/gone`));
    const options = { to: INDEX, format: "name-status", pathspecs: [":!file/"] } as const;
    // git diff leaves out the tree's side too, git status only a pair by the index's
    expect(await cases.expectDiff(dir, options)).toBe("A\0file\0D\0gone\0M\0moved\0D\0x\0");
    expect(await cases.expectChanges(dir, undefined, { pathspecs: [":!file/"] })).toContain("T  file");
  });

  it("of attributes have GitRepository.tracked list what git ls-files does", async () => {
    const dir = cases.keptRepo(
      {
        ".gitattributes": "[attr]m y\na x\n*.ts x=1\nb.ts -x\ne x=set\n*.m m\nidx x=two\n",
        a: "",
        "b.ts": "",
        "c.ts": "",
        d: "",
        e: "",
        "z.m": "",
        "sub/.gitattributes": "c x=Two_2,-\n",
        "sub/c": "",
        "sub/d.ts": "",
        "gone/.gitattributes": "idx -x\n",
        "gone/idx": "",
      },
      (dir) => {
        rmSync(`${dir}/gone`, { recursive: true }); // its rules read from the index
        mkdirSync(`${dir}/nest`);
        cases.git(dir, "init", "-q", "nest");
        cases.commit(`${dir}/nest`);
        cases.git(dir, "-c", "advice.addEmbeddedRepo=false", "add", "nest");
        cases.puts(dir, { ".gitattributes": "[attr]m y\na x\n*.ts x=1\nb.ts -x\ne x=set\n*.m m\nidx x=two\nnest x\n" });
      },
    );
    const rows: readonly (readonly [pathspecs: readonly string[], names: readonly string[]])[] = [
      [[":(attr:x)"], ["a", "nest"]],
      [[":(attr:x)a"], ["a"]],
      [[":(attr:x=1)"], ["c.ts", "sub/d.ts"]],
      [[":(attr:-x)"], ["b.ts", "gone/idx"]],
      [[":(attr:x=set)"], ["e"]],
      [[":(attr:x=two)"], []], // the top's idx rule is gone/'s to override
      [[":(attr:x=Two_2\\,-)"], ["sub/c"]], // a value of each byte git allows, an escaped comma too
      [[":(attr:x=Two_2\\,-)sub/"], ["sub/c"]],
      [[":(attr:y)"], ["z.m"]],
      [[":(attr:x  y)"], []],
      // of spaces alone: asks nothing of attributes
      [
        [":(attr: )"],
        [
          ".gitattributes",
          "a",
          "b.ts",
          "c.ts",
          "d",
          "e",
          "gone/.gitattributes",
          "gone/idx",
          "nest",
          "sub/.gitattributes",
          "sub/c",
          "sub/d.ts",
          "z.m",
        ],
      ],
      [[":(attr:  )a"], ["a"]],
      [[":(attr:!x !y)gone"], ["gone/.gitattributes"]],
      [
        [":(attr:!x)", ":(attr:x=1,exclude)"],
        [".gitattributes", "d", "gone/.gitattributes", "sub/.gitattributes", "z.m"],
      ],
      [
        [".", ":(attr:-x,exclude)", ":(exclude)sub/"],
        [".gitattributes", "a", "c.ts", "d", "e", "gone/.gitattributes", "nest", "z.m"],
      ],
      [
        [":(attr:x)", ":(attr:x=1)"],
        ["a", "c.ts", "nest", "sub/d.ts"],
      ],
    ];
    for (const [pathspecs, names] of rows) {
      expect(await cases.expectTracked(dir, { pathspecs }), pathspecs.join(" ")).toEqual(names);
    }
    // git dies: two attr: words, an empty one, a value of other bytes, a name it refuses
    for (const pathspecs of [[":(attr:x,attr:y)"], [":(attr:x=a.b)"], [":(attr:-)"], [":(attr:x=a\\)a"]]) {
      expect(await cases.ask(dir, ["ls-files", "--", ...pathspecs]), pathspecs.join(" ")).toBeNull();
      expect(cases.repository(dir).trackedSync({ pathspecs })).toBeNull();
    }
  });

  it("of attributes have GitRepository.tracked of a bare repository read its own files and attr.tree alone", async () => {
    let work = cases.keptRepo({ ".gitattributes": "a x\n*.ts x=1\n", a: "", "b.ts": "", c: "" }, (work) => {
      cases.git(work, "clone", "-q", "--bare", work, `${work}.git`);
      cases.git(`${work}.git`, "read-tree", "HEAD");
    });
    const rows = (): readonly (readonly [pathspecs: readonly string[], names: readonly string[]])[] => [
      [[":(attr:x)"], []],
      [[":(attr:!x)"], [".gitattributes", "a", "b.ts", "c"]],
    ];
    for (const [pathspecs, names] of rows()) {
      expect(await cases.expectTracked(`${work}.git`, { pathspecs }), pathspecs.join(" ")).toEqual(names);
    }
    work = cases.next(work, (work) => cases.puts(`${work}.git`, { "info/attributes": "c x\n" }));
    expect(await cases.expectTracked(`${work}.git`, { pathspecs: [":(attr:x)"] })).toEqual(["c"]);
    work = cases.next(work, (work) => cases.git(`${work}.git`, "config", "attr.tree", "HEAD"));
    expect(await cases.expectTracked(`${work}.git`, { pathspecs: [":(attr:x)"] })).toEqual(["a", "c"]);
    expect(await cases.expectTracked(`${work}.git`, { pathspecs: [":(attr:x=1)"] })).toEqual(["b.ts"]);
    // its git directory apart from the work tree: git reads the index's, not covered
    expect(cases.repository(`${work}/.git`).trackedSync({ pathspecs: [":(attr:x)"] })).toBeNull();
  });

  it("of attributes have changes, diff and untracked list what git does, an untracked folder by its own", async () => {
    const files = ["a", "b.ts", "c.ts", "d/e", "sub/c.ts", "sub/f", "k/m.ts", "k/n"];
    const texts = (text: string) => Object.fromEntries(files.map((name) => [name, `${text} ${name}`]));
    let made = cases.kept(() => {
      const dir = cases.repo({
        ...texts("1"),
        ".gitattributes": "a x\n*.ts x=1\nb.ts -x\nd/ x\nu/** x\nw x\nfree/ -x\n",
        "sub/.gitattributes": "c.ts -x\n",
      });
      const from = cases.git(dir, "rev-parse", "HEAD");
      cases.puts(dir, texts("2"));
      cases.commit(dir);
      cases.puts(dir, texts("3"));
      cases.git(dir, "add", "c.ts", "k/n");
      cases.puts(dir, { "n.ts": "", "d/new": "", "u/g": "", "u/v/h.ts": "", "w/i": "", "free/j.ts": "", "free/k": "" });
      return { dir, from };
    });
    const { from } = made;
    const rows: readonly (readonly [pathspecs: readonly string[], untracked: readonly string[]])[] = [
      [[":(attr:x)"], []], // u/ and w/: git asks the folder's own attributes, those of u/** none
      [[":(attr:x)a"], []],
      [[":(attr:x=1)"], ["n.ts"]], // free/j.ts too, but free/ has no x=1
      [[":(attr:-x)"], []], // free/ alone is -x
      [[":(attr:!x)"], ["d/new"]], // d/ is the index's, entered whatever its own
      [[":(attr:x=1)k"], []],
      [[":(attr:x=1)*.ts"], ["n.ts"]],
      [[":(attr:x=1)k/*"], []],
      [[":(attr:x=1)sub/"], []],
      [
        [".", ":(exclude,attr:x=1)"],
        ["d/new", "free/k", "u/g", "u/v/h.ts", "w/i"],
      ], // u/** x is the later line
      [[":(attr:x)u", ":(attr:x)w"], []], // w/ is entered for its x, w/i has none
      [[":(attr:!x)free", ":(attr:x)u/g"], []],
    ];
    for (const [pathspecs, untracked] of rows) {
      await expectAll(made, pathspecs);
      const [every] = await cases.expectUntracked(made.dir, undefined, { pathspecs });
      expect(every, pathspecs.join(" ")).toEqual(untracked);
    }
    // an attribute source git fails on: no list, though without `attr:` git reads no attribute here
    const env = { ...cases.env, GIT_ATTR_SOURCE: "nothing" };
    for (const to of ["HEAD", INDEX] as const) {
      expect(
        await cases.expectDiff(made.dir, { from, to, format: "name-status", pathspecs: [":(attr:x)"] }, { env }),
      ).toBeNull();
    }
    await cases.expectChanges(made.dir, undefined, { env, pathspecs: [":(attr:x)"] });
    expect(await cases.expectUntracked(made.dir, undefined, { pathspecs: [":(attr:x)"], env })).toEqual([
      [],
      [],
      [],
      [],
      [],
      [],
    ]);
    expect(
      await cases.expectDiff(made.dir, { from, to: "HEAD", format: "name-status", pathspecs: ["k"] }, { env }),
    ).not.toBeNull();
    // a .gitattributes gone from disk: against the index its copy there decides, between two revisions none
    made = cases.next(made, ({ dir }) => rmSync(`${dir}/sub/.gitattributes`));
    const decided = { HEAD: "M\0c.ts\0M\0k/m.ts\0M\0sub/c.ts\0", index: "M\0c.ts\0M\0k/m.ts\0" };
    for (const [to, names] of [
      ["HEAD", decided.HEAD],
      [INDEX, decided.index],
    ] as const) {
      const asked = { from, to, format: "name-status", pathspecs: [":(attr:x=1)"] } as const;
      expect(await cases.expectDiff(made.dir, asked)).toBe(names);
    }
    // a bare clone reads HEAD's attributes, its trees compared as git does
    made = cases.next(made, ({ dir }) => cases.git(dir, "clone", "-q", "--bare", dir, `${dir}.git`));
    for (const pathspecs of [[":(attr:x)"], [":(attr:x=1)"], [":(attr:-x)k"]]) {
      await cases.expectDiff(`${made.dir}.git`, { from, to: "HEAD", format: "name-status", pathspecs });
    }
    // and against an index of its own, of which git reads no .gitattributes
    made = cases.next(made, ({ dir }) => {
      cases.git(`${dir}.git`, "read-tree", "HEAD");
      cases.puts(`${dir}.git`, { "info/attributes": "*.ts y\n" });
    });
    const bare = `${made.dir}.git`;
    for (const pathspecs of [[":(attr:x)"], [":(attr:y)"], [":(attr:!y)k"]]) {
      await cases.expectDiff(bare, { from, to: INDEX, format: "name-status", pathspecs });
    }
    expect(await cases.expectDiff(bare, { from, to: INDEX, format: "name-status", pathspecs: [":(attr:y)"] })).toBe(
      "M\0b.ts\0M\0c.ts\0M\0k/m.ts\0M\0sub/c.ts\0",
    );
  });

  it("of attributes leave the attributes of an untracked folder no pathspec reaches unread", async () => {
    const dir = cases.kept(() => {
      const dir = cases.looseRepo({ ".gitattributes": "n* x\n", "q/t": "", "q/.gitattributes": "t y\n" });
      // its .gitattributes only in the index, whose blob is gone: what it says no one can tell
      const blob = cases.git(dir, "rev-parse", ":q/.gitattributes");
      rmSync(`${dir}/q/.gitattributes`);
      rmSync(`${dir}/.git/objects/${blob.slice(0, 2)}/${blob.slice(2)}`);
      cases.puts(dir, { n1: "", "q/r/u": "" });
      return dir;
    });
    const [every] = await cases.expectUntracked(dir, undefined, { pathspecs: [":(attr:x)n*"] });
    expect(every).toEqual(["n1"]);
  });

  it("that count a prefix past their own end are refused, where git aborts", () => {
    const repository = cases.repository(cases.keptRepo({ a: "1" }));
    const pathspecs = [":(prefix:9)a"];
    expect(repository.diffSync({ pathspecs })).toBeNull();
    expect(repository.diffSync({ from: "HEAD", to: "HEAD", pathspecs })).toBeNull();
    expect(repository.diffSync({ to: INDEX, pathspecs })).toBeNull();
    expect(repository.diffSync({ untracked: true, pathspecs })).toBeNull();
    for (const untracked of ["all", "normal", "no"] as const) {
      expect(repository.changesSync({ pathspecs, untracked })).toBeNull();
    }
  });

  it("name an untracked folder as the disk finds it, in other letters or with its accents apart", async () => {
    const accented = String.fromCharCode(0xe9);
    let made = cases.kept(() => {
      const made = tree();
      cases.puts(made.dir, { [`${accented}/${accented}.ts`]: "" });
      return made;
    });
    await Promise.all(
      [
        ["NEW/a.ts"],
        ["NEW/"],
        ["NEW"],
        ["New/*.ts", ":!zz"],
        [":!zz", "NEW/a.ts", "NEW/deep/c.snap"],
        ["a", "NEW/a.ts"],
        [":(icase)NEW/A.TS"],
        ["NEW/a.ts", ":(icase)NEW/b.snap"],
        [`${accented}/*.ts`.normalize("NFD")],
        [`:(glob)**/${accented}.ts`.normalize("NFD")],
      ].map(async (pathspecs) => {
        await expectAll(made, pathspecs);
      }),
    );
    made = cases.next(made, ({ dir }) => cases.git(dir, "config", "core.precomposeUnicode", "false"));
    await expectAll(made, [`${accented}/*.ts`.normalize("NFD")]);
    await expectAll(made, [`${accented}/*.ts`]);
  });

  it("are applied before renames are paired", async () => {
    const { dir, from } = cases.kept(() => {
      const dir = cases.repo({ "a/x": "one\ntwo\nthree\n", "b/y": "four\nfive\nsix\n" });
      const from = cases.git(dir, "rev-parse", "HEAD");
      mkdirSync(`${dir}/c`);
      renameSync(`${dir}/a/x`, `${dir}/c/x`);
      renameSync(`${dir}/b/y`, `${dir}/a/y`);
      cases.git(dir, "add", "-A");
      return { dir, from };
    });
    const told = async (...pathspecs: string[]) => {
      const options = { from, format: "name-status", renames: true, pathspecs } as const;
      await cases.expectDiff(dir, { ...options, to: INDEX });
      await cases.expectChanges(dir, undefined, { pathspecs, renames: true });
      return cases.expectDiff(dir, options);
    };
    expect(await told("a", "c")).toBe("A\0a/y\0R100\0a/x\0c/x\0");
    expect(await told(":!c")).toBe("D\0a/x\0R100\0b/y\0a/y\0");
    expect(await told(":(glob)*/x")).toBe("R100\0a/x\0c/x\0");
  });

  it("match an unmerged path, one with a conflict's deleted side too", async () => {
    const { dir, from } = cases.kept(() => {
      const { dir, from } = changed(["a/f", "a/g", "b/f"]);
      const id = cases.blob(dir, "x");
      const none = "0".repeat(id.length);
      const lines = ["a/f", "a/g"].map(
        (name, i) => `0 ${none}\t${name}\n100644 ${id} 1\t${name}\n100644 ${id} ${2 + i}\t${name}\n`,
      );
      cases.gitIn(dir, lines.join(""), "update-index", "--index-info");
      return { dir, from };
    });
    await Promise.all(
      [["a/f"], ["*/f"], [":!a/f"], [":(glob)*/g", "b"]].map(async (pathspecs) => {
        await expectAll({ dir, from }, pathspecs);
      }),
    );
  });

  it.skipIf(isWindows)("take a name that holds wildcards as each command of git does", async () => {
    const page = "app/[id]/page.ts";
    const names = [
      page,
      "app/[id]/x.snap",
      "app/[id]/d/y.snap",
      "app/i/page.ts",
      "a*b/x",
      "a*b/y",
      "axb/x",
      "a**b/x",
      "a**b/y",
      "a***/q",
      "a***/z",
      "**/q",
      "**/z",
      "b\\s/x.ts",
      ":c",
    ];
    const made = cases.kept(() => changed(names));
    const trees: [pathspecs: string[], names: string[]][] = [
      [["app/[id]/*.ts"], [page, "app/i/page.ts"]],
      [["app/\\[id]/*.ts"], [page]],
      [["app/[id]"], ["app/[id]/d/y.snap", page, "app/[id]/x.snap"]],
      [[":(literal)app/[id]/page.ts"], [page]],
      [["b\\s/*.ts"], ["b\\s/x.ts"]],
      [["a*b/x"], ["a**b/x", "a*b/x", "a*b/y", "axb/x"]], // git passes over a byte for a star alone
      [["a**b/x"], ["a**b/x", "a*b/x", "axb/x"]],
      [["a***/q"], ["a***/q"]],
      [["**/q"], ["**/q", "a***/q"]],
      [[":(icase)APP/[ID]/*.TS"], [page]], // git folds no letter in brackets
      [["./:c"], [":c"]],
      [[":c", "::c"], []],
    ];
    await Promise.all(
      trees.map(async ([pathspecs, says]) => {
        expect(await expectAll(made, pathspecs), pathspecs.join()).toEqual(says);
      }),
    );
    await Promise.all(
      [
        [":!app/[id]/*.snap"],
        [":(glob,exclude)app/[id]/**"],
        [":!a*b/x"],
        [":!a**b/x"],
        ["**/*q"],
        [":(glob)**/q"],
        ["a**/*"],
        ["a/\\"],
        ["b\\s/\\x.ts"],
        ["app", ":!app/[id]/*.ts"],
      ].map(async (pathspecs) => {
        await expectAll(made, pathspecs);
      }),
    );
    // git lists what its tree side alone leaves out as added
    const options = {
      from: made.from,
      to: INDEX,
      format: "name-status",
      pathspecs: ["app", ":!app/[id]/*.ts"],
    } as const;
    expect(await cases.expectDiff(made.dir, options)).toContain(`A\0${page}\0`);
  });

  it("match what is in a folder that became a file, and the file", async () => {
    const { dir, from } = cases.kept(() => {
      const dir = cases.repo({ "x/y": "1", z: "1", "x.ts": "1" });
      const from = cases.git(dir, "rev-parse", "HEAD");
      rmSync(`${dir}/x`, { recursive: true });
      rmSync(`${dir}/z`);
      cases.puts(dir, { x: "2", "z/x": "2" });
      cases.commit(dir);
      return { dir, from };
    });
    await Promise.all(
      [["x"], ["x/"], ["x/*"], ["z"], ["z/"], [":!x/"], [":(glob)*"], [":(glob)*/*"]].map(async (pathspecs) => {
        await expectAll({ dir, from }, pathspecs);
      }),
    );
  });

  it("ask a sparse index for what is in a folder it holds as one entry, as git does of a full one", async () => {
    const { dir, from } = cases.kept(() => {
      const { dir, from } = changed(["in/a", "out/a", "out/s/b"]);
      cases.git(dir, "checkout", "-q", "-f");
      cases.git(dir, "sparse-checkout", "set", "--cone", "--sparse-index", "in");
      return { dir, from };
    });
    expect(cases.git(dir, "ls-files", "--sparse")).toBe("in/a\nout/");
    const repository = cases.repository(dir);
    for (const [spec, name] of [
      ["out/a", "out/a"],
      [":(glob)**/b", "out/s/b"],
    ] as const) {
      const command = ["diff", "--cached", "--name-only", from, "--", spec];
      expect(cases.git(dir, ...command)).toBe("");
      expect(cases.git(dir, "-c", "index.sparse=false", ...command)).toBe(name);
      const asked = { from, to: INDEX, format: "name-only", pathspecs: [spec] } as const;
      expect(repository.diffSync(asked)?.toString()).toBe(`${name}\0`);
    }
  });

  it.skipIf(isWindows)("lead by an absolute path to a work tree that is /", async () => {
    const { dir, from } = cases.kept(() => {
      const { dir, from } = changed(["x/y", "z"]);
      return { dir, from };
    });
    const env = { ...cases.env, GIT_DIR: `${dir}/.git`, GIT_WORK_TREE: "/" };
    await Promise.all(
      (
        [
          ["/x", "x/y\0"],
          ["/x/", "x/y\0"],
          ["/", "x/y\0z\0"],
          [":(glob)/**", "x/y\0z\0"],
          [":(glob)/*", "z\0"],
          ["/../x", null],
        ] as const
      ).map(async ([spec, names]) => {
        const asked = { from, to: "HEAD", format: "name-only", pathspecs: [spec] } as const;
        expect(await cases.expectDiff(dir, asked, { env }), spec).toBe(names);
      }),
    );
    const named = cases.repository(dir, env).diffSync({ from, to: "HEAD", format: "name-only", pathspecs: ["x"] });
    expect(named?.toString()).toBe("x/y\0");
  });

  it("take a bare repository's trees", async () => {
    const { dir, from } = cases.kept(() => {
      const { dir, from } = changed(["a/f.ts", "b.ts"]);
      cases.git(dir, "clone", "-q", "--bare", ".", `${dir}.git`);
      return { dir, from };
    });
    const options = { from, to: "HEAD", format: "name-only" } as const;
    expect(await cases.expectDiff(`${dir}.git`, { ...options, pathspecs: ["*.ts", ":!b*"] })).toBe("a/f.ts\0");
    expect(await cases.expectDiff(`${dir}.git`, { ...options, pathspecs: [`${dir}/a`] })).toBeNull();
  });

  it("throw beside folders, and where they are no strings", () => {
    const repository = cases.repository(cases.kept(() => changed(["a"])).dir);
    for (const method of ["diffSync", "changesSync", "trackedSync", "untrackedSync"] as const) {
      expect(() => repository[method]({ folders: ["a"], pathspecs: ["a"] })).toThrow(TypeError);
      expect(() => repository[method]({ folders: [], pathspecs: [] })).toThrow(TypeError);
      expect(() => repository[method]({ pathspecs: "a" as unknown as string[] })).toThrow(TypeError);
      expect(() => repository[method]({ pathspecs: [1] as unknown as string[] })).toThrow(TypeError);
      expect(repository[method]({ folders: ["a"], pathspecs: undefined })).toEqual(repository[method]());
    }
  });
});

describe("pathspecs of GitRepository.tracked and untracked", () => {
  it("list what git ls-files lists of the index and of the work tree, in every form", async () => {
    const dir = cases.kept(() => {
      const dir = tree().dir;
      cases.puts(dir, { ".gitignore": "*.log\nig/\n", "ig/a": "", "ig/deep/b": "", "i/c.log": "", "a/b/x.log": "" });
      return dir;
    });
    const lists = [
      [],
      ["*.ts"],
      [":(glob)a/**"],
      [":(glob)**/*.snap", ":(exclude)new"],
      ["a", ":(exclude)a/b"],
      [":(exclude)*.snap"],
      ["a/"],
      ["sub", "nest"],
      ["sub/", "nest/"],
      ["new/*"],
      [":(icase)A/F.TS", ":(icase)NEW/"],
      ["[id*"],
      ["ig", "i"],
      [":(exclude)i"],
      ["x.d/f", "src/sub/"],
      [":(literal)new/*", ":(top)only"],
      [":(top)a//b"], // git ls-files --others fails here, the folder a being there
      [":(prefix:1)a/./f.ts"], // past its prefix git takes the text as it is: `./` matches nothing
    ];
    expect(await cases.expectTracked(dir, { pathspecs: ["*.ts", ":(exclude)src"] })).toEqual(["a/b/g.ts", "a/f.ts"]);
    for (const pathspecs of lists) {
      await cases.expectTracked(dir, { pathspecs });
      await cases.expectUntracked(dir, undefined, { pathspecs });
    }
  });

  it.skipIf(isWindows)(
    "read no tree of a folder a sparse index holds as one entry that they do not reach, as git ls-files",
    async () => {
      const dir = cases.kept(() => {
        const dir = cases.looseRepo({ "w/in/f": "w", "y/g": "y" });
        cases.git(dir, "sparse-checkout", "init", "--cone", "--sparse-index");
        cases.git(dir, "sparse-checkout", "set", "y");
        const tree = cases.git(dir, "rev-parse", "HEAD:w").trim();
        rmSync(join(dir, ".git", "objects", tree.slice(0, 2), tree.slice(2))); // as in a partial clone
        return dir;
      });
      const repository = cases.repository(dir);
      for (const pathspecs of [["y/g"], ["y"]]) {
        const said = await cases.ask(dir, [
          "-c",
          "advice.sparseIndexExpanded=false",
          "ls-files",
          "-z",
          "--",
          ...pathspecs,
        ]);
        expect(said?.toString(), pathspecs.join()).toBe("y/g\0");
        expect(repository.trackedSync({ pathspecs })?.toString(), pathspecs.join()).toBe("y/g\0");
      }
      expect(repository.trackedSync({ folders: ["y"] })?.toString()).toBe("y/g\0");
    },
  );

  it("list an ignored folder unmatched, by the start of a pathspec before its wildcards, as git ls-files does", async () => {
    const dir = cases.keptRepo({ "t/f": "" }, (dir) =>
      cases.puts(dir, { ".gitignore": "ig/\n", "ig/a": "", "t/ig/b": "", "u/ig/c": "", "x.ts": "" }),
    );
    // git asks of an ignored folder only that a pathspec starts as it does or it as one, up to the first wildcard; it
    // enters a tracked folder whatever is asked, and an untracked one any wildcard may lead into
    const told: [pathspecs: string[], ignored: string[]][] = [
      [["ig"], ["ig/"]],
      [["i"], ["ig/"]],
      [["t/x"], []],
      [["x.ts"], []],
      [["t/i*"], ["t/ig/"]],
      [["*.ts"], ["ig/", "t/ig/", "u/ig/"]],
      [["x.ts", ":(exclude)t/ig"], ["t/ig/"]],
      // nor does git enter an untracked folder a pathspec excludes, to find one there
      [["x.ts", ":(exclude)u"], []],
      [["t", ":(exclude)u"], ["t/ig/"]],
    ];
    for (const [pathspecs, ignored] of told) {
      const forms = await cases.expectUntracked(dir, undefined, { pathspecs });
      expect(forms[3], pathspecs.join()).toEqual(ignored);
    }
    // Those that exclude alone leave all the rest, so what is listed unasked
    const [, , , whole] = await cases.expectUntracked(dir);
    expect((await cases.expectUntracked(dir, undefined, { pathspecs: [":(exclude)x.ts"] }))[3]).toEqual(whole);
  });

  it.runIf(gitIs(98))("list an ignored repository in the work tree where they match it, as git ls-files", async () => {
    const dir = cases.keptRepo({ ".gitignore": "ig*/\n", "t/f": "" }, (dir) => {
      cases.puts(dir, { "t/ig/a": "", "t/igs/a": "" });
      for (const nested of ["ig", "igs/in", "t/ig/nest", "t/ignored"]) {
        cases.git(dir, "init", "-q", nested);
      }
    });
    const lists = [
      ["ig"],
      ["ig/"],
      ["ig/x"],
      ["i*"],
      ["igs"],
      ["igs/i"],
      ["igs/in"],
      ["*/in"],
      ["*/in/"],
      ["t"],
      ["t/ig"],
    ];
    const more = [["t/ign*"], ["t/f"], ["*.ts"], [":(glob)**/nest"], [".", ":(exclude)ig"], [".", ":(exclude)*/in"]];
    for (const pathspecs of [...lists, ...more]) {
      await cases.expectUntracked(dir, undefined, { pathspecs });
    }
    for (const folders of [
      ["ig"],
      ["ig/x"],
      ["igs"],
      ["t/ig"],
      ["t/f"],
      ["ig", "ig/w"],
      ["ig/", "ig/w"],
      ["t/ig/nest", "t/ig/nest/w/x"],
    ]) {
      await cases.expectUntracked(dir, folders);
    }
    // of the ignored files, one by one
    const [, , files] = await cases.expectUntracked(dir, undefined, { pathspecs: ["t/ig", "ig"] });
    expect(files).toEqual(["ig/", "t/ig/a", "t/ig/nest/"]);
  });
});
