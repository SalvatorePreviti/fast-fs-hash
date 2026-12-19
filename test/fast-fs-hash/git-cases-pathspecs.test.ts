import { mkdirSync, renameSync, rmSync, symlinkSync } from "node:fs";

import { afterAll, describe, expect, it } from "vite-plus/test";

import { GitCases, INDEX } from "./_git-cases";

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
  const says = await cases.expectDiff(dir, { from, to: "HEAD", format, pathspecs }, { env });
  await cases.expectDiff(dir, { from, to: INDEX, format, pathspecs }, { env });
  await cases.expectDiff(dir, { from, format, untracked: true, pathspecs }, { env });
  await cases.expectChanges(dir, undefined, { env, pathspecs });
  return (says ?? "null").split("\0").filter((_, i) => i % 2 === 1);
}

describe("pathspecs of GitRepository.changes and diff", () => {
  it("are read and matched as git does, in every form", async () => {
    const made = tree();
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
      [[":(prefix:2,icase)a/F.TS"], ["a/f.ts"]],
      [[":(prefix:2,icase)A/F.TS"], []],
      [
        [":(prefix:-1)a//f.ts", ":(prefix:)a-b"],
        ["a-b", "a/f.ts"],
      ],
      [["[[:upper:]]*"], ["Readme"]],
      [["[[:bad:]]*", "a[", "a/\\"], []],
      [["*.d"], ["top.d"]],
    ];
    for (const [pathspecs, names] of told) {
      expect(await expectAll(made, pathspecs), pathspecs.join(" ")).toEqual(names);
    }
  });

  it("have git status open an untracked folder or tell it as one entry, as each matches it", async () => {
    const made = tree();
    for (const pathspecs of [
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
    ]) {
      await expectAll(made, pathspecs);
    }
    const of = (pathspecs: string[]) => cases.expectChanges(made.dir, undefined, { pathspecs });
    expect(await of(["new", "new/b*"])).toEqual([
      "?? new/a.ts",
      "?? new/b.snap",
      "?? new/deep/c.snap",
      "?? new/nest3/",
    ]);
  });

  it("take a submodule, or a repository of its own, by its name alone, with and without a slash", async () => {
    const made = tree();
    for (const name of ["sub", "nest", "new/nest3"]) {
      const last = name.slice(-3);
      for (const asked of [name, `${name}/`, `${name}/f`, `*${last}`, `*${last}/`, `*${last}*`, `${name}/*`]) {
        await expectAll(made, [asked]);
        await expectAll(made, [`:!${asked}`]);
      }
    }
  });

  it("take a submodule the index no longer has, or has as a file, as the index has it", async () => {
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
    for (const name of ["gone", "file", "moved"]) {
      for (const asked of [name, `${name}/`, `${name}/*`, `*${name.slice(1)}/`, `:(icase)${name.toUpperCase()}/`]) {
        await expectAll({ dir, from: "HEAD" }, [asked]);
        await expectAll({ dir, from: "HEAD~" }, [asked]);
        await expectAll({ dir, from: "HEAD" }, [
          ".",
          asked.replace(/^(?::\()?/, (open) => (open ? ":(exclude," : ":!")),
        ]);
      }
    }
    const options = { to: INDEX, format: "name-status", pathspecs: [":!file/"] } as const;
    // git diff leaves out the tree's side too, git status only a pair by the index's
    expect(await cases.expectDiff(dir, options)).toBe("A\0file\0D\0gone\0M\0moved\0");
    expect(await cases.expectChanges(dir, undefined, { pathspecs: [":!file/"] })).toContain("T  file");
  });

  it("are refused where git fails, and for what is not covered", async () => {
    const made = tree();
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
      [":(prefix:9)a"],
      [":(attr:)a"],
      ...Array.from("\"#%&',-;<=>@_`~", (mark) => [`:${mark}a`]),
    ];
    for (const pathspecs of bad) {
      expect(await expectAll(made, pathspecs), pathspecs.join()).toEqual([]);
      expect(cases.failure).not.toBe("");
    }
    const repository = cases.repository(made.dir);
    for (const pathspecs of [[":(attr:x)a"], [":(attr:x,exclude)a"], [":(prefix:2)*/f.ts"], ["a\0"]]) {
      expect([repository.diffSync({ pathspecs }), repository.changesSync({ pathspecs })]).toEqual([null, null]);
    }
  });

  it("that git leaves with an empty part end git status alone, where a folder lies on their way", async () => {
    const made = tree();
    for (const pathspecs of [
      [":(top)a//b"],
      [":(top)new//a.ts"],
      [":(top)gone//b"],
      [":(top)/"],
      [":(top)/a/f"],
      [":/a/./nd/q.ts"],
    ]) {
      await expectAll(made, pathspecs);
    }
    const repository = cases.repository(made.dir);
    expect(repository.changesSync({ pathspecs: [":(top)a//b"] })).toBeNull();
    expect(repository.changesSync({ pathspecs: [":(top)a//b"], untracked: "no" })?.toString()).toBe("");
    expect(repository.diffSync({ pathspecs: [":(top)a//b"] })?.toString()).toBe("");
  });

  it("are read as GIT_*_PATHSPECS have git read them", async () => {
    const made = tree();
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
    for (const [set, names] of rows) {
      const env = { ...cases.env, ...set };
      expect(await expectAll(made, ["*.ts"], env), JSON.stringify(set)).toEqual(names);
      for (const pathspecs of [["A"], [":(glob)**/*.ts"], [":(literal)a"], [":!A"], ["./a/../src"], []]) {
        await expectAll(made, pathspecs, env);
      }
    }
  });

  it("lead to the work tree from anywhere, by an absolute path", async () => {
    const made = tree();
    symlinkSync(made.dir, `${made.dir}-by`, "junction");
    symlinkSync(`${made.dir}/a`, `${made.dir}-in`, "junction");
    for (const top of [made.dir, `${made.dir}-by`, `${made.dir}/a/../`]) {
      expect(await expectAll(made, [`${top}/a/b/`, `:(glob)${top}/*/x.ts`])).toEqual([
        "a/b/g.ts",
        "a/b/h.snap",
        "src/x.ts",
      ]);
    }
    expect(await expectAll(made, [made.dir])).toEqual([...NAMES].sort());
    expect(await expectAll(made, [`:(top)${made.dir}/a`])).toEqual([]);
    expect(await expectAll(made, [`${made.dir}-in/f.ts`])).toEqual([]);
    expect(cases.failure).not.toBe("");
  });

  it("name an untracked folder as the disk finds it, in other letters or with its accents apart", async () => {
    const made = tree();
    const accented = String.fromCharCode(0xe9);
    cases.puts(made.dir, { [`${accented}/${accented}.ts`]: "" });
    for (const pathspecs of [
      ["NEW/a.ts"],
      ["NEW/"],
      ["NEW"],
      ["New/*.ts", ":!zz"],
      [":!zz", "NEW/a.ts", "NEW/deep/c.snap"],
      ["a", "NEW/a.ts"],
      [":(icase)NEW/A.TS"],
      ["NEW/a.ts", ":(icase)NEW/b.snap"],
      [":(prefix:4,icase)NEW/A.TS"],
      [`${accented}/*.ts`.normalize("NFD")],
      [`:(glob)**/${accented}.ts`.normalize("NFD")],
    ]) {
      await expectAll(made, pathspecs);
    }
    cases.git(made.dir, "config", "core.precomposeUnicode", "false");
    await expectAll(made, [`${accented}/*.ts`.normalize("NFD")]);
    await expectAll(made, [`${accented}/*.ts`]);
  });

  it("are applied before renames are paired", async () => {
    const dir = cases.repo({ "a/x": "one\ntwo\nthree\n", "b/y": "four\nfive\nsix\n" });
    const from = cases.git(dir, "rev-parse", "HEAD");
    mkdirSync(`${dir}/c`);
    renameSync(`${dir}/a/x`, `${dir}/c/x`);
    renameSync(`${dir}/b/y`, `${dir}/a/y`);
    cases.git(dir, "add", "-A");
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
    const { dir, from } = changed(["a/f", "a/g", "b/f"]);
    const id = cases.blob(dir, "x");
    const none = "0".repeat(id.length);
    const lines = ["a/f", "a/g"].map(
      (name, i) => `0 ${none}\t${name}\n100644 ${id} 1\t${name}\n100644 ${id} ${2 + i}\t${name}\n`,
    );
    cases.gitIn(dir, lines.join(""), "update-index", "--index-info");
    for (const pathspecs of [["a/f"], ["*/f"], [":!a/f"], [":(glob)*/g", "b"]]) {
      await expectAll({ dir, from }, pathspecs);
    }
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
      "b\\s/x.ts",
      ":c",
    ];
    const made = changed(names);
    const trees: [pathspecs: string[], names: string[]][] = [
      [["app/[id]/*.ts"], [page, "app/i/page.ts"]],
      [["app/\\[id]/*.ts"], [page]],
      [["app/[id]"], ["app/[id]/d/y.snap", page, "app/[id]/x.snap"]],
      [[":(literal)app/[id]/page.ts"], [page]],
      [["b\\s/*.ts"], ["b\\s/x.ts"]],
      [["a*b/x"], ["a*b/x", "a*b/y", "axb/x"]], // git passes over a byte for the star
      [[":(icase)APP/[ID]/*.TS"], [page]], // git folds no letter in brackets
      [["./:c"], [":c"]],
      [[":c", "::c"], []],
    ];
    for (const [pathspecs, says] of trees) {
      expect(await expectAll(made, pathspecs), pathspecs.join()).toEqual(says);
    }
    for (const pathspecs of [
      [":!app/[id]/*.snap"],
      [":(glob,exclude)app/[id]/**"],
      [":!a*b/x"],
      ["app", ":!app/[id]/*.ts"],
    ]) {
      await expectAll(made, pathspecs);
    }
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
    const dir = cases.repo({ "x/y": "1", z: "1", "x.ts": "1" });
    const from = cases.git(dir, "rev-parse", "HEAD");
    rmSync(`${dir}/x`, { recursive: true });
    rmSync(`${dir}/z`);
    cases.puts(dir, { x: "2", "z/x": "2" });
    cases.commit(dir);
    for (const pathspecs of [["x"], ["x/"], ["x/*"], ["z"], ["z/"], [":!x/"], [":(glob)*"], [":(glob)*/*"]]) {
      await expectAll({ dir, from }, pathspecs);
    }
  });

  it("take a bare repository's trees", async () => {
    const { dir, from } = changed(["a/f.ts", "b.ts"]);
    cases.git(dir, "clone", "-q", "--bare", ".", `${dir}.git`);
    const options = { from, to: "HEAD", format: "name-only" } as const;
    expect(await cases.expectDiff(`${dir}.git`, { ...options, pathspecs: ["*.ts", ":!b*"] })).toBe("a/f.ts\0");
    expect(await cases.expectDiff(`${dir}.git`, { ...options, pathspecs: [`${dir}/a`] })).toBeNull();
  });

  it("throw beside folders, and where they are no strings", () => {
    const repository = cases.repository(changed(["a"]).dir);
    for (const method of ["diffSync", "changesSync"] as const) {
      expect(() => repository[method]({ folders: ["a"], pathspecs: ["a"] })).toThrow(TypeError);
      expect(() => repository[method]({ folders: [], pathspecs: [] })).toThrow(TypeError);
      expect(() => repository[method]({ pathspecs: "a" as unknown as string[] })).toThrow(TypeError);
      expect(() => repository[method]({ pathspecs: [1] as unknown as string[] })).toThrow(TypeError);
      expect(repository[method]({ folders: ["a"], pathspecs: undefined })).toEqual(repository[method]());
    }
  });
});
