import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";

import type { WatchBatch, WatchOptions } from "fast-fs-hash";
import { Watcher } from "fast-fs-hash";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { watcherStartTaskDone } from "../../../packages/fast-fs-hash/src/watch/Watcher";
import { addIndexExtension } from "../_git-index";
import { replayGit } from "../_replayed-git";
import { tmpRoot } from "../_tmp-root";
import { WATCH_BACKENDS } from "./_backends";
import { renameSync, writeWhole } from "./_fs-steps";
import { buildRepo, git, GIT_ENV, gitTemplates } from "./_git-repo";
import { foldLoadSplits, LOOP_BACKENDS } from "./_load-splits";
import { waitFor } from "./_wait-for";

const TMP_DIR = tmpRoot("watch-git-tracked");

let dirSeq = 0;
const watchers: Watcher[] = [];

beforeEach(() => {
  rmSync(TMP_DIR, { recursive: true, force: true });
  mkdirSync(TMP_DIR, { recursive: true });
});

afterEach(async () => {
  await Promise.all(watchers.splice(0).map((w) => w.close()));
  rmSync(TMP_DIR, { recursive: true, force: true });
});

const template = gitTemplates(tmpRoot("watch-git-tracked-templates"));

/** A work tree with one commit of a.txt on branch main. */
const repo = (dir = join(TMP_DIR, `r${dirSeq++}`)): string => template("repo", buildRepo)(dir);

/** A started watcher and its events since the last read, each "<type> <path from dir>" ("." for dir itself),
 *  delivered by flush() alone (a 10 s debounce), folded (foldLoadSplits) unless its backend is a loop one. */
async function started(dir: string, options: WatchOptions): Promise<{ w: Watcher; events: () => Promise<string[]> }> {
  const batches: WatchBatch[] = [];
  const w = new Watcher({
    debounceMs: 10_000,
    maxDebounceMs: 10_000,
    ...options,
    onChange: (b) => {
      batches.push(b);
      if (!LOOP_BACKENDS.includes(w.backend)) {
        batches.splice(0, batches.length, ...foldLoadSplits(batches));
      }
    },
  });
  watchers.push(w);
  await w.start().flush();
  const events = async (): Promise<string[]> => {
    await w.flush();
    return batches
      .splice(0)
      .flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/") || "."}`))
      .sort();
  };
  return { w, events };
}

/** Builds a work tree whose .gitignore ignores gen/ and *.log, tracking a.txt, and gen/t.ts and x.log (added -f). */
function buildIgnoring(real: string): void {
  buildRepo(real);
  mkdirSync(join(real, "gen"));
  writeFileSync(join(real, ".gitignore"), "gen/\n*.log\n");
  writeFileSync(join(real, "gen", "t.ts"), "1");
  writeFileSync(join(real, "x.log"), "1");
  git(real, "add", ".gitignore");
  git(real, "add", "-f", "gen/t.ts", "x.log");
  git(real, "commit", "-qm", "ignored");
}

/** A copy of buildIgnoring's work tree. */
const ignoringRepo = (dir = join(TMP_DIR, `r${dirSeq++}`)): string => template("ignoring", buildIgnoring)(dir);

/** Waits until the start task of `w` has ended on its pool thread. `w` is starting still: the loop thread, which has no
 *  turn meanwhile, takes that end in later. */
function endStartTask(w: Watcher): void {
  const until = Date.now() + 5000;
  while (!watcherStartTaskDone(w) && Date.now() < until) {
    // it tells of its end alone
  }
  expect(watcherStartTaskDone(w)).toBe(true);
}

describe.each(WATCH_BACKENDS)("Watcher gitTracked (%s)", (backend) => {
  it("reports writes to tracked files git's own rules ignore, a folder's and a file's, and nothing for untracked ones there", async () => {
    const dir = ignoringRepo();
    const s = await started(dir, { backend, paths: dir, gitTracked: true });
    const plain = await started(dir, { backend, paths: dir });

    writeFileSync(join(dir, "gen", "t.ts"), "2");
    writeFileSync(join(dir, "x.log"), "2");
    writeFileSync(join(dir, "gen", "u.ts"), "1");
    writeFileSync(join(dir, "y.log"), "1");
    expect({ tracked: await s.events(), plain: await plain.events() }).toEqual({
      tracked: ["update gen/t.ts", "update x.log"],
      plain: [],
    });
  });

  it("reports a tracked file the rules ignore as updated when it is saved by a rename or removed and written again", async () => {
    const dir = ignoringRepo();
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    writeFileSync(join(dir, "gen", "t.ts.tmp"), "2"); // ignored, untracked: no news
    renameSync(join(dir, "gen", "t.ts.tmp"), join(dir, "gen", "t.ts"));
    const replaced = await s.events();
    rmSync(join(dir, "x.log"));
    writeFileSync(join(dir, "x.log"), "3");
    expect({ replaced, rewritten: await s.events() }).toEqual({
      replaced: ["update gen/t.ts"],
      rewritten: ["update x.log"],
    });
  });

  it("reports a file git starts tracking as created and one it stops tracking as deleted, each once", async () => {
    const dir = ignoringRepo();
    writeFileSync(join(dir, "gen", "new.ts"), "1");
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    git(dir, "add", "-f", "gen/new.ts");
    const added = await s.events();
    writeFileSync(join(dir, "gen", "new.ts"), "2");
    const written = await s.events();
    git(dir, "rm", "-q", "--cached", "gen/t.ts");
    const untracked = await s.events();
    writeFileSync(join(dir, "gen", "t.ts"), "3");
    const writtenUntracked = await s.events();
    rmSync(join(dir, "x.log"));
    git(dir, "rm", "-q", "--cached", "x.log");
    const removed = await s.events();
    expect({ added, written, untracked, writtenUntracked, removed }).toEqual({
      added: ["create gen/new.ts"],
      written: ["update gen/new.ts"],
      untracked: ["delete gen/t.ts"],
      writtenUntracked: [],
      removed: ["delete x.log"],
    });
  });

  it("reports a tracked file a checkout brings into an ignored folder, then its writes", async () => {
    const dir = template("side-k", (real) => {
      ignoringRepo(real);
      git(real, "switch", "-q", "-c", "side");
      writeFileSync(join(real, "gen", "k.ts"), "1");
      git(real, "add", "-f", "gen/k.ts");
      git(real, "commit", "-qm", "k");
      git(real, "switch", "-q", "main");
    })(join(TMP_DIR, `r${dirSeq++}`));
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    git(dir, "switch", "-q", "side");
    const switched = await s.events();
    writeFileSync(join(dir, "gen", "k.ts"), "2");
    expect({ switched, written: await s.events() }).toEqual({
      switched: ["create gen/k.ts"],
      written: ["update gen/k.ts"],
    });
  });

  it("keeps watching a tracked file when a rule starts or stops ignoring its folder", async () => {
    const dir = ignoringRepo();
    mkdirSync(join(dir, "f"));
    writeFileSync(join(dir, "f", "t.ts"), "1");
    git(dir, "add", "f/t.ts");
    git(dir, "commit", "-qm", "f");
    const s = await started(dir, { backend, paths: dir, gitTracked: true });
    s.w.setPaths(dir); // the same targets, set again: rule changes after a target change are judged alike

    writeWhole(join(dir, ".gitignore"), "gen/\n*.log\nf/\n", TMP_DIR);
    const ruled = [...(await s.events()), ...(await s.events())].filter((e) => e !== "update .gitignore").sort();
    writeFileSync(join(dir, "f", "t.ts"), "2");
    const ignored = await s.events();
    writeWhole(join(dir, ".gitignore"), "*.log\nf/\n", TMP_DIR);
    const unruled = [...(await s.events()), ...(await s.events())];
    writeFileSync(join(dir, "gen", "t.ts"), "2");
    expect({
      ruled,
      ignored,
      unruled,
      released: await s.events(),
    }).toEqual({
      ruled: [], // flushed at once (poll hands the tree's half first), then again: nothing, watched all along
      ignored: ["update f/t.ts"],
      unruled: ["update .gitignore"],
      released: ["update gen/t.ts"],
    });
  });

  it("judges a gain by the tree's delete when the index and the rules move at once: a file the tree held is no news, a forced add is created", async () => {
    const dir = ignoringRepo();
    mkdirSync(join(dir, "f"));
    writeFileSync(join(dir, "f", "t.ts"), "1");
    git(dir, "add", "f/t.ts");
    git(dir, "commit", "-qm", "f");
    writeFileSync(join(dir, "gen", "new.ts"), "1"); // ignored, untracked: watched by neither
    const batches: WatchBatch[] = [];
    const w = new Watcher({
      backend,
      paths: dir,
      gitTracked: true,
      debounceMs: 0,
      onChange: (b) => void batches.push(b),
    });
    watchers.push(w);
    await w.start().flush();
    const events = (): string[] =>
      batches
        .splice(0)
        .flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/")}`))
        .sort();
    const delivered = (name: string) => () => batches.some((b) => b.events.some((e) => e.path.endsWith(name)));

    writeWhole(join(dir, ".gitignore"), "gen/\n*.log\nf/\n", TMP_DIR); // f/t.ts: from the tree to the tracked files
    writeFileSync(join(dir, "b.txt"), "1");
    git(dir, "add", "b.txt"); // the index moves in the same check
    await waitFor(delivered(".gitignore")); // the backend's batch first, before a presence check reads the index
    await w.flush();
    const held = events();
    git(dir, "add", "-f", "gen/new.ts");
    writeWhole(join(dir, ".gitignore"), "gen/\n*.log\nf/\n*.tmp\n", TMP_DIR);
    await waitFor(delivered("new.ts")); // unasked: no flush() decides it
    await waitFor(delivered(".gitignore"));
    expect({ held, forced: events() }).toEqual({
      held: ["create b.txt", "update .gitignore"],
      forced: ["create gen/new.ts", "update .gitignore"],
    });
  });

  it("delivers a forced add its rule move made unsure only when a paused watcher is flushed", async () => {
    const dir = ignoringRepo();
    writeFileSync(join(dir, "gen", "new.ts"), "1"); // ignored, untracked: watched by neither
    const batches: WatchBatch[] = [];
    const w = new Watcher({
      backend,
      paths: dir,
      gitTracked: true,
      debounceMs: 0,
      onChange: (b) => void batches.push(b),
    });
    watchers.push(w);
    await w.start().flush();
    w.pause();

    git(dir, "add", "-f", "gen/new.ts");
    writeWhole(join(dir, ".gitignore"), "gen/\n*.log\n*.tmp\n", TMP_DIR);
    // The core's own barrier decides the gain, and must not deliver through the pause: nothing comes unasked.
    await expect(waitFor(() => batches.length !== 0, 700)).rejects.toThrow("timeout");
    await w.flush();
    expect(
      batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/")}`)).sort(),
    ).toEqual(["create gen/new.ts", "update .gitignore"]);
  });

  it("tells a forced add written before a flush() once, in the flush's one batch, though the core's own barrier is met first", async () => {
    const dir = ignoringRepo();
    const file = join(dir, "gen", "new.ts");
    writeFileSync(file, "1"); // ignored, untracked: watched by neither
    const other = join(TMP_DIR, `o${dirSeq++}`);
    mkdirSync(other);
    const batches: WatchBatch[] = [];
    const w = new Watcher({
      backend,
      paths: dir,
      gitTracked: true,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      onChange: (b) => void batches.push(b),
    });
    watchers.push(w);
    await w.start().flush();

    git(dir, "add", "-f", "gen/new.ts");
    w.add(other); // reads the index: the gain is left to a barrier of the core's own
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve)); // that barrier asked, by the loop turn between the two
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // met meanwhile, heard of on this thread later
    writeFileSync(file, "22");
    await w.flush();
    expect(batches.map((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/")}`))).toEqual(
      [["create gen/new.ts"]],
    );
  });

  it("delivers a forced add written as it is taken over as created, and its later removal and rewrite as updated", async () => {
    const dir = ignoringRepo();
    const file = join(dir, "gen", "new.ts");
    writeFileSync(file, "1"); // ignored, untracked: watched by neither
    const batches: WatchBatch[] = [];
    const w = new Watcher({
      backend,
      paths: dir,
      gitTracked: true,
      debounceMs: 0,
      onChange: (b) => void batches.push(b),
    });
    watchers.push(w);
    await w.start().flush();
    w.pause();

    git(dir, "add", "-f", "gen/new.ts");
    writeWhole(join(dir, ".gitignore"), "gen/\n*.log\n*.tmp\n", TMP_DIR);
    await waitFor(() => !w.isIgnored(file)); // its member watch's own write event comes before the gain is settled
    writeFileSync(file, "2");
    await w.flush();
    const forced = batches
      .splice(0)
      .map((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/")}`).sort());
    rmSync(file); // paused still: a backend reading beside JS delivers the two as one batch
    writeFileSync(file, "3");
    await w.flush();
    expect(forced).toEqual([["create gen/new.ts", "update .gitignore"]]);
    expect(batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path)}`))).toEqual([
      `update ${join("gen", "new.ts")}`,
    ]);
  });

  it("reports a tracked file deleted when it is removed as a rule starts ignoring its folder", async () => {
    const dir = ignoringRepo();
    mkdirSync(join(dir, "f"));
    writeFileSync(join(dir, "f", "t.ts"), "1");
    git(dir, "add", "f/t.ts");
    git(dir, "commit", "-qm", "f");
    writeFileSync(join(dir, "f", "u.ts"), "1"); // untracked: the tree's alone
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    rmSync(join(dir, "f", "t.ts"));
    writeWhole(join(dir, ".gitignore"), "gen/\n*.log\nf/\n", TMP_DIR);
    expect([...(await s.events()), ...(await s.events())].sort()).toEqual([
      "delete f/t.ts",
      "delete f/u.ts",
      "update .gitignore",
    ]);
  });

  it("reports nothing for a tracked file whose folder a rule starts ignoring as the targets change", async () => {
    const dir = ignoringRepo();
    const other = join(TMP_DIR, `other-${backend ?? "default"}`);
    mkdirSync(other, { recursive: true });
    mkdirSync(join(dir, "f"));
    writeFileSync(join(dir, "f", "t.ts"), "1");
    git(dir, "add", "f/t.ts");
    git(dir, "commit", "-qm", "f");
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    writeWhole(join(dir, ".gitignore"), "gen/\n*.log\nf/\n", TMP_DIR);
    s.w.setPaths([dir, other]); // before the backend's batch for the rule reaches the core
    const ruled = [...(await s.events()), ...(await s.events())];
    writeFileSync(join(dir, "f", "t.ts"), "2");
    expect({ ruled, written: await s.events() }).toEqual({ ruled: ["update .gitignore"], written: ["update f/t.ts"] });
  });

  it.each([
    ["the members alone change", (w: Watcher, dir: string) => w.addFiles(join(dir, "a.txt"))],
    ["a root is added, its git work tree read again", (w: Watcher) => w.add(ignoringRepo())],
  ])(
    "reports nothing for a tracked file a rule starts ignoring when, before the scan that saw it is done, %s",
    async (_, change) => {
      const dir = ignoringRepo();
      mkdirSync(join(dir, "f"));
      writeFileSync(join(dir, "f", "t.ts"), "1");
      writeFileSync(join(dir, "a.txt"), "1");
      git(dir, "add", "f/t.ts");
      git(dir, "commit", "-qm", "f");
      const s = await started(dir, { backend, paths: dir, gitTracked: true });

      writeWhole(join(dir, ".gitignore"), "gen/\n*.log\nf/\n", TMP_DIR);
      const flushed = s.w.flush(); // poll: a scan on the pool, its result handed over at the next loop turn
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); // the scan ends, its turn not yet run
      change(s.w, dir); // must return: the core re-targets from the scan's batch
      await flushed;
      const ruled = [...(await s.events()), ...(await s.events())];
      writeFileSync(join(dir, "f", "t.ts"), "2");
      expect({ ruled, written: await s.events() }).toEqual({
        ruled: ["update .gitignore"],
        written: ["update f/t.ts"],
      });
    },
  );

  it("leaves out a tracked file the caller's ignoreRules ignore, one outside the roots, and watches one below a root under the top", async () => {
    const dir = ignoringRepo();
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "sub", "gen"), { recursive: true });
    writeFileSync(join(dir, "sub", "gen", "s.ts"), "1");
    git(dir, "add", "-f", "sub/gen/s.ts");
    git(dir, "commit", "-qm", "s");
    const callerRules = await started(dir, { backend, paths: dir, gitTracked: true, ignoreRules: ["gen/"] });
    const outside = await started(dir, { backend, paths: join(dir, "src"), gitTracked: true });
    const below = await started(dir, { backend, paths: join(dir, "sub"), gitTracked: true });

    writeFileSync(join(dir, "gen", "t.ts"), "2");
    writeFileSync(join(dir, "sub", "gen", "s.ts"), "2");
    expect({
      callerRules: await callerRules.events(),
      outside: await outside.events(),
      below: await below.events(),
    }).toEqual({
      callerRules: [],
      outside: [],
      below: ["update sub/gen/s.ts"],
    });
  });

  it.skipIf(process.platform === "win32")(
    "watches the tracked files a link leads the root to under the root as spelled, beside those of the repository's own root",
    async () => {
      const dir = ignoringRepo();
      mkdirSync(join(dir, "sub", "gen"), { recursive: true });
      writeFileSync(join(dir, "sub", "gen", "s.ts"), "1");
      git(dir, "add", "-f", "sub/gen/s.ts");
      const folder = join(TMP_DIR, "links");
      mkdirSync(folder);
      symlinkSync(join(dir, "sub"), join(folder, "sub"));
      const alone = await started(folder, { backend, paths: join(folder, "sub"), gitTracked: true });
      const both = await started(folder, { backend, paths: [dir, join(folder, "sub")], gitTracked: true });
      const own = `${relative(folder, dir)}/`;
      const step = async (change: () => void) => {
        change();
        return { alone: await alone.events(), both: await both.events() };
      };

      const steps = [
        await step(() => {
          writeFileSync(join(dir, "gen", "t.ts"), "2");
          writeFileSync(join(dir, "sub", "gen", "s.ts"), "2");
          writeFileSync(join(dir, "sub", "gen", "u.ts"), "1");
        }),
        await step(() => git(dir, "add", "-f", "sub/gen/u.ts")),
        await step(() => git(dir, "rm", "-q", "--cached", "-f", "sub/gen/s.ts")),
      ];

      expect(git(join(folder, "sub"), "ls-files", "-ci", "--exclude-standard")).toBe("gen/u.ts");
      expect(steps).toEqual([
        {
          alone: ["update sub/gen/s.ts"],
          both: ["update sub/gen/s.ts", `update ${own}gen/t.ts`, `update ${own}sub/gen/s.ts`].sort(),
        },
        { alone: ["create sub/gen/u.ts"], both: [`create ${own}sub/gen/u.ts`, "create sub/gen/u.ts"].sort() },
        { alone: ["delete sub/gen/s.ts"], both: [`delete ${own}sub/gen/s.ts`, "delete sub/gen/s.ts"].sort() },
      ]);
    },
  );

  it("reports at start a tracked file git's rules ignore that changed since `since` or since a snapshot", async () => {
    const dir = ignoringRepo();
    for (const name of ["a.txt", ".gitignore", "gen/t.ts", "x.log"]) {
      utimesSync(join(dir, name), 1_000_000_000, 1_000_000_000);
    }
    utimesSync(join(dir, "gen", "t.ts"), 2_000_000_000, 2_000_000_000);
    const since = await started(dir, { backend, paths: dir, gitTracked: true, since: 1_500_000_000_000 });
    const sinceEvents = await since.events();

    const before = await started(dir, { backend, paths: dir, gitTracked: true });
    const snapshot = await before.w.writeSnapshot();
    await before.w.close();
    writeFileSync(join(dir, "x.log"), "2");
    const resumed = await started(dir, { backend, paths: dir, gitTracked: true, snapshot });
    expect({ since: sinceEvents, resumed: await resumed.events() }).toEqual({
      since: ["update gen/t.ts"],
      resumed: ["update x.log"],
    });
  });

  it("keeps watching a file git started tracking just before the caller changes the targets", async () => {
    const dir = ignoringRepo();
    const other = repo();
    writeFileSync(join(dir, "gen", "new.ts"), "1");
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    git(dir, "add", "-f", "gen/new.ts");
    s.w.add(other);
    const added = await s.events();
    writeFileSync(join(dir, "gen", "new.ts"), "2");
    expect({ added, written: await s.events() }).toEqual({
      added: ["create gen/new.ts"],
      written: ["update gen/new.ts"],
    });
  });

  it("watches one work tree's tracked files beside a work tree with no index yet", async () => {
    const fresh = join(TMP_DIR, `r${dirSeq++}`);
    mkdirSync(fresh);
    git(fresh, "init", "-q", "-b", "main");
    const dir = ignoringRepo();
    const s = await started(dir, { backend, paths: [realpathSync(fresh), dir], gitTracked: true });

    writeFileSync(join(dir, "gen", "t.ts"), "2");
    git(dir, "add", "-f", "gen/t.ts");
    expect(await s.events()).toEqual(["update gen/t.ts"]);
  });

  it("reports tracked files git's rules ignore deleted, once each, when the .git of a work tree inside another is removed", async () => {
    // The outer work tree then holds the inner one's files, its .gitignore with them.
    const outer = template("nested", (real) => {
      git(real, "init", "-q", "-b", "main");
      ignoringRepo(join(real, "w"));
    })(join(TMP_DIR, `r${dirSeq++}`));
    const dir = join(outer, "w");
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    rmSync(join(dir, ".git"), { recursive: true, force: true });
    const removed = (await s.events()).filter((e) => !/ \.git(\/|$)/.test(e));
    writeFileSync(join(dir, "gen", "t.ts"), "2");
    expect({ removed, written: await s.events() }).toEqual({
      removed: ["delete gen/t.ts", "delete x.log", "update .gitignore", "update a.txt"], // its work tree ended
      written: [],
    });
  });

  it("reports what a standalone work tree's .git removal stops ignoring created, and each file it keeps watching updated", async () => {
    const dir = ignoringRepo();
    writeFileSync(join(dir, "gen", "u.ts"), "1"); // untracked: ignored until the work tree ends
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    rmSync(join(dir, ".git"), { recursive: true, force: true });
    const removed = (await s.events()).filter((e) => !/ \.git(\/|$)/.test(e));
    writeFileSync(join(dir, "gen", "t.ts"), "2");
    expect({ removed, written: await s.events() }).toEqual({
      // no rules apply outside a work tree
      removed: ["create gen/u.ts", "update .gitignore", "update a.txt", "update gen/t.ts", "update x.log"],
      written: ["update gen/t.ts"],
    });
  });

  it.each([
    { option: "gitTracked", options: { gitTracked: true }, moved: [] },
    { option: "gitState", options: { gitState: true }, moved: ["git ."] },
  ])(
    "reports what a standalone work tree's .git removal stops ignoring created, with $option and no tracked file ignored",
    async ({ options, moved }) => {
      const dir = repo();
      mkdirSync(join(dir, "gen"));
      writeWhole(join(dir, ".gitignore"), "gen/\n*.log\n", TMP_DIR);
      writeFileSync(join(dir, "gen", "u.ts"), "1");
      writeFileSync(join(dir, "w.log"), "1");
      const s = await started(dir, { backend, paths: dir, ...options });

      rmSync(join(dir, ".git"), { recursive: true, force: true });
      const removed = (await s.events()).filter((e) => !/ \.git(\/|$)/.test(e));
      writeFileSync(join(dir, "w.log"), "2");
      expect({ removed, written: await s.events() }).toEqual({
        removed: ["create gen/u.ts", "create w.log", ...moved, "update .gitignore", "update a.txt"],
        written: ["update w.log"],
      });
    },
  );

  it("reports what a git init stops watching deleted, and each file it keeps watching updated, a tracked one its rules ignore too", async () => {
    const dir = join(TMP_DIR, `r${dirSeq++}`);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(dir, "gen"));
    writeWhole(join(dir, ".gitignore"), "gen/\n*.log\n", TMP_DIR);
    writeFileSync(join(dir, "a.txt"), "1");
    writeFileSync(join(dir, "gen", "t.ts"), "1");
    writeFileSync(join(dir, "gen", "u.ts"), "1");
    writeFileSync(join(dir, "x.log"), "1");
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", ".gitignore", "a.txt");
    git(dir, "add", "-f", "gen/t.ts");
    git(dir, "commit", "-qm", "c");
    const made = (await s.events()).filter((e) => !/ \.git(\/|$)/.test(e));
    writeFileSync(join(dir, "gen", "t.ts"), "2");
    expect({ made, written: await s.events() }).toEqual({
      made: ["delete gen/u.ts", "delete x.log", "update .gitignore", "update a.txt", "update gen/t.ts"],
      written: ["update gen/t.ts"],
    });
  });

  it("follows the tree roots when a listed file's folder becomes a root and when a root becomes a listed file's folder", async () => {
    const dir = ignoringRepo();
    const toTree = await started(dir, { backend, files: [join(dir, "x.log")], gitTracked: true });
    toTree.w.setPaths(dir);
    toTree.w.setFiles([]);
    await toTree.events();
    const toFiles = await started(dir, { backend, paths: dir, gitTracked: true });
    toFiles.w.setFiles([join(dir, "a.txt")]);
    toFiles.w.setPaths([]);
    await toFiles.events();

    writeFileSync(join(dir, "gen", "t.ts"), "2");
    writeFileSync(join(dir, "x.log"), "2");
    expect({ toTree: await toTree.events(), toFiles: await toFiles.events() }).toEqual({
      toTree: ["update gen/t.ts", "update x.log"],
      toFiles: [],
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    // root reads a mode-000 index
    "watches nothing tracked through an index it cannot read, then the files it tracks once git writes it",
    async () => {
      const dir = ignoringRepo();
      const index = join(dir, ".git", "index");
      chmodSync(index, 0o000);
      const s = await started(dir, { backend, paths: dir, gitTracked: true });
      writeFileSync(join(dir, "gen", "t.ts"), "2");
      const unreadable = await s.events();
      chmodSync(index, 0o644);
      writeFileSync(join(dir, "gen", "new.ts"), "1");
      git(dir, "add", "-f", "gen/new.ts");
      const rewritten = await s.events();
      writeFileSync(join(dir, "gen", "t.ts"), "3");
      expect({ unreadable, rewritten, written: await s.events() }).toEqual({
        unreadable: [],
        rewritten: ["create gen/new.ts", "create gen/t.ts", "create x.log"],
        written: ["update gen/t.ts"],
      });
    },
  );

  it("watches nothing tracked through an index where a name holds a NUL", async () => {
    const dir = ignoringRepo();
    writeFileSync(join(dir, "zzTabc"), "1");
    git(dir, "add", "zzTabc");
    const index = join(dir, ".git", "index");
    const bytes = readFileSync(index);
    // zzTabc made z, a NUL, then Tabc: a name read to its NUL would leave Tabc and NULs, an empty optional extension
    bytes[bytes.indexOf("zzTabc") + 1] = 0;
    const body = bytes.subarray(0, -20);
    writeFileSync(index, Buffer.concat([body, createHash("sha1").update(body).digest()]));
    const s = await started(dir, { backend, paths: dir, gitTracked: true });
    writeFileSync(join(dir, "gen", "t.ts"), "2");
    writeFileSync(join(dir, "x.log"), "2");
    expect(await s.events()).toEqual([]);
  });

  it("watches the files an index tracks when one of its names is 4,095 bytes or more, its flags 0xFFF", async () => {
    const dir = ignoringRepo();
    const blob = git(dir, "rev-parse", "HEAD:a.txt");
    git(dir, "update-index", "--add", "--cacheinfo", `100644,${blob},${"l/".repeat(2100)}z`); // no file of it
    const s = await started(dir, { backend, paths: dir, gitTracked: true });
    writeFileSync(join(dir, "gen", "t.ts"), "2");
    writeFileSync(join(dir, "x.log"), "2"); // the entry after the long name
    expect(await s.events()).toEqual(["update gen/t.ts", "update x.log"]);
  });

  it("reports nothing new for a file the caller lists when git stops or starts tracking it, beside a forced add it creates", async () => {
    const dir = ignoringRepo();
    const s = await started(dir, { backend, paths: dir, files: [join(dir, "gen", "t.ts")], gitTracked: true });

    git(dir, "rm", "-q", "--cached", "gen/t.ts");
    const untracked = await s.events();
    writeFileSync(join(dir, "gen", "new.ts"), "n");
    git(dir, "add", "-f", "gen/t.ts", "gen/new.ts"); // one gain the caller held, one its tree's delete decides
    const tracked = await s.events();
    writeFileSync(join(dir, "gen", "t.ts"), "2");
    expect({ untracked, tracked, written: await s.events() }).toEqual({
      untracked: [],
      tracked: ["create gen/new.ts"],
      written: ["update gen/t.ts"],
    });
  });

  it("answers isIgnored false for a tracked file it watches, and true for an untracked one beside it", async () => {
    const dir = ignoringRepo();
    const s = await started(dir, { backend, paths: dir, gitTracked: true });
    const plain = await started(dir, { backend, paths: dir });
    expect({
      tracked: [s.w.isIgnored(join(dir, "gen", "t.ts")), s.w.isIgnored(join(dir, "gen", "u.ts"))],
      plain: plain.w.isIgnored(join(dir, "gen", "t.ts")),
    }).toEqual({ tracked: [false, true], plain: true });
  });

  it("watches the tracked files of the targets a change made while starting leaves, and reports their writes", async () => {
    const dir = ignoringRepo();
    const other = ignoringRepo();
    const batches: WatchBatch[] = [];
    const w = new Watcher({
      backend,
      paths: dir,
      gitTracked: true,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      onChange: (b) => void batches.push(b),
    });
    watchers.push(w);
    const starting = w.start();
    endStartTask(w); // the change below is made after the task judged dir's tracked files: finishStart_ alone takes it
    w.setPaths(other);
    await starting.flush();
    writeFileSync(join(dir, "gen", "t.ts"), "2");
    writeFileSync(join(other, "gen", "t.ts"), "2");
    await w.flush();
    expect(
      batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(other, e.path).replaceAll("\\", "/")}`)),
    ).toEqual(["update gen/t.ts"]);
  });

  it("leaves out a tracked file a caller's rule matches in another case where git folds case", async () => {
    const dir = ignoringRepo();
    git(dir, "config", "core.ignoreCase", "true");
    const s = await started(dir, { backend, paths: dir, gitTracked: true, ignoreRules: ["GEN/"] });

    writeFileSync(join(dir, "gen", "t.ts"), "2");
    writeFileSync(join(dir, "x.log"), "2");
    expect({ events: await s.events(), ignored: s.w.isIgnored(join(dir, "gen", "t.ts")) }).toEqual({
      events: ["update x.log"],
      ignored: true,
    });
  });

  it("reads a split index's shared entries: watches them, then reports what git adds and removes there", async () => {
    const dir = ignoringRepo();
    git(dir, "update-index", "--split-index");
    writeFileSync(join(dir, "gen", "new.ts"), "1");
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    writeFileSync(join(dir, "gen", "t.ts"), "2");
    const written = await s.events();
    git(dir, "add", "-f", "gen/new.ts");
    const added = await s.events();
    git(dir, "rm", "-q", "--cached", "x.log");
    expect({ written, added, removed: await s.events() }).toEqual({
      written: ["update gen/t.ts"],
      added: ["create gen/new.ts"],
      removed: ["delete x.log"],
    });
  });

  it("takes an added root's tracked files as its baseline, then reports their writes", async () => {
    const dir = ignoringRepo();
    const other = ignoringRepo();
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    s.w.add(other);
    const added = await s.events();
    writeFileSync(join(other, "gen", "t.ts"), "2");
    expect({
      added,
      written: (await s.events()).map((e) => e.replace(relative(dir, other).replaceAll("\\", "/"), "other")),
    }).toEqual({
      added: [],
      written: ["update other/gen/t.ts"],
    });
  });

  it("watches nothing tracked through an index that ends partway", async () => {
    const dir = ignoringRepo();
    const index = join(dir, ".git", "index");
    // Version 2, SHA-1: the 12-byte header, then .gitignore, a.txt and gen/t.ts whole (80, 72 and 72 bytes), x.log cut.
    writeFileSync(index, readFileSync(index).subarray(0, 12 + 80 + 72 + 72 + 8));
    const s = await started(dir, { backend, paths: dir, gitTracked: true });

    writeFileSync(join(dir, "gen", "t.ts"), "2");
    expect(await s.events()).toEqual([]);
  });

  it("reports a file git starts tracking while a start with a target change runs", async () => {
    const dir = ignoringRepo();
    const other = repo();
    writeFileSync(join(dir, "gen", "new.ts"), "1");
    const batches: WatchBatch[] = [];
    const w = new Watcher({
      backend,
      paths: dir,
      gitTracked: true,
      debounceMs: 10_000,
      maxDebounceMs: 10_000,
      onChange: (b) => void batches.push(b),
    });
    watchers.push(w);
    const starting = w.start();
    w.add(other);
    endStartTask(w);
    git(dir, "add", "-f", "gen/new.ts"); // after the start task's baseline
    await starting.flush();
    expect(
      batches.flatMap((b) => b.events.map((e) => `${e.type} ${relative(dir, e.path).replaceAll("\\", "/")}`)),
    ).toEqual(["create gen/new.ts"]);
  });

  it("reads a split index whose bitmaps delete past 128 shared entries and replace one", async () => {
    const dir = template("split-200", (real) => {
      ignoringRepo(real);
      const blob = git(real, "rev-parse", "HEAD:a.txt");
      const lines = Array.from({ length: 200 }, (_, i) => `100644 ${blob}\tsrc/f${String(i).padStart(3, "0")}\n`);
      // With no file on disk
      replayGit(real, ["update-index", "--index-info"], { env: GIT_ENV, input: lines.join("") });
      git(real, "update-index", "--split-index");
    })(join(TMP_DIR, `r${dirSeq++}`));
    const s = await started(dir, { backend, paths: dir, gitTracked: true });
    git(dir, "rm", "-q", "--cached", "x.log"); // the 204th shared entry: a run of three zero words, then a literal
    const removed = await s.events();
    writeFileSync(join(dir, "gen", "t.ts"), "2");
    const written = await s.events();
    // A split entry replacing a shared one keeps the shared name and brings its own mode: here a submodule's commit.
    git(dir, "update-index", "--cacheinfo", `160000,${git(dir, "rev-parse", "HEAD").trim()},gen/t.ts`);
    expect({ removed, written, replaced: await s.events() }).toEqual({
      removed: ["delete x.log"],
      written: ["update gen/t.ts"],
      replaced: ["delete gen/t.ts"],
    });
  });

  it("reads no tracked file from a split index whose shared index ends partway", async () => {
    const cut = template("split", (real) => {
      ignoringRepo(real);
      git(real, "update-index", "--split-index");
    })(join(TMP_DIR, `r${dirSeq++}`));
    const shared = readdirSync(join(cut, ".git")).find((name) => name.startsWith("sharedindex."))!;
    const sharedPath = join(cut, ".git", shared);
    // Version 2, SHA-1: the header, then .gitignore, a.txt and gen/t.ts whole (80, 72 and 72 bytes), x.log cut.
    writeFileSync(sharedPath, readFileSync(sharedPath).subarray(0, 12 + 80 + 72 + 72 + 8));
    const c = await started(cut, { backend, paths: cut, gitTracked: true });
    writeFileSync(join(cut, "gen", "t.ts"), "2");
    expect(await c.events()).toEqual([]);
  });

  it("reads no tracked file from an index holding an extension git must not skip", async () => {
    const later = ignoringRepo();
    addIndexExtension(join(later, ".git", "index"), "zzzz");
    const l = await started(later, { backend, paths: later, gitTracked: true });
    writeFileSync(join(later, "gen", "t.ts"), "2");
    expect(await l.events()).toEqual([]);
  });

  it("reads an index whose link extension names no shared index as itself, and nothing through a bitmap longer than its bits", async () => {
    // The link extension, put before the trailing checksum (20 bytes: SHA-1), which the watcher does not check.
    const withLink = (index: string, body: Buffer) => {
      const bytes = readFileSync(index);
      const at = bytes.lastIndexOf("link");
      const end = at < 0 ? bytes.length - 20 : at + 8 + bytes.readUInt32BE(at + 4);
      const head = Buffer.alloc(8);
      head.write("link");
      head.writeUInt32BE(body.length, 4);
      writeFileSync(index, Buffer.concat([bytes.subarray(0, at < 0 ? end : at), head, body, bytes.subarray(end)]));
    };
    // An EWAH bitmap: its bit count, its words, then the last run-length word's position.
    const ewah = (bitCount: number, words: bigint[]) => {
      const out = Buffer.alloc(12 + words.length * 8);
      out.writeUInt32BE(bitCount, 0);
      out.writeUInt32BE(words.length, 4);
      words.forEach((word, i) => out.writeBigUInt64BE(word, 8 + i * 8));
      return out;
    };

    const plain = ignoringRepo();
    withLink(join(plain, ".git", "index"), Buffer.alloc(20)); // an all-zero name: no shared index needed
    const p = await started(plain, { backend, paths: plain, gitTracked: true });
    writeFileSync(join(plain, "gen", "t.ts"), "2");
    const unsplit = await p.events();

    const long = ignoringRepo();
    git(long, "update-index", "--split-index");
    const index = join(long, ".git", "index");
    const bytes = readFileSync(index);
    const oid = bytes.subarray(bytes.lastIndexOf("link") + 8, bytes.lastIndexOf("link") + 28);
    // Deleting none of 4 entries, but through a run of 1000 zero words: 64000 bits.
    withLink(index, Buffer.concat([oid, ewah(4, [1000n << 1n]), ewah(0, [])]));
    const l = await started(long, { backend, paths: long, gitTracked: true });
    writeFileSync(join(long, "gen", "t.ts"), "2");
    expect({ unsplit, long: await l.events() }).toEqual({ unsplit: ["update gen/t.ts"], long: [] });
  });
});
