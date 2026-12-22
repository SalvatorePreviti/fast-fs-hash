import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vite-plus/test";

import { BOTH_FORMATS, FORMATS, GitCases } from "./_git-cases";
import { gitIs } from "./_git-version";
import { runGit } from "./_run-git";

const cases = new GitCases("git-cases-reflog", { logs: true });

afterAll(() => cases.clean());

const expectRevisions = cases.expectRevisions.bind(cases);

type Env = GitCases["env"];

const START = 1_700_000_000;
const isWindows = process.platform === "win32";

/** git at the time `seconds`, which its log entries then bear. */
function gitAt(dir: string, seconds: number, ...args: string[]): string {
  const env = { ...cases.env, GIT_COMMITTER_DATE: `${seconds} +0000` };
  return runGit(dir, args, { env }).toString().trimEnd();
}

/** A repository whose main has `count` commits, 1000 seconds apart. */
function logged(init: readonly string[], count = 4): { dir: string; ids: string[] } {
  const dir = cases.init(...init);
  const ids = Array.from({ length: count }, (_, i) => {
    gitAt(dir, START + i * 1000, "commit", "-q", "--allow-empty", "-m", `c${i}`);
    return cases.git(dir, "rev-parse", "HEAD");
  });
  return { dir, ids };
}

/** {@link logged} for the rows that only read it, or make their own of a copy. */
const made = (init: readonly string[]) => cases.shared(`logged ${init.join(" ")}`, () => logged(init));

/** An id no object has, its own for each `i`. */
const idOf = (i: number, init: readonly string[]): string =>
  (i + 1).toString(16).padStart(init[0]?.endsWith("sha256") ? 64 : 40, "0");

/** A log's line: entry `i`, from the id of the one before. */
const line = (i: number, seconds: number | string, init: readonly string[], message = "m"): string =>
  `${i === 0 ? "0".repeat(idOf(0, init).length) : idOf(i - 1, init)} ${idOf(i, init)} a <a@b.c> ${seconds} +0000\t${message}\n`;

function putLog(dir: string, ref: string, text: string | Buffer): void {
  const path = `${dir}/.git/logs/${ref}`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Makes a branch at main of each of `names`, all packed and with no log. */
function putBranches(dir: string, names: readonly string[]): void {
  const oid = cases.git(dir, "rev-parse", "main");
  const lines = names.map((name) => `create refs/heads/${name} ${oid}\n`);
  cases.gitIn(dir, lines.join(""), "-c", "core.logAllRefUpdates=false", "update-ref", "--stdin");
  cases.git(dir, "pack-refs", "--all");
}

const places = (ref: string, of: readonly (string | number)[]): string[] => of.map((place) => `${ref}@{${place}}`);

describe.each(BOTH_FORMATS)("GitRepository's revisions by a reflog, %s", (_name, init) => {
  it("name an entry by its number, counted in 32 bits, or none past the first", async () => {
    const { dir, ids } = made(init);
    const numbers = [0, 1, 2, 3, 4, 5, 99, "00000000001", "4294967297", "4294967296", "42949672970"];
    for (const ref of ["main", "", "HEAD", "@", "heads/main", "refs/heads/main", "none", "main~1", "main@{0}"]) {
      await expectRevisions(dir, places(ref, numbers));
    }
    const after = ["~1", "^", "^{tree}", "^{commit}", "^{blob}", "^{}", ":", ":none", "x", "}", "-1-gabcdef0", "@{u}"];
    await expectRevisions(dir, [
      ...after.flatMap((rest) => [`main@{1}${rest}`, `@{0}${rest}`, `main@{99}${rest}`]),
      "main@{}",
      "@{}",
      "main@{-1}",
      "main@{1",
      "main@{1}@{1}",
      "main@{0^{blob}",
      "main@{0^{blob}^{commit}",
    ]);
    const named = cases.repository(dir).resolveSync(["main@{1}", "@{3}", "main@{99}^{blob}", "main@{0}^{blob}"]);
    expect(named).toEqual([ids[2], ids[0], null, ids[3]]);
    // A digit that takes git's int below 0 is read as the compiler that built git reads an overflow
    const overflowing = ["2147483648", "21474836481", "6442450944", "999999999999999"];
    expect(cases.repository(dir).resolveSync(places("main", overflowing))).toEqual(overflowing.map(() => undefined));
  });

  it("are none past the end of a log, whatever path follows", async () => {
    const { dir, top } = cases.nextOf(made(init).dir, (dir) => {
      cases.puts(dir, Object.fromEntries(["never}", "a1}", "5 days}", "now}", "plain"].map((file) => [file, file])));
      return { dir, top: cases.commit(dir) };
    });
    const asked = ["main", "HEAD", "@", ""].flatMap((ref) =>
      ["0", "1", "99", START].flatMap((place) =>
        ["never}", "a1}", "5 days}", "now}", "plain"].map((path) => `${ref}@{${place}}:${path}`),
      ),
    );
    expect(await expectRevisions(dir, asked)).toContain(cases.git(dir, "rev-parse", `${top}:plain`));
    const emptied = cases.next(dir, (dir) => {
      cases.git(dir, "reflog", "expire", "--expire=all", "--all");
    });
    await expectRevisions(emptied, asked);
  });

  it("read the first log git's rules lead a name to, one below refs/ too", async () => {
    const dir = cases.next(made(init).dir, (dir) => {
      const put = (log: "always" | "false", ref: string, to: string) =>
        cases.git(dir, "-c", `core.logAllRefUpdates=${log}`, "update-ref", ref, to);
      put("false", "refs/heads/odd", "main~1");
      put("always", "refs/refs/heads/odd", "main~2");
      put("always", "refs/refs/heads/nested", "main~2");
      put("always", "refs/heads/refs/heads/branch", "main~1");
      put("always", "refs/tags/refs/tag", "main~3");
      put("always", "refs/remotes/refs/far/HEAD", "main~1");
      cases.git(dir, "symbolic-ref", "refs/heads/lost", "refs/heads/nothing");
      put("always", "refs/refs/heads/lost", "main~3");
    });
    const names = ["heads/odd", "heads/nested", "heads/branch", "tag", "far", "heads/lost", "heads/none"];
    const refs = names.map((name) => `refs/${name}`);
    await cases.expectRefs(dir, refs, []);
    await expectRevisions(
      dir,
      refs.flatMap((ref) => [...places(ref, [0, 1]), `${ref}~0`]),
    );
    const ids = ["main~1", "main~2", "main~1", "main~3", "main~1", "main~3"].map((name) =>
      cases.git(dir, "rev-parse", name),
    );
    expect(await expectRevisions(dir, refs)).toEqual([...ids, null]);
  });

  it("read a log cut at its start, one with an entry gone, one emptied and one of a ref made again", async () => {
    let dir = cases.kept(() => {
      const dir = logged(init, 6).dir;
      for (const branch of ["cut", "gap", "empty", "again"]) {
        gitAt(dir, START, "branch", branch, "main~5");
        for (let i = 1; i < 6; ++i) {
          gitAt(dir, START + i * 1000, "update-ref", "--create-reflog", `refs/heads/${branch}`, `main~${5 - i}`);
        }
      }
      cases.git(dir, "reflog", "expire", `--expire=${START + 1500}`, "--expire-unreachable=never", "refs/heads/cut");
      cases.git(dir, "reflog", "delete", "gap@{2}");
      cases.git(dir, "reflog", "expire", "--expire=all", "refs/heads/empty");
      cases.git(dir, "branch", "-qD", "again");
      return dir;
    });
    await expectRevisions(dir, places("again", [0, 1, START]));
    dir = cases.next(dir, (dir) => {
      gitAt(dir, START + 9000, "branch", "again", "main~2");
      gitAt(dir, START + 9500, "update-ref", "refs/heads/again", "main~1");
      cases.git(dir, "-c", "core.logAllRefUpdates=false", "update-ref", "refs/heads/quiet", "main~3");
      cases.git(dir, "update-ref", "--create-reflog", "refs/tags/kept", "main~4");
      cases.git(dir, "tag", "plain", "main~4");
      cases.git(dir, "pack-refs", "--all");
    });
    const times = [0, 1, 1000, 1500, 2500, 5000, 9200, 99999].map((after) => START + after);
    // git before 2.45 finds no entry at the count of a log cut at its start
    const numbers = gitIs(45) ? [0, 1, 2, 3, 4, 5, 6] : [0, 1, 2, 3, 6];
    for (const ref of ["cut", "gap", "empty", "again", "quiet", "kept", "plain", "main"]) {
      await expectRevisions(dir, places(ref, [...numbers, ...times, "now", "1.day.ago"]));
    }
  });

  it("read the log of the branch HEAD is on, its own where it is on none, and that of a symbolic ref", async () => {
    const ids = made(init).ids;
    const asked = [...["", "HEAD", "@"].flatMap((ref) => places(ref, [0, 1, 2, 4, START])), "@{-1}", "@{-2}"];
    let dir = cases.nextOf(made(init).dir, (dir) => {
      gitAt(dir, START + 5000, "checkout", "-q", "--detach", "HEAD~2");
      return dir;
    });
    await expectRevisions(dir, asked);
    dir = cases.next(dir, (dir) => {
      gitAt(dir, START + 6000, "checkout", "-q", "-b", "other");
      cases.git(dir, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
      cases.git(dir, "symbolic-ref", "refs/heads/nowhere", "refs/heads/none");
      cases.git(dir, "update-ref", "--create-reflog", "refs/remotes/origin/main", ids[0]!);
      cases.git(dir, "update-ref", "refs/remotes/origin/main", ids[1]!);
      cases.git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      cases.git(dir, "update-ref", "refs/tags/main", ids[0]!);
    });
    const refs = ["alias", "nowhere", "origin", "origin/HEAD", "origin/main", "main", "other"];
    await expectRevisions(dir, [...asked, ...refs.flatMap((ref) => places(ref, [0, 1, 2, START + 100]))]);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "config", "branch.other.remote", ".");
      cases.git(dir, "config", "branch.other.merge", "refs/heads/main");
    });
    await expectRevisions(dir, ["@{u}@{1}", "other@{u}@{3}", "@{u}@{9}", "@{-1}@{u}", "@@{u}@{0}", "main@{u}@{0}"]);
    dir = cases.next(dir, (dir) => {
      cases.git(dir, "checkout", "-q", "--orphan", "new");
    });
    await expectRevisions(dir, asked);
  });

  it("read HEAD's log with none of its branch", async () => {
    const dir = cases.next(made(init).dir, (dir) => {
      cases.git(dir, "reflog", "expire", "--expire=all", "--all");
    });
    const asked = [...places("", [0, 1, START, "now"]), ...places("HEAD", [0, 1]), ...places("main", [0, 1]), "@{-1}"];
    await expectRevisions(dir, asked);
    if (existsSync(`${dir}/.git/logs/HEAD`)) {
      const none = cases.next(dir, (dir) => rmSync(`${dir}/.git/logs`, { recursive: true }));
      await expectRevisions(none, asked);
    }
  });

  it("name what was checked out before", async () => {
    const ids = made(init).ids;
    const dir = cases.next(made(init).dir, (dir) => {
      cases.git(dir, "checkout", "-q", "-b", "topic", "HEAD~1");
      cases.git(dir, "checkout", "-q", "main");
      cases.git(dir, "checkout", "-q", "--detach", "HEAD~2");
      cases.git(dir, "checkout", "-q", "-b", "gone");
      cases.git(dir, "checkout", "-q", "topic");
      cases.git(dir, "branch", "-qD", "gone");
      cases.git(dir, "config", "branch.main.remote", ".");
      cases.git(dir, "config", "branch.main.merge", "refs/heads/topic");
    });
    const before = [
      1,
      2,
      3,
      4,
      5,
      6,
      0,
      " 1",
      " 2",
      "+3",
      "-1",
      "03",
      "4294967297",
      "4294967299",
      "9".repeat(30),
      "x",
      "2x",
    ];
    const after = [
      "",
      "~1",
      "^{tree}",
      "@{0}",
      "@{1}",
      "@{9}",
      "@{u}",
      "@{-1}",
      "x",
      "x}",
      "//x}",
      "@",
      "-1-gabcdef0",
      "@{u}@{0}",
    ];
    await expectRevisions(dir, [
      ...before.map((n) => `@{-${n}}`),
      ...[1, 2, 3, 4].flatMap((n) => after.map((rest) => `@{-${n}}${rest}`)),
      "x@{-1}",
      "@{-1",
    ]);
    expect(cases.repository(dir).resolveSync(["@{-2}", "@{-3}"])).toEqual([ids[1], ids[3]]);
  });

  it("read each work tree's own logs", async () => {
    const { dir, linked } = cases.nextOf(made(init).dir, (dir) => {
      const linked = `${dir}-linked`;
      cases.git(dir, "worktree", "add", "-q", "-b", "side", linked, "HEAD~1");
      cases.git(linked, "checkout", "-q", "-b", "side2", "HEAD~1");
      cases.git(linked, "update-ref", "--create-reflog", "refs/worktree/w", "HEAD");
      cases.git(linked, "update-ref", "refs/worktree/w", "main");
      cases.git(dir, "update-ref", "--create-reflog", "refs/worktree/w", "HEAD~3");
      return { dir, linked };
    });
    const id = linked.slice(linked.lastIndexOf("/") + 1);
    const refs = ["", "HEAD", "main", "side", "side2", "main-worktree/HEAD", `worktrees/${id}/HEAD`, "worktree/w"];
    const asked = [...refs, `worktrees/${id}/refs/worktree/w`, "worktrees/none/HEAD", "refs/worktree/w"];
    for (const root of [dir, linked]) {
      await expectRevisions(root, [...asked.flatMap((ref) => places(ref, [0, 1, 3])), "@{-1}", "@{-2}"]);
    }
  });

  it.runIf(gitIs(46))("read a long log, with entries written and taken away since", { timeout: 300_000 }, async () => {
    const { long, first } = cases.kept(() => {
      const dir = cases.init(init[0]!);
      const first = cases.git(dir, "commit-tree", cases.git(dir, "write-tree"), "-m", "x");
      cases.git(dir, "update-ref", "refs/heads/long", first);
      cases.git(dir, "update-ref", "refs/heads/longer", first);
      // of every length, some over a block read at once
      const text = Array.from({ length: 5000 }, (_, i) =>
        line(i, START + i, init, "m".repeat(i % 500 === 7 ? 20_000 : (i * 37) % 301)),
      );
      putLog(dir, "refs/heads/long", text.join(""));
      putLog(dir, "refs/heads/longer", text.slice(0, 3).join(""));
      if (init[1]?.endsWith("reftable")) {
        cases.git(dir, "refs", "migrate", "--ref-format=reftable");
      }
      return { long: dir, first };
    });
    let dir = long;
    const numbers = [0, 1, 2, 3, 48, 49, 50, 51, 492, 493, 494, 1000, 2500, 4998, 4999, 5000];
    const asked = [...numbers, START - 1, START, START + 1, START + 2500, START + 4998, START + 4999, START + 5000];
    const rows = [...places("long", asked), ...places("longer", [0, 1, 2, 3, START + 1])];
    await expectRevisions(dir, rows);
    dir = cases.next(dir, (dir) => {
      for (let i = 0; i < 3; ++i) {
        gitAt(
          dir,
          START + 6000 + i,
          "-c",
          "reftable.autoCompaction=false",
          "update-ref",
          "refs/heads/long",
          first,
          first,
        );
        gitAt(dir, START + 6000 + i, "update-ref", "--create-reflog", `refs/heads/n${i}`, first);
      }
    });
    const kept = { GIT_TEST_REFTABLE_AUTOCOMPACTION: "false", ...cases.env };
    for (const place of [3, 2000]) {
      dir = cases.next(dir, (dir) => {
        runGit(dir, ["reflog", "delete", `long@{${place}}`], { env: kept });
      });
      await expectRevisions(dir, rows);
    }
  });

  it("are taken by each method that takes a revision", async () => {
    const { dir, ids } = cases.kept(() => {
      const dir = cases.init(...init);
      const ids = ["1", "2", "3"].map((a, i) => {
        cases.puts(dir, { a, [`f${i}`]: a });
        cases.git(dir, "add", "-A");
        gitAt(dir, START + i * 1000, "commit", "-qm", a);
        return cases.git(dir, "rev-parse", "HEAD");
      });
      cases.git(dir, "checkout", "-q", "--detach", "HEAD~1");
      return { dir, ids };
    });
    const git = cases.repository(dir);
    for (const [name, id] of [
      ["main@{2}", ids[0]!],
      ["main@{1}", ids[1]!],
      [`main@{${START + 1000}}`, ids[1]!],
      ["@{-1}", ids[2]!],
    ] as const) {
      expect(git.resolveSync([name]), name).toEqual([id]);
      expect(git.readSync([name]), name).toEqual(git.readSync([id]));
      expect(git.treeSync(name), name).toEqual(git.treeSync(id));
      expect(git.shortIdSync(name), name).toBe(git.shortIdSync(id));
      expect(git.logSync({ from: name }), name).toEqual(git.logSync({ from: id }));
      expect(git.logSync({ from: "main", not: name }), name).toEqual(git.logSync({ from: "main", not: id }));
      expect(git.mergedIntoSync(name), name).toEqual(git.mergedIntoSync(id));
      expect(git.diffSync({ from: name, to: "main" }), name).toEqual(git.diffSync({ from: id, to: "main" }));
      expect(git.mergeBasesSync(name, "main"), name).toEqual(git.mergeBasesSync(id, "main"));
      expect(git.isAncestorSync(name, "main"), name).toBe(git.isAncestorSync(id, "main"));
      expect(git.aheadBehindSync("main", name), name).toEqual(git.aheadBehindSync("main", id));
      expect(await git.resolve([name]), name).toEqual([id]);
    }
    await cases.expectDiff(dir, { from: "main@{2}", to: "main@{0}" });
    await cases.expectDiff(dir, { from: "@{-1}" });
  });
});

const FILES = FORMATS[0]![1];

describe("a reflog's file", () => {
  const asked = (count: number, ref = "main") =>
    places(ref, [...Array.from({ length: count }, (_, i) => i), START - 5, START + 2, "now"]);

  it("counts only the lines git reads whole", async () => {
    const good = (i: number) => line(i, START + i, FILES);
    const damaged = [
      "",
      "junk\n",
      "junk\n\n\n",
      good(5).replace(" ", "  "),
      good(5).replace("> ", ">"),
      good(5).replace(">", "}"),
      good(5).replace("a <a", "x > 1600000000 +0000\tb <a"),
      good(5).replace(" +0000", " 0000"),
      good(5).replace(" +0000", " +00a0"),
      good(5).replace(" +0000", " -0130"),
      good(5).replace("\tm", ""),
      good(5).replace("\tm", "m"),
      good(5).replace("\n", "\r\n"),
      good(5).replace(String(START + 5), "0"),
      good(5).replace(String(START + 5), "-7"),
      good(5).replace(String(START + 5), "\t " + String(START + 5)),
      good(5).replace(String(START + 5), "+" + String(START + 5)),
      good(5).replace(String(START + 5), "9".repeat(30)),
      good(5).replace(String(START + 5), String(2n ** 63n - 1n)),
      good(5).replace(String(START + 5), String(2n ** 63n)),
      good(5).replace(String(START + 5) + " +0000", "5400 -0130"),
      good(5).replace(String(START + 5) + " +0000", "5399 -0130"),
      good(5).replace(String(START + 5) + " +0000", "5399 +0130000"),
      good(5).replace(/^\w{20}/, (id) => id.toUpperCase()),
      good(5).replace(/^\w{4}/, "zzzz"),
      good(5).replace("a <", "\0 <"),
      good(5).replace("\tm", "\tm\0"),
      good(5).replace("\n", ""),
      good(5).slice(0, 60),
      good(5).replaceAll("\n", "\r"),
    ];
    const texts = damaged.flatMap((bad) => [
      good(0) + good(1) + bad,
      good(0) + bad + good(1),
      bad + good(0) + good(1),
      bad,
      good(0).replace(/\n$/, "") + bad,
    ]);
    const names = texts.map((_, i) => `t${i}`);
    // an entry of a time git cannot print, where the one after it goes on from it: git has nothing to warn of
    const last = good(0) + good(1).replace(String(START + 1) + " +0000", "5399 -0130") + good(2);
    const dir = cases.next(made(FILES).dir, (dir) => {
      putBranches(dir, names);
      texts.forEach((text, i) => putLog(dir, `refs/heads/t${i}`, text));
      putLog(dir, "refs/heads/main", last);
    });
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        for (let name = names.pop(); name !== undefined; name = names.pop()) {
          await expectRevisions(dir, asked(4, name)); // git is asked of six at once
        }
      }),
    );
    expect((await expectRevisions(dir, asked(4)))[1]).toBe(idOf(1, FILES));
  });

  it("ends git where it reads back to an empty first line", () => {
    const ids = made(FILES).ids;
    const log = line(0, START, FILES) + line(1, START + 1, FILES);
    const rows = [
      ["\n" + log, [ids[3], idOf(0, FILES), null, null, idOf(0, FILES)]],
      ["\n\n", [null, null, null, null, null]],
      ["\n", [ids[3], null, null, null, null]],
    ] as const;
    const dir = cases.next(made(FILES).dir, (dir) => {
      putBranches(
        dir,
        rows.map((_, i) => `t${i}`),
      );
      rows.forEach(([text], i) => putLog(dir, `refs/heads/t${i}`, text));
    });
    for (const [i, [text, entries]] of rows.entries()) {
      const asked = ["@{0}", "@{1}", "@{2}", "@{9}^{blob}", `@{${START}}`].map((place) => `t${i}${place}`);
      // git aborts, which no shell of a test hides: its answers were read off a run of 2.56.1
      expect(cases.repository(dir).resolveSync(asked), JSON.stringify(text)).toEqual(entries);
    }
  });

  it("names what was checked out before by its messages alone", async () => {
    const dir = cases.copied(made(FILES)).dir;
    const messages = [
      "checkout: moving from main to x",
      "checkout: moving from main",
      "checkout: moving from main to x to y",
      "checkout: moving from  to x",
      "Checkout: moving from main to x",
      " checkout: moving from main to x",
      "checkout: moving from heads/main to x",
      "checkout: moving from main@{1} to x",
      "checkout: moving from HEAD to x",
      "checkout: moving from @ to x",
      `checkout: moving from ${"AB".repeat(20)} to x`,
      "checkout: moving from ma\0in to x",
    ];
    putLog(dir, "HEAD", messages.map((message, i) => line(i, START, FILES, message)).join(""));
    const before = messages.flatMap((_, i) => ["", "@{0}", "@{u}", "x}", "~1"].map((rest) => `@{-${i + 1}}${rest}`));
    await cases.keepAnswers(() => expectRevisions(dir, before));
    putLog(dir, "HEAD", line(0, START, FILES, "x").replace("\tx", "checkout: moving from main to x"));
    await cases.keepAnswers(() => expectRevisions(dir, ["@{-1}"]));
    // git reads such a name in itself without end
    putLog(dir, "HEAD", line(0, START, FILES, "checkout: moving from @{-1} to x"));
    expect(cases.repository(dir).resolveSync(["@{-1}@{u}"])).toEqual([undefined]);
  });

  it.skipIf(isWindows)("is none of a name where it is a link, and read where HEAD's branch asks for it", async () => {
    const dir = cases.copied(made(FILES)).dir;
    const log = `${dir}/.git/logs/refs/heads/main`;
    renameSync(log, `${dir}/held`);
    symlinkSync(`${dir}/held`, log);
    await cases.keepAnswers(() => expectRevisions(dir, [...asked(5), ...places("", [0, 1, 4, START])]));
    rmSync(log);
    mkdirSync(log);
    await cases.keepAnswers(() => expectRevisions(dir, [...asked(5), ...places("", [0, 1, 4, START])]));
  });

  it("is not read for a step over an object that does not read, which throws GitRepositoryDamagedError", () => {
    const { dir, top, tree, object } = cases.nextOf(made(FILES).dir, (dir) => {
      cases.puts(dir, { a: "a" });
      const top = cases.commit(dir);
      const tree = cases.git(dir, "rev-parse", `${top}^{tree}`);
      const object = `${dir}/.git/objects/${tree.slice(0, 2)}/${tree.slice(2)}`;
      rmSync(object);
      writeFileSync(object, "junk");
      return { dir, top, tree, object };
    });
    // git goes on from a commit to its tree, and ends itself over this one: the repository is damaged
    const repository = cases.repository(dir);
    expect(repository.resolveSync(["main@{0}"])).toEqual([top]);
    for (const revision of ["main@{0}^{blob}", "main^{tag}"]) {
      expect(() => repository.resolveSync([revision, "main@{0}"]), revision).toThrow(
        expect.objectContaining({ code: "EDAMAGED", path: object, object: tree }),
      );
    }
  });

  it.skipIf(isWindows)("is left to git where it would wait for it, and no other revision of the call is", async () => {
    const ids = made(FILES).ids;
    const dir = cases.next(made(FILES).dir, (dir) => {
      const log = `${dir}/.git/logs/refs/heads/main`;
      rmSync(log);
      execFileSync("mkfifo", [log]);
    });
    const revisions = ["HEAD~1", "@{0}", "main", "HEAD~1", "main@{0}", "@{1}", "main"];
    const ours = cases.repository(dir).resolveSync(revisions);
    expect(ours).toEqual([ids[2], undefined, ids[3], ids[2], null, undefined, ids[3]]);
    expect(
      cases
        .repository(dir)
        .readSync(revisions)
        ?.map((object) => object && object.id),
    ).toEqual(ours);
    await expectRevisions(dir, ["main", "main@{0}", "HEAD~1"]);
  });

  it.runIf(gitIs(98))("reads the zone of a reftable's entry in minutes, as the format has it", async () => {
    // git warns, with its time, of a last entry that does not lead to what the ref is, and dies on one before 1970
    for (const [zone, shows] of [
      ["-0100", true],
      ["-0200", false],
    ] as const) {
      const dir = cases.kept(() => {
        const dir = cases.init("--ref-format=reftable");
        for (const time of [6000, 8000]) {
          const env = { ...cases.env, GIT_COMMITTER_DATE: `@${time} ${zone}` };
          runGit(dir, ["commit", "-q", "--allow-empty", "-m", "c"], { env });
        }
        cases.git(dir, "reflog", "delete", "main@{0}");
        return dir;
      });
      const ids = await expectRevisions(dir, places("main", ["@9000 +0000"]));
      expect(ids, zone).toEqual([shows ? cases.git(dir, "rev-parse", "main") : null]);
    }
  });

  it.runIf(gitIs(45))("leaves a damaged table of the stack to git, and no other revision of the call", () => {
    const { dir: whole, ids } = made(["--ref-format=reftable"]);
    expect(cases.repository(whole).resolveSync(["main", "main@{1}"])).not.toContain(undefined);
    const dir = cases.next(whole, (dir) => {
      const folder = `${dir}/.git/reftable`;
      const table = `${folder}/${readFileSync(`${folder}/tables.list`, "utf8").split("\n")[0]}`;
      const bytes = readFileSync(table);
      const at = bytes.indexOf(0x67, 28 + 4);
      bytes.fill(0xff, at + 4, at + 12);
      rmSync(table);
      writeFileSync(table, bytes);
    });
    const revisions = ["main", "main@{1}", "main", "HEAD~1", "@{-1}", "none", "main~2"];
    const answers = [ids[3], undefined, ids[3], ids[2], undefined, null, ids[1]];
    expect(cases.repository(dir).resolveSync(revisions)).toEqual(answers);
  });
});

describe("a date in a revision", () => {
  const zone = process.env.TZ;

  const inZone = (tz: string | undefined): void => {
    if (tz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = tz;
    }
  };

  afterEach(() => inZone(zone));

  /** The seconds git reads each of `dates` as, `ref` made a branch whose log has an entry at each of them, the second
   *  before and the second after. */
  function putDates(dir: string, ref: string, dates: readonly string[], env: Env): number[] {
    const seconds = runGit(dir, ["rev-parse", ...dates.map((date) => `--since=${date}`)], { env });
    const read = seconds.toString().match(/\d+/g)!.map(Number);
    const times = [...new Set(read.flatMap((time) => [time - 1, time, time + 1]))];
    const entries = times.filter((time) => time > 0 && time < 1e11).sort((a, b) => a - b);
    putLog(dir, `refs/heads/${ref}`, entries.map((time, i) => line(i, time, FILES)).join(""));
    return read;
  }

  const DATES = `
    yesterday | now | today | noon | midnight | tea | never | noon yesterday | yesterday noon | tea today |
    2.days.ago | 2 days ago | 1 day ago | 3.hours.ago | 90 minutes | 5 seconds ago | 2.weeks.ago | 6.months.ago |
    1.year.ago | 14 months ago | last week | last month | last year | last friday | one week ago | ten days ago |
    eleven days ago | zero days ago | 0 days ago | 1.day.2.hours.ago | yesterday 10:00 | 10:00 yesterday |
    3 fridays ago | friday | 1 sunday | 2 mon | last tues | noon 3 days ago | 3 days ago noon | 5pm | 5 pm |
    5am yesterday | 12 am | 12pm | 0pm | pm | tea 2 weeks ago | 6pm last friday | day before yesterday | 2020-01-01 |
    2020-01-01 10:00 | 2020-01-01 10:00:00 | 2020-01-01T10:00:00 | 2020-01-01T10:00:00Z | 2020-07-01 10:00:00 +0200 |
    2020-07-01T10:00:00.123+05:30 | 2020-07-01 10:00:00 -08 | 20200701T101112 | 20200701T1011 | 20200701T10 |
    20200701 | 2020-07-01 10:00:00 EST | 2020-07-01 10:00:00 PST8PDT | Wed, 01 Jan 2020 10:00:00 +0100 |
    Wed Jan 1 10:00:00 2020 +0100 | Wed Jan 1 10:00:00 2020 | Jan 1 2020 | 1 Jan 2020 | Jan 2020 | Jan 5 | 5 Jan |
    dec 25 | Dec 02 | Dec 0002 | June 2019 noon | 2019 | 01/02/2020 | 01.02.2020 | 13/02/2020 | 02/13/2020 |
    02.13.2020 | 1/2/20 | 1.2.99 | 2020/01/02 | 2020.01.02 | 2020-13-01 | 2020-01-32 | 2020-31-01 | 100-05-06 |
    99-05-06 | 70-05-06 | 71-05-06 01:02:03 | 05-06 | 1500000000 | 1500000000 +0200 | 1500000000 5 am |
    @1500000000 +0000 | @5 +0000 | @5 +000 | @1500000000 | @1500000000 + 100 | 123456 | 12345678 | 101112 |
    101112.5 1 Jan 2020 | 1 Jan 2020 101112.5 | 1234 | 0930 | 10:00 | 24:00 | 25:00 | 10:60 | 10:00:61 | 10:00:60 |
    10:00:00.5 yesterday | 23:59:59.999 | 2020-01-01 24:00:00 | 5 | 31 | 32 | 05 | 005 | 5 6 | 5 6 7 | 5 6 2007 |
    40 50 60 | 75 | 69 | 38 | 12 31 99 | 5 13 | 2020-01-01 10:00:00 +2500 | 2020-01-01 10:00:00 +0160 |
    2020-01-01 10:00:00 +5 | 2020-01-01 10:00:00 +100 | 2020-01-01 10:00:00 -0001 | 1 Jan 1970 00:00:00 +0100 |
    31 Dec 2099 23:59:59 -0100 | 2020-02-31 10:00:00 | Jan 2020 10:00:00 | 2020-01-01 10:00:00 pm |
    2020-01-01 5:00:00 pm | 10 Jan 2020 am 00:00:00 | 1 mar 2021 10:20:30 MESZ | 100 years ago | 60 years ago |
    200 months ago | 1000 weeks ago | 2 fortnights ago | seconds | month | year | 3.DAYS.AGO | Yesterday | YESTER |
    marvel 5 | sept 5 | se 5 | may | T10 | 5 T10 | é yesterday | jan5 | 5jan | 2.days.ago. | ...2...days | 0}^{blob |
    now} | 1 2 3 4 5 | 1e3 | +5 | -5 | 5- | 5-6 | 5-6-7 | 2020- | 2020-5 | 1.day.ago 1.day.ago | last last day |
    one two days | 5 noon | 40 noon | noon 40 | yesterday yesterday | 2 am 3 pm
  `
    .split("|")
    .map((date) => date.trim());

  /** June in summer time, January in winter time, the days each changes, a midnight, the last of a long month. */
  const NOWS = [1_750_000_000, 1_737_000_000, 1_741_503_900, 1_762_063_200, 1_748_649_600, 1_735_689_600];
  const ZONES = isWindows
    ? []
    : ["UTC0", "EST5EDT,M3.2.0,M11.1.0", "<+0545>-5:45", "<+1030>-10:30<+11>-11,M10.1.0,M4.1.0"];

  it.each(ZONES)("is read as git reads it, in the zone %s", { timeout: 300_000 }, async (tz) => {
    const nows = tz === ZONES[1] ? NOWS : NOWS.slice(0, 2);
    const envOf = (now: number) => ({ ...cases.env, TZ: tz, GIT_TEST_DATE_NOW: String(now) });
    const { dir, reads } = cases.nextOf(made(FILES).dir, (dir) => {
      putBranches(
        dir,
        nows.map((_, i) => `d${i}`),
      );
      return { dir, reads: nows.map((now, i) => putDates(dir, `d${i}`, DATES, envOf(now))) };
    });
    inZone(tz);
    for (const [i, now] of nows.entries()) {
      expect(reads[i]).toHaveLength(DATES.length);
      await expectRevisions(dir, places(`d${i}`, DATES), envOf(now));
    }
  });

  it("is told from the clock, here as in git", async () => {
    const dir = cases.copied(made(FILES)).dir; // git is asked at each run, of the time it is
    const now = Math.floor(Date.now() / 1000);
    const hours = [100, 50, 47, 46, 26, 25, 23, 22, 2, 1, 0].map((ago) => now - ago * 3600 - 1800);
    putLog(dir, "refs/heads/main", hours.map((time, i) => line(i, time, FILES)).join(""));
    const ids = await expectRevisions(
      dir,
      places("main", ["2.days.ago", "1 day ago", "now", "2.hours.ago", "1 week ago"]),
    );
    expect(ids).toEqual([
      idOf(1, FILES),
      idOf(5, FILES),
      cases.git(dir, "rev-parse", "main"),
      idOf(8, FILES),
      idOf(0, FILES),
    ]);
  });

  it("is none with no number or word git knows, and then nothing of the ref", async () => {
    const dir = made(FILES).dir;
    const ids = await expectRevisions(dir, [
      ...places("main", ["foo", "-", " ", "ago", "days", "monday", "x y", "\n"]),
      "none@{now}",
    ]);
    expect(ids).toEqual(ids.map(() => null));
  });

  it.runIf(gitIs(98))("goes back past 31 bits of seconds", async () => {
    const dir = cases.next(made(FILES).dir, (dir) => {
      putLog(dir, "refs/heads/main", [0, 5, 1e9].map((time, i) => line(i, time, FILES)).join(""));
    });
    const env = { ...cases.env, GIT_TEST_DATE_NOW: "2000000000" };
    const ids = await expectRevisions(
      dir,
      places("main", ["5000 weeks ago", "30000 days ago", "600000 hours ago", "3300 weeks ago"]),
      env,
    );
    // a time before 1970 is among git's largest numbers: later than every entry
    expect(ids).toEqual([...Array(3).fill(cases.git(dir, "rev-parse", "main")), idOf(1, FILES)]);
  });

  it("is left to git where it counts past 31 bits, or the zone asked is not the process's", () => {
    const { dir, ids } = made(FILES);
    const ask = (date: string, env: Env) =>
      cases.repository(dir, { ...cases.env, ...env }).resolveSync([`main@{${date}}`]);
    for (const date of [
      "9999999999 days ago",
      "3560 mondays ago",
      "9999999999-01-01",
      "999999999999999",
      "4102444799",
      "4102444800",
      "2020-01-01 +05:-3",
    ]) {
      expect(ask(date, {}), date).toEqual([undefined]);
    }
    expect(ask("yesterday", { GIT_TEST_DATE_NOW: "9".repeat(20) })).toEqual([undefined]);
    const elsewhere = { TZ: "<+07>-7" };
    for (const date of ["yesterday", "2020-01-01 10:00:00"]) {
      expect(ask(date, elsewhere), date).toEqual([undefined]);
    }
    for (const date of ["2020-01-01 10:00:00 +0000", String(START), "@1500000000 +0000"]) {
      expect(ask(date, elsewhere), date).toEqual([ids[0]]);
    }
  });
});
