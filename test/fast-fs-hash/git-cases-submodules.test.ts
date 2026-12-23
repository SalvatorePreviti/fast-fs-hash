import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

import type { GitDiffFormat, GitFileStatus } from "fast-fs-hash";
import { GitRepositoryDamagedError } from "fast-fs-hash";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";

const cases = new GitCases("git-cases-submodules");
const isWindows = process.platform === "win32";

afterAll(() => cases.clean());

const remove = (path: string) => rmSync(path, { recursive: true, force: true });
const fifo = (path: string, mode = "644") => execFileSync("mkfifo", ["-m", mode, path]);
/** The objects in one pack, no folder for each. */
const FETCH = ["-c", "fetch.unpackLimit=1", "fetch", "-q"];
const commitIn = (dir: string) => cases.git(dir, "commit", "-q", "--allow-empty", "-am", "x");

/** A repository whose submodules, one per name, are each at a commit of their own of the file `f`. */
function withSubmodules(names: readonly string[], ...format: string[]): string {
  const one = cases.repo({ f: "1\n" }, ...format);
  // Empty, and git goes without them: each state of a copy is looked at folder by folder
  ["info", "objects/info", "refs/tags"].forEach((name) => remove(`${one}/.git/${name}`));
  const dir = cases.init(...format);
  cases.puts(dir, { a: "1\n" });
  for (const name of names) {
    cpSync(one, `${dir}/${name}`, { recursive: true });
  }
  cases.commit(dir);
  return dir;
}

/** {@link withSubmodules} of one, `s`, for the rows that only read it, or make their own of a copy. */
const withOne = () => cases.shared("with s", () => withSubmodules(["s"]));

/** The submodule at `path` made a repository of no commit, its files kept. */
function unborn(path: string, ...format: string[]): void {
  remove(`${path}/.git`);
  cases.git(path, "init", "-q", ...format);
}

/** `name` in conflict in the index, the mode and the id of each of its `stages`, 1 to 3, where it has one. */
function conflict(dir: string, name: string, stages: readonly (readonly [mode: string, oid: string] | null)[]): void {
  const lines = stages.map((stage, i) => (stage ? `${stage[0]} ${stage[1]} ${i + 1}\t${name}\n` : ""));
  cases.gitIn(dir, `0 ${"0".repeat(40)}\t${name}\n${lines.join("")}`, "update-index", "--index-info");
}

/** Writes the config of `dir`, a copy, as it is now with `more` at its end. */
function configOf(dir: string): (more: string) => void {
  const own = readFileSync(`${dir}/.git/config`, "utf8");
  return (more) => writeFileSync(`${dir}/.git/config`, own + more);
}

const ignoring = (value: string) => `[diff]\n\tignoreSubmodules = ${value}\n`;

async function expectDiffs(dir: string, formats: readonly GitDiffFormat[] = ["raw", "numstat", "hunks"]) {
  const says: (string | null)[] = [];
  for (const format of formats) {
    says.push(await cases.expectDiff(dir, { format }));
  }
  await cases.expectDiff(dir, { format: "patch" });
  return says;
}

describe("GitRepository: a submodule's own entry", () => {
  it("with an untracked file in it is no change to the mode that looks for none, from a folder below the top too", async () => {
    const dir = cases.kept(() => {
      const dir = withSubmodules(["sub"]);
      cases.puts(dir, { "below/f": "1\n", "sub/n": "1\n" });
      return dir;
    });
    for (const from of [dir, `${dir}/below`]) {
      expect(await cases.expectChanges(from)).toEqual([" M sub", "?? below/f"]);
    }
  });

  it.each(BOTH_FORMATS)("is told in each state, with a commit in it and without, in %s", async (_, format) => {
    const states: Record<string, GitFileStatus> = {
      "in/clean": "clean",
      "in/dirty": "modified",
      "in/emptied": "clean",
      "in/file": "modified",
      "in/gone": "deleted",
      "in/moved": "modified",
      "in/new": "modified",
      "in/plain": "clean",
      "in/unborn": "clean",
      "in/unborn-new": "modified",
      "in/unborn-staged": "modified",
      unchecked: "clean",
    };
    const dir = cases.kept(() => {
      const dir = withSubmodules(Object.keys(states), ...format);
      cases.git(dir, "update-index", "--assume-unchanged", "unchecked");
      commitIn(`${dir}/in/moved`);
      commitIn(`${dir}/unchecked`);
      cases.puts(dir, { "in/dirty/f": "2\n", "in/new/n": "1\n", "in/moved/f": "2\n" });
      for (const name of ["emptied", "file", "gone", "plain/.git"]) {
        remove(`${dir}/in/${name}`);
      }
      mkdirSync(`${dir}/in/emptied`);
      cases.puts(dir, { "in/file": "1\n" });
      for (const name of ["unborn", "unborn-new", "unborn-staged"]) {
        unborn(`${dir}/in/${name}`, ...format);
      }
      remove(`${dir}/in/unborn/f`);
      cases.git(`${dir}/in/unborn-staged`, "add", "f");
      return dir;
    });

    await cases.expectStates(dir, states);
    // Named as a folder, `x/`, a submodule is the same entry
    const slashed = Object.keys(states).map((name) => `${name}/`);
    const named = ["diff", "--ignore-submodules=none", "--name-status", "--"];
    const listed = await cases.ask(dir, named); // not by git(), which may write to the index of each submodule
    expect(listed?.toString()).toContain("in/dirty");
    expect(await cases.ask(dir, [...named, ...slashed])).toEqual(listed);
    const paths = slashed.map((name) => `${dir}/${name}`);
    expect(cases.repository(dir).statusSync(paths)).toEqual(Object.values(states));
    expect(await cases.expectChanges(dir)).toEqual([
      " M in/dirty",
      " T in/file",
      " D in/gone",
      " M in/moved",
      " M in/new",
      " M in/unborn-new",
      " M in/unborn-staged",
    ]);
    await expectDiffs(dir);
    await cases.expectDiff(dir, { format: "raw", renames: true });
  });

  it.skipIf(isWindows)("is another type where a FIFO is, as where a file is", async () => {
    const dir = cases.kept(() => {
      const dir = withSubmodules(["s", "t"]);
      remove(`${dir}/s`);
      remove(`${dir}/t`);
      fifo(`${dir}/s`);
      fifo(`${dir}/t`, "755");
      return dir;
    });
    await cases.expectStates(dir, { s: "modified", t: "modified" });
    expect(await cases.expectChanges(dir)).toEqual([" T s", " T t"]);
    const [raw, counts] = await expectDiffs(dir);
    expect(raw).toContain("100755");
    expect(counts).toBeNull(); // git cannot hash it
  });

  it.skipIf(isWindows).each<[string, (dir: string) => void, Record<string, string[] | null>, string | null]>([
    ["the index's", () => {}, { none: null, untracked: null, dirty: [" T s"], all: [] }, "T\0s"],
    [
      "one git add -N put there",
      (dir) => {
        cases.git(dir, "rm", "-q", "--cached", "s");
        cases.git(dir, "commit", "-qm", "m");
        cases.git(dir, "add", "-N", "s");
      },
      { none: [" A s"], untracked: [" A s"], dirty: [" A s"], all: [" A s"] },
      "A\0s",
    ],
    [
      "an unmerged one",
      (dir) => {
        const stage = ["160000", cases.git(`${dir}/s`, "rev-parse", "HEAD")] as const;
        conflict(dir, "s", [stage, stage, stage]);
      },
      { none: null, untracked: null, dirty: ["UU s"], all: ["UU s"] },
      "T\0s",
    ],
  ])("has no answer where a link is in its place and git looks inside: %s", async (_, change, entries, listed) => {
    const made = cases.next(withOne(), (dir) => {
      change(dir);
      remove(`${dir}/s`);
      symlinkSync("a", `${dir}/s`);
    });
    const dir = cases.copied(made);
    const configure = configOf(dir);
    for (const [ignore, left] of Object.entries(entries)) {
      configure(ignoring(ignore));
      expect(await cases.keepAnswers(() => cases.expectChanges(dir)), ignore).toEqual(left ?? []);
      expect(cases.repository(dir).changesSync() === null, ignore).toBe(left === null);
    }
    expect(await cases.keepAnswers(() => expectDiffs(dir))).toEqual([
      expect.stringContaining(listed!),
      expect.stringContaining("\ts\0"),
      null,
    ]);
  });

  it.skipIf(isWindows)("is not checked out where its .git is neither a file nor a folder", async () => {
    const dir = cases.next(withOne(), (dir) => {
      remove(`${dir}/s/.git`);
      fifo(`${dir}/s/.git`);
      cases.puts(dir, { "s/f": "2\n" });
    });
    await cases.expectStates(dir, { s: "clean" });
    expect(await cases.expectChanges(dir)).toEqual([]);
    expect(cases.repository(dir).changesSync()).not.toBeNull();
    expect(await expectDiffs(dir)).toEqual(["", "", ""]);
  });

  it.each<[string, (dir: string) => void]>([
    ["a config git refuses", (dir) => cases.git(`${dir}/s`, "config", "status.showUntrackedFiles", "x")],
    ["a .gitmodules git refuses", (dir) => cases.puts(dir, { ".gitmodules": "<<<\n" })],
    [
      "a .git leading nowhere",
      (dir) => {
        remove(`${dir}/s/.git`);
        cases.puts(dir, { "s/.git": "gitdir: ../none\n" });
      },
    ],
  ])("has git fail, unmerged, by our side's alone: %s", async (what, change) => {
    const stage = ["160000", cases.git(`${withOne()}/s`, "rev-parse", "HEAD")] as const;
    let dir = cases.next(withOne(), (dir) => conflict(dir, "s", [stage, stage, stage]));
    const listed = async () => {
      const entries = await cases.expectChanges(dir, ["s"]);
      return cases.repository(dir).changesSync({ folders: ["s"] }) && entries;
    };
    expect(await listed()).toEqual(["UU s"]);
    await cases.expectStates(dir, { s: "unmerged" });
    dir = cases.next(dir, change);
    expect(await listed()).toBeNull();
    const failed = !what.startsWith("a .gitmodules"); // which git diff, told what to ignore, does not read
    expect(await cases.states(dir, ["s"])).toEqual(failed ? null : ["unmerged"]);
    expect(cases.repository(dir).statusSync([`${dir}/s`])).toEqual([failed ? "unknown" : "unmerged"]);
    dir = cases.next(dir, (dir) => conflict(dir, "s", [stage, null, stage]));
    expect(await listed()).toEqual(["DU s"]);
    await cases.expectStates(dir, { s: "unmerged" });
  });

  it.each([true, false])("is one kind of a name unmerged that is a file too, core.ignoreCase %s", async (fold) => {
    const {
      dir: made,
      stages,
      file,
    } = cases.shared("unmerged beside what is there", () => {
      const dir = cases.repo({ a: "1\n" });
      const file = cases.git(dir, "rev-parse", "HEAD:a");
      const [ours, link] = [["100644", file] as const, ["160000", cases.git(dir, "rev-parse", "HEAD")] as const];
      const stages = [
        [ours, ours, link],
        [ours, link, ours],
        [link, ours, ours],
        [null, link, ours],
      ];
      for (const [i, each] of stages.entries()) {
        conflict(dir, "s", each); // in place of the one before
        cpSync(`${dir}/.git/index`, `${dir}/.git/index-${i}`);
      }
      cases.puts(`${dir}-there`, { file: "1\n", "folder/f": "1\n", "repository/f": "1\n" });
      cases.git(`${dir}-there/repository`, "init", "-q");
      cases.commit(`${dir}-there/repository`);
      return { dir, stages, file };
    });
    const dir = cases.copied(made);
    configOf(dir)(`[core]\n\tignoreCase = ${fold}\n`);
    for (const [i, each] of stages.entries()) {
      writeFileSync(`${dir}/.git/index`, readFileSync(`${dir}/.git/index-${i}`));
      for (const there of ["file", "folder", "repository"]) {
        renameSync(`${dir}-there/${there}`, `${dir}/s`);
        // Where it folds case git goes by the last stage: a folder is a file's, entered, or a submodule's
        const entered = fold && there === "folder" && each[2]![1] === file;
        const entries = [each[0] ? "UU s" : "AA s", ...(entered ? ["?? s/f"] : [])];
        await cases.keepAnswers(async () => {
          expect(await cases.expectChanges(dir), there).toEqual(entries);
          await cases.expectUntracked(dir);
        });
        renameSync(`${dir}/s`, `${dir}-there/${there}`);
      }
    }
  });

  it("has the line a change inside it makes of its commit, its hunk unless git lists the commits", async () => {
    let dir = cases.next(withOne(), (dir) => cases.puts(dir, { "s/f": "2\n" }));
    expect(await cases.expectDiff(dir, { format: "hunks" })).toBe("M\0s\0@@ -1 +1 @@\n");
    const id = cases.git(`${dir}/s`, "rev-parse", "HEAD");
    const lines = `@@ -1 +1 @@\n-Subproject commit ${id}\n+Subproject commit ${id}-dirty\n`;
    const patch = `diff --git a/s b/s\n--- a/s\n+++ b/s\n${lines}`;
    expect(await cases.expectDiff(dir, { format: "patch" })).toBe(patch);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "diff.submodule", "log");
    });
    expect(await cases.expectDiff(dir, { format: "hunks" })).toBe("M\0s\0");
    expect(await cases.expectDiff(dir, { format: "patch" })).toBe(patch);
  });

  it.runIf(gitIs(56))(
    "is compared by its own refs, whatever GIT_REFERENCE_BACKEND names for a git started in it",
    async () => {
      const names = ["clean", "dirty", "moved"];
      const apart = cases.kept(() => {
        const dir = withSubmodules(names);
        const other = cases.repo({ f: "other\n" });
        cases.puts(dir, { "dirty/f": "2\n" });
        commitIn(`${dir}/moved`);
        cases.git(dir, ...FETCH, other, "main");
        return { dir, other };
      });
      const fetched = cases.next(apart, ({ dir, other }) => {
        for (const name of names) {
          cases.git(`${dir}/${name}`, ...FETCH, dir, "main"); // now a git there finds the commit of that HEAD
          cases.git(`${dir}/${name}`, ...FETCH, other, "main");
        }
      });
      for (const { dir, other } of [cases.copied(apart), cases.copied(fetched)]) {
        const configure = configOf(dir);
        const paths = names.map((name) => `${dir}/${name}`);
        // Each config with every folder: git's answers in a state of the copy are kept at once
        for (const ignore of [undefined, "none", "dirty", "all"]) {
          configure(ignore === undefined ? "" : ignoring(ignore));
          await cases.keepAnswers(async () => {
            for (const folder of ["", "://", `://${dir}/.git`, `://${other}/.git`]) {
              const env = { ...cases.env, GIT_REFERENCE_BACKEND: `files${folder}` };
              for (const format of ["raw", "numstat"] as const) {
                await cases.expectDiff(dir, { format }, { env });
              }
              const changes = await cases.expectChanges(dir, undefined, { env });
              if (ignore === "dirty") {
                const within = changes.filter((change) => change[1] !== " "); // against what is checked out there
                expect(within, folder).toEqual([expect.stringMatching(/^.M moved$/)]);
              }
              if (ignore === undefined) {
                const states = await Promise.all(
                  names.map(async (name) => {
                    const args = ["diff", "--ignore-submodules=none", "--name-only", "--", name];
                    const said = await cases.ask(dir, args, env);
                    return said && (said.length === 0 ? "clean" : "modified");
                  }),
                );
                const ours = cases.repository(dir, env).statusSync(paths);
                expect(ours, folder).toEqual(states.map((state) => state ?? "unknown"));
              }
            }
          });
        }
      }
    },
  );

  it.skipIf(isWindows)(
    "is read by the git the superproject's PATH finds, in a folder relative to where that is asked",
    async () => {
      const dir = cases.next(withOne(), (dir) => {
        cases.puts(dir, {
          "s/n": "1\n",
          "etc/gitconfig": `[core]\n\texcludesFile = ${dir}/etc/ignore\n`,
          "etc/ignore": "n\n",
        });
        cases.puts(dir, { "bin/git": "\u{7f}ELF" });
        chmodSync(`${dir}/bin/git`, 0o755);
      });
      const env = { ...cases.env, GIT_CONFIG_NOSYSTEM: undefined, PATH: "bin" };
      const says = await cases.states(dir, ["s"], false, {
        ...cases.env,
        GIT_CONFIG_NOSYSTEM: undefined,
        GIT_CONFIG_SYSTEM: `${dir}/etc/gitconfig`,
      });
      expect(says).toEqual(["clean"]);
      expect(cases.repository(dir, env).statusSync([`${dir}/s`])).toEqual(says);
    },
  );

  it("is told by its commit alone where git does not look inside, and not at all where that fails, throwing GitRepositoryDamagedError for an index of its own that does not parse", async () => {
    const dir = cases.copied(cases.next(withOne(), (dir) => void commitIn(`${dir}/s`)));
    const configure = configOf(dir);
    const config = readFileSync(`${dir}/s/.git/config`, "utf8");
    const index = readFileSync(`${dir}/s/.git/index`);
    const states = () => cases.keepAnswers(() => cases.states(dir, ["s"]));
    const status = (): GitFileStatus => cases.repository(dir).statusSync([`${dir}/s`])[0]!;

    // an index of its own that does not parse: git tells by the commit alone for two formats, and fails for the third,
    // where our answer is that the repository is damaged
    writeFileSync(`${dir}/s/.git/index`, "no index");
    const raw = await cases.keepAnswers(() => cases.diff(dir, { format: "raw" }));
    expect(raw).toEqual(expect.stringContaining("M\0s"));
    expect(await cases.keepAnswers(() => cases.diff(dir, { format: "numstat" }))).toBe("1\t1\ts\0");
    expect(await cases.keepAnswers(() => cases.diff(dir, { format: "hunks" }))).toBeNull();
    expect(() => cases.repository(dir).diffSync({ format: "hunks" })).toThrow(
      expect.objectContaining({
        code: "EDAMAGED",
        path: `${dir}/s/.git/index`,
        object: null,
      }),
    );
    await expect(cases.repository(dir).diff({ format: "hunks" })).rejects.toBeInstanceOf(GitRepositoryDamagedError);
    // ours looks inside for every format, status and changes too: damaged
    // ours tells raw, numstat and the state by the commit as git does; the changes look inside: damaged
    expect(cases.repository(dir).diffSync({ format: "raw" })?.toString()).toBe(raw);
    expect(cases.repository(dir).diffSync({ format: "numstat" })?.toString()).toBe("1\t1\ts\0");
    expect(status()).toBe("modified");
    expect(() => cases.repository(dir).changesSync()).toThrow(GitRepositoryDamagedError);
    configure(ignoring("dirty"));
    expect(await cases.keepAnswers(() => cases.expectChanges(dir))).toEqual([" M s"]);

    writeFileSync(`${dir}/s/.git/index`, index);
    writeFileSync(`${dir}/s/.git/config`, `${config}<<<\n`);
    expect(await cases.keepAnswers(() => expectDiffs(dir))).toEqual([null, null, null]);
    expect([await states(), status()]).toEqual([null, "unknown"]);

    for (const leftover of ["gitdir: ../none\n", "text\n", ""]) {
      remove(`${dir}/s/.git`);
      writeFileSync(`${dir}/s/.git`, leftover);
      expect(await cases.keepAnswers(() => expectDiffs(dir))).toEqual([null, null, null]);
      expect([await states(), status()]).toEqual([null, "unknown"]);
      expect(await cases.keepAnswers(() => cases.expectChanges(dir))).toEqual([]);
      expect(cases.repository(dir).changesSync()?.toString()).toBe("");
      configure(ignoring("untracked"));
      await cases.keepAnswers(() => cases.expectChanges(dir));
      expect(cases.repository(dir).changesSync()).toBeNull();
      configure(ignoring("dirty"));
    }
  });

  it("is what is there now where git add -N put it in the index", async () => {
    const states: Record<string, GitFileStatus> = {
      badgit: "added",
      dirty: "added",
      file: "added",
      gone: "deleted",
      same: "added",
      ...(isWindows ? {} : { pipe: "added" as const }),
    };
    const added = cases.kept(() => {
      const dir = withSubmodules([]);
      const one = cases.repo({ f: "1\n" });
      for (const name of Object.keys(states)) {
        cpSync(one, `${dir}/${name}`, { recursive: true });
      }
      cases.git(dir, "add", "-N", ...Object.keys(states));
      cases.puts(dir, { "dirty/f": "2\n" });
      remove(`${dir}/badgit/.git`);
      cases.puts(dir, { "badgit/.git": "text\n" });
      for (const name of ["file", "gone", "pipe"]) {
        remove(`${dir}/${name}`);
      }
      cases.puts(dir, { file: "1\n" });
      return dir;
    });
    const dir = cases.copied(added);
    if (!isWindows) {
      fifo(`${dir}/pipe`); // no copy may have one
    }
    const entries = [" A badgit", " A dirty", " A file", " D gone", ...(isWindows ? [] : [" A pipe"]), " A same"];
    await cases.keepAnswers(async () => {
      await cases.expectStates(dir, states);
      expect(await cases.expectChanges(dir)).toEqual(entries);
      await cases.expectDiff(dir, { format: "raw" });
    });
    configOf(dir)(ignoring("all"));
    const left = await cases.keepAnswers(() => cases.expectChanges(dir));
    expect(left).toEqual([" A file", ...(isWindows ? [] : [" A pipe"])]);
  });

  it("is compared with its first stage where it is unmerged", async () => {
    const names = ["ours", "theirs", "ours-dirty", "both-new", "gone", "file"];
    const dir = cases.kept(() => {
      const dir = withSubmodules(names);
      for (const name of names) {
        const path = `${dir}/${name}`;
        const first = cases.git(path, "rev-parse", "HEAD");
        const second = commitIn(path) + cases.git(path, "rev-parse", "HEAD");
        const stages = name === "both-new" ? [null, second, first] : [first, first, second];
        conflict(
          dir,
          name,
          stages.map((oid) => (oid === null ? null : ["160000", oid])),
        );
        if (name.startsWith("ours")) {
          cases.git(path, "reset", "-q", "--hard", first);
        }
      }
      cases.puts(dir, { "ours-dirty/f": "2\n" });
      remove(`${dir}/gone`);
      remove(`${dir}/file`);
      cases.puts(dir, { file: "1\n" });
      return dir;
    });

    const [raw] = await expectDiffs(dir);
    expect(raw!.match(/[A-Z]\0[^\0]+/g)).toEqual(["M\0both-new", "T\0file", "D\0gone", "M\0ours-dirty", "M\0theirs"]);
    expect(await cases.expectChanges(dir)).toHaveLength(names.length);
  });

  it.skipIf(process.platform !== "darwin")("is found where the disk spells its folder otherwise", async () => {
    const dir = cases.kept(() => {
      const dir = withSubmodules(["Sub", "Moved"]);
      commitIn(`${dir}/Moved`);
      renameSync(`${dir}/Sub`, `${dir}/sub`);
      renameSync(`${dir}/Moved`, `${dir}/moved`);
      cases.puts(dir, { "sub/f": "2\n" });
      return dir;
    });
    expect(await cases.expectChanges(dir)).toEqual([" M Moved", " M Sub"]);
    await cases.expectStates(dir, { Sub: "modified", Moved: "modified" });
    await expectDiffs(dir);
  });
});

describe("GitRepository.changes: what git passes over of a submodule", () => {
  const NAMES = ["clean", "dirty", "file", "gone", "moved", "new", "outer", "staged", "unborn"];
  const MODULES = NAMES.map((name) => `[submodule "${name}"]\n\tpath = ${name}\n`).join("");
  const ALL = [" M dirty", " T file", " D gone", " M moved", " M new", " M outer", "M  staged", " M unborn"];
  let dir: string; // for each row to write its files in
  let configure: (more: string) => void;

  const ignore = (value: string) => NAMES.map((name) => `[submodule "${name}"]\n\tignore = ${value}\n`).join("");

  /** git's entries with these files, .gitmodules' own left out; null where it fails. */
  const listed = async (own: string, modules: string | null, env?: Record<string, string>) => {
    configure(own);
    remove(`${dir}/.gitmodules`);
    if (modules !== null) {
      writeFileSync(`${dir}/.gitmodules`, modules);
    }
    const asked = { env: { ...cases.env, ...env } };
    const entries = await cases.keepAnswers(() => cases.expectChanges(dir, undefined, asked));
    const ours = cases.repository(dir, asked.env).changesSync({ untracked: "all" });
    return ours && entries.filter((entry) => !entry.endsWith(".gitmodules"));
  };

  beforeAll(() => {
    const made = cases.shared("passed over", () => {
      const dir = withSubmodules(NAMES);
      cpSync(`${dir}/clean`, `${dir}/outer/in`, { recursive: true });
      cases.commit(`${dir}/outer`);
      cases.puts(dir, { ".gitmodules": MODULES });
      cases.commit(dir);
      commitIn(`${dir}/moved`);
      commitIn(`${dir}/staged`);
      cases.git(dir, "add", "staged");
      remove(`${dir}/file`);
      remove(`${dir}/gone`);
      cases.puts(dir, { "dirty/f": "2\n", "new/n": "1\n", "outer/in/n": "1\n", file: "1\n" });
      unborn(`${dir}/unborn`);
      return dir;
    });
    dir = cases.copied(made);
    configure = configOf(dir);
  });

  it.each([
    ["none", ALL],
    ["untracked", [" M dirty", " T file", " D gone", " M moved", "M  staged"]],
    ["dirty", [" T file", " D gone", " M moved", "M  staged"]],
    ["all", ["M  staged"]],
  ])("by the value %s of diff.ignoreSubmodules, submodule.NAME.ignore or .gitmodules", async (value, left) => {
    const every = `[diff]\n\tignoreSubmodules = ${value}\n`;
    expect(await listed(every, MODULES)).toEqual(left);
    expect(await listed(ignore(value), MODULES)).toEqual(left);
    expect(await listed("", MODULES + ignore(value))).toEqual(left);
    // The nearer says it all: the submodule's config, then .gitmodules, then every submodule's
    const other = value === "all" ? "none" : "all";
    expect(await listed(ignore(value), MODULES + ignore(other))).toEqual(left);
    expect(await listed(every.replace(value, other), MODULES + ignore(value))).toEqual(left);
    expect(await listed(ignore(other) + ignore(value), MODULES)).toEqual(left);
    // The environment's config is the one of the git started in each submodule too
    const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "diff.ignoreSubmodules", GIT_CONFIG_VALUE_0: value };
    expect(await listed("", MODULES, env)).toEqual(left);
  });

  it.each([
    ["diff.ignoreSubmodules of no value git knows", "[diff]\n\tignoreSubmodules = All\n", ""],
    ["a bare diff.ignoreSubmodules", "[diff]\n\tignoreSubmodules\n", ""],
    ["a submodule's ignore of no value git knows", ignore("x"), ""],
    ["a submodule's bare ignore", '[submodule "clean"]\n\tignore\n', ""],
    ["a line of .gitmodules that is none", "", "<<<\n"],
    ["a bare ignore in .gitmodules", "", '[submodule "x"]\n\tignore\n'],
    ["a bare path", "", '[submodule "x"]\n\tpath\n'],
    ["a bare url", "", '[submodule "x"]\n\turl\n'],
    ["a bare branch", "", '[submodule "x"]\n\tbranch\n'],
    ["a bare update", "", '[submodule "x"]\n\tupdate\n'],
    ["an update git has not", "", '[submodule "x"]\n\tupdate = Merge\n'],
    ["an update that is a command", "", '[submodule "x"]\n\tupdate = !x\n'],
    ["a shallow that is no boolean", "", '[submodule "x"]\n\tshallow = x\n'],
    ["a shallow of no unit git has", "", '[submodule "x"]\n\tshallow = 1kb\n'],
    ["a fetchRecurseSubmodules git has not", "", '[submodule "x"]\n\tfetchRecurseSubmodules = On-demand\n'],
  ])("gives null where git fails: %s", async (_, own, modules) => {
    expect(await listed(own, MODULES + modules)).toBeNull();
  });

  it("answers by the last diff.ignoreSubmodules, one git refuses taken back", async () => {
    const all = "[diff]\n\tignoreSubmodules = all\n";
    expect(await listed(all, MODULES)).toEqual(["M  staged"]);
    const alone = cases.repository(dir).changesSync();
    configure(all.replace("all", "x") + all);
    expect(await cases.keepAnswers(() => cases.ask(dir, ["status", "--porcelain"]))).toBeNull();
    expect(cases.repository(dir).changesSync()).toEqual(alone);
  });

  it("fails as git on diff.ignoreSubmodules with no submodule, and on .gitmodules only with one asked", async () => {
    const none = cases.kept(() => {
      const dir = cases.repo({ a: "1\n", "in/b": "1\n", ".gitmodules": "<<<\n" });
      cases.puts(dir, { a: "2\n" });
      return dir;
    });
    expect(await cases.expectChanges(none)).toEqual([" M a"]);
    const refused = cases.next(none, (dir) => {
      cases.git(dir, "config", "diff.ignoreSubmodules", "x");
    });
    await cases.expectChanges(refused);
    expect(cases.repository(refused).changesSync()).toBeNull();

    let one = cases.kept(() => {
      const dir = withSubmodules(["s", "in/t"]);
      cases.puts(dir, { ".gitmodules": "<<<\n" });
      return dir;
    });
    for (const folders of [["a"], ["s"], ["in"], ["a", "in/t"]]) {
      await cases.expectChanges(one, folders);
    }
    one = cases.next(one, (dir) => remove(`${dir}/s/.git`));
    await cases.expectChanges(one, ["s"]);
    one = cases.next(one, (dir) => remove(`${dir}/s`));
    await cases.expectChanges(one, ["s"]);
    expect(cases.repository(one).changesSync({ folders: ["s"] })).toBeNull();
  });

  it.each<[string, string, string?]>([
    ["another name", '[submodule "x y"]\n\tpath = dirty\n\tignore = all\n'],
    ["a name in the old form", "[submodule.Dirty]\n\tpath = dirty\n\tignore = all\n"],
    ["a name of the config's case", '[submodule "D"]\n\tpath = dirty\n', '[submodule "D"]\n\tignore = all\n'],
    ["a name with two dots in a part", '[submodule "a..b/c"]\n\tpath = dirty\n\tignore = all\n'],
    ["ignore before path", '[submodule "x"]\n\tignore = all\n\tpath = dirty\n'],
    ["the last of two names", '[submodule "x"]\n\tpath = dirty\n[submodule "y"]\n\tpath = dirty\n\tignore = all\n'],
    ["a value git warns of after one it knows", '[submodule "x"]\n\tpath = dirty\n\tignore = all\n\tignore = X\n'],
    ["a start of three bytes", '\u{feff}[submodule "x"]\n\tpath = dirty\n\tignore = all\n'],
    ["a NUL in a value and in a comment", '[submodule "x"]\n\tpath = dirty\0x\n\tignore = all\0\n#\0\n'],
    [
      "the other keys' values",
      '[submodule "x"]\n\tpath = dirty\n\tignore = all\n\tupdate = merge\n\tupdate = none\n\tshallow\n\tshallow = no\n' +
        "\tfetchRecurseSubmodules\n\tfetchRecurseSubmodules = on-demand\n\turl = -x\n\tbranch = .\n\tother\n",
    ],
    [
      "booleans by numbers",
      '[submodule "x"]\n\tpath = dirty\n\tignore = all\n\tshallow = 1k\n\tshallow = 0x0\n\tfetchRecurseSubmodules = -1\n',
    ],
  ])("finds a submodule in .gitmodules by its path: %s", async (_, modules, own = "") => {
    expect(await listed(own, modules)).toEqual(ALL.filter((entry) => entry !== " M dirty"));
  });

  it.each<[string, string, string?]>([
    ["no name of the path", "", ignore("all")],
    ["a name of another case", '[submodule "Dirty"]\n\tpath = dirty\n', ignore("all")],
    ["the first of two names", '[submodule "x"]\n\tpath = dirty\n\tignore = all\n[submodule "y"]\n\tpath = dirty\n'],
    [
      "a path put there since the name left it",
      '[submodule "x"]\n\tpath = dirty\n[submodule "y"]\n\tpath = dirty\n\tignore = all\n[submodule "x"]\n\tpath = q\n',
    ],
    ["a / at the path's end", '[submodule "x"]\n\tpath = dirty/\n\tignore = all\n'],
    ["a path git takes for an option", '[submodule "x"]\n\tpath = -dirty\n\tignore = all\n'],
    ["an empty name", '[submodule ""]\n\tpath = dirty\n\tignore = all\n'],
    ["a name leading up", '[submodule "a/../b"]\n\tpath = dirty\n\tignore = all\n'],
    ["a name leading up on Windows, with a key git refuses", '[submodule "a\\\\.."]\n\tpath = dirty\n\tignore\n'],
    ["a value git warns of", '[submodule "x"]\n\tpath = dirty\n\tignore = All\n'],
    ["an include", '[submodule "x"]\n\tpath = dirty\n[include]\n\tpath = more\n'],
    ["keys of no submodule", "[submodule]\n\tpath\n\tignore\n[core]\n\tpath\n"],
  ])("compares one .gitmodules does not name so, or names for nothing: %s", async (_, modules, own = "") => {
    cases.puts(dir, { more: '[submodule "x"]\n\tignore = all\n' });
    const entries = await listed(own, modules);
    remove(`${dir}/more`);
    expect(entries).toEqual([...ALL, "?? more"]);
  });

  it("reads .gitmodules in the index, else in HEAD, where none is on disk, and none in conflict", async () => {
    const named = '[submodule "s"]\n\tpath = s\n';
    const bads = ["<<<\n", "\turl\n"].map((bad) => `${named}\tignore = all\n${bad}\tignore = none\n`);
    const made = cases.nextOf(withOne(), (dir) => {
      cases.puts(dir, { "s/f": "2\n" });
      /** Keeps the index as it is now beside it. */
      const keep = (name: string) => cpSync(`${dir}/.git/index`, `${dir}/.git/index-${name}`);
      const put = (name: string, text: string) => {
        cases.puts(dir, { ".gitmodules": text });
        cases.git(dir, "add", ".gitmodules");
        keep(name);
      };
      put("all", `${named}\tignore = all\n`);
      cases.git(dir, "update-index", "--force-remove", ".gitmodules");
      keep("none");
      put("dirty", `${named}\tignore = dirty\n`);
      cases.git(dir, "commit", "-qm", "m");
      const later = cases.git(dir, "rev-parse", "HEAD");
      cases.git(dir, "rm", "-qf", ".gitmodules");
      keep("removed");
      bads.forEach((text, i) => put(`bad${i}`, text));
      put("refused", `${named}\tupdate = x\n`);
      put("all-later", `${named}\tignore = all\n`);
      const stage = ["100644", cases.git(dir, "rev-parse", ":.gitmodules")] as const;
      conflict(dir, ".gitmodules", [null, stage, stage]);
      keep("conflict");
      remove(`${dir}/.gitmodules`);
      cases.git(dir, "update-ref", "refs/heads/main", "HEAD~1");
      return { dir, later };
    });
    const top = cases.copied(made.dir);
    const path = `${top}/.gitmodules`;
    const take = (index: string) => writeFileSync(`${top}/.git/index`, readFileSync(`${top}/.git/index-${index}`));
    const changes = (folders?: readonly string[]) => cases.keepAnswers(() => cases.expectChanges(top, folders));
    const said = async () => (await changes()).includes(" M s");
    take("all");
    cases.puts(top, { ".gitmodules": `${named}\tignore = all\n` });
    expect(await said()).toBe(false);
    remove(path);
    expect(await said()).toBe(false); // the index's

    mkdirSync(path);
    expect(await said()).toBe(true); // a folder there holds nothing
    remove(path);
    if (!isWindows) {
      symlinkSync("none", path);
      expect(await said()).toBe(true);
      remove(path);
      cases.puts(top, { modules: `${named}\tignore = dirty\n` });
      symlinkSync("modules", path);
      expect(await said()).toBe(false);
      remove(path);
    }

    take("none");
    expect(await said()).toBe(true);
    take("removed");
    writeFileSync(`${top}/.git/refs/heads/main`, `${made.later}\n`);
    expect(await said()).toBe(false); // HEAD's
    expect(await changes(["s"])).toEqual([]);

    // What comes before a line git refuses counts, where it is no file's
    for (const i of bads.keys()) {
      take(`bad${i}`);
      expect(await said()).toBe(false);
    }
    take("refused");
    await changes();
    expect(cases.repository(top).changesSync()).toBeNull();

    take("conflict");
    expect(await said()).toBe(true);
    cases.puts(top, { ".gitmodules": `${named}\tignore = all\n` });
    expect(await said()).toBe(true);
  });

  it.skipIf(!gitIs(45))(
    "takes a boolean status.showUntrackedFiles, in the submodule and in the work tree",
    async () => {
      const top = cases.copied(withOne());
      cases.puts(top, { "s/new": "1\n", new: "1\n" });
      const [outer, inner] = [configOf(top), configOf(`${top}/s`)];
      const changes = () => cases.keepAnswers(() => cases.expectChanges(top));
      for (const [value, shown] of [
        [" = true", true],
        [" = 2", true],
        ["", true],
        [" = all", true],
        [" = normal", true],
        [" = NO", false],
        [" = 0", false],
        [" =", false],
        [" = Normal", null],
        [" = x", null],
      ] as const) {
        const text = `[status]\n\tshowUntrackedFiles${value}\n`;
        inner(text);
        expect(await changes(), value).toEqual(shown === null ? [] : [...(shown ? [" M s"] : []), "?? new"]);
        inner("");
        outer(text);
        expect(await changes(), value).toEqual(shown === null ? [] : [" M s", "?? new"]);
        outer("");
      }
    },
  );
});

describe("GitRepository: what is in a file's place", () => {
  it("tells another repository there, one with no commit, and a .git that leads nowhere", async () => {
    const files = ["bogus", "folder", "none", "nowhere", "repo", "unborn"];
    const dir = cases.keptRepo(Object.fromEntries(files.map((name) => [name, "1\n"])), (dir) => {
      cases.puts(dir, { meant: "1\n", "meant-unborn": "1\n" });
      cases.git(dir, "add", "-N", "meant", "meant-unborn");
      for (const name of [...files, "meant", "meant-unborn"]) {
        remove(`${dir}/${name}`);
        cases.puts(dir, { [`${name}/f`]: "1\n" });
      }
      for (const name of ["repo", "unborn", "meant", "meant-unborn"]) {
        cases.git(`${dir}/${name}`, "init", "-q");
      }
      cases.commit(`${dir}/repo`);
      cases.commit(`${dir}/meant`);
      cases.puts(dir, { "bogus/.git": "text\n", "nowhere/.git": "gitdir: ../no\n" });
      mkdirSync(`${dir}/none/.git`);
    });

    await cases.expectStates(dir, {
      bogus: "deleted",
      folder: "deleted",
      meant: "added",
      "meant-unborn": "deleted",
      none: "deleted",
      nowhere: "deleted",
      repo: "modified",
      unborn: "deleted",
    });
    expect(await cases.expectChanges(dir)).toEqual([
      " D bogus",
      " D folder",
      " A meant",
      " D meant-unborn",
      " D none",
      " D nowhere",
      " T repo",
      " D unborn",
      // Of the repositories with no commit nothing: the index has their names
      ...["bogus/f", "folder/f", "none/f", "nowhere/f"].map((name) => `?? ${name}`),
    ]);
    await expectDiffs(dir);
  });

  it.skipIf(isWindows)("takes a repository behind a symlinked folder for none", async () => {
    const dir = cases.keptRepo({ "a/f": "1\n" }, (dir) => {
      renameSync(`${dir}/a`, `${dir}/b`);
      remove(`${dir}/b/f`);
      cases.git(dir, "init", "-q", "b/f");
      cases.puts(dir, { "b/f/x": "1\n" });
      cases.commit(`${dir}/b/f`);
      symlinkSync("b", `${dir}/a`);
    });
    await cases.expectStates(dir, { "a/f": "deleted" });
    expect(await cases.expectChanges(dir)).toEqual([" D a/f", "?? a", "?? b/f/"]);
  });

  it.skipIf(isWindows)("compares a FIFO by its mode, and git diff by nothing in it", async () => {
    /** One for each state, as no copy may have a FIFO. */
    const fifos = (fileMode: string): string => {
      const dir = cases.init();
      cases.puts(dir, { empty: "", "empty-run": "", file: "1\n", run: "1\n" });
      execFileSync("chmod", ["755", `${dir}/run`]);
      symlinkSync("file", `${dir}/link`);
      cases.commit(dir);
      cases.puts(dir, { meant: "1\n" });
      cases.git(dir, "add", "-N", "meant");
      for (const name of ["empty", "file", "link", "meant"]) {
        remove(`${dir}/${name}`);
        fifo(`${dir}/${name}`);
      }
      for (const name of ["empty-run", "run"]) {
        remove(`${dir}/${name}`);
        fifo(`${dir}/${name}`, "755");
      }
      cases.git(dir, "config", "core.fileMode", fileMode);
      return dir;
    };
    const states: Record<string, GitFileStatus> = {
      empty: "clean",
      "empty-run": "modified",
      file: "modified",
      link: "modified",
      meant: "added",
      run: "modified",
    };
    for (const fileMode of ["true", "false"]) {
      const dir = cases.kept(() => fifos(fileMode));
      await cases.expectStates(dir, states);
      const entries = [" M empty", " M empty-run", " M file", " T link", " A meant", " M run"];
      expect(await cases.expectChanges(dir)).toEqual(entries);
      const [raw, counts] = await expectDiffs(dir);
      expect(raw!.match(/[A-Z]\0[^\0]+/g)).toEqual(["M\0empty-run", "M\0file", "T\0link", "A\0meant", "M\0run"]);
      expect(counts).toBeNull();
    }
    const left = cases.kept(() => {
      const dir = fifos("false");
      cases.git(dir, "reset", "-q", "--", "meant");
      for (const name of ["empty-run", "file", "link", "run"]) {
        remove(`${dir}/${name}`);
      }
      cases.git(dir, "checkout", "-q", "--", "empty-run", "file", "link", "run");
      return dir;
    });
    expect(await expectDiffs(left)).toEqual(["", "", ""]); // the empty one alone, which git diff finds nothing in
  });
});

it("GitRepository takes a folder whose .git leads nowhere for a plain one, and enters a repository it has files of", async () => {
  const { dir, files, names } = cases.kept(() => {
    const dir = cases.init();
    const files = { f: "1\n", "f.log": "1\n", "in/.gitignore": "*.tmp\n", "in/g.tmp": "1\n" };
    const names = ["bogus", "empty", "folder", "nowhere", "own", "repo"];
    cases.puts(dir, { ".gitignore": "*.log\n", "own/tracked": "1\n" });
    cases.commit(dir);
    for (const name of names) {
      cases.puts(`${dir}/${name}`, files);
    }
    cases.puts(dir, { "bogus/.git": "text\n", "empty/.git": "", "nowhere/.git": "gitdir: ./no\n" });
    mkdirSync(`${dir}/folder/.git`);
    cases.git(`${dir}/own`, "init", "-q");
    cases.git(`${dir}/repo`, "init", "-q");
    return { dir, files, names };
  });

  const asked = Object.keys(files);
  const plain = names.slice(0, 4).flatMap((name) => asked.map((file) => `${name}/${file}`));
  await cases.expectIgnored(dir, [...plain, ...asked.map((file) => `own/${file}`)]);
  const rules = (name: string): GitFileStatus => (/\.(?:log|tmp)$/.test(name) ? "ignored" : "untracked");
  await cases.expectStates(dir, Object.fromEntries(plain.map((name) => [name, rules(name)])), { ignored: true });
  await cases.expectStates(dir, {
    ...Object.fromEntries([...plain, ...asked.map((file) => `own/${file}`)].map((name) => [name, "untracked"])),
    ...Object.fromEntries(asked.map((file) => [`repo/${file}`, "unknown"])),
    "own/tracked": "clean",
  });
  const own = Object.fromEntries(asked.map((file) => [`own/${file}`, rules(file)]));
  await cases.expectStates(dir, { "own/tracked": "clean", ...own }, { ignored: true });
});
